import type { Pool } from "pg";
import {
  OutboxRepository,
  RecordRepository,
} from "../infra/db/repositories.js";
import type { OutboxRow } from "../infra/db/models.js";
import { RuntimeStateRepository } from "../infra/db/runtime-state.js";
import { withTransaction } from "../infra/db/transaction.js";
import { SalesforceRateLimiter } from "../infra/crm/rate-limiter.js";
import type {
  SalesforceClient,
  SalesforceResult,
} from "../infra/crm/salesforce-client.js";
import { SalesforceClientError } from "../infra/crm/salesforce-client.js";

export class OutboundSyncService {
  private readonly limiter: SalesforceRateLimiter;

  constructor(
    private readonly options: {
      pool: Pool;
      crm: SalesforceClient;
      workerId: string;
      requestsPerSecond: number;
      pollIntervalMs: number;
      maxBackoffMs: number;
      leaseMs: number;
      leaseRenewIntervalMs: number;
      retryBaseDelayMs: number;
      retryJitterMs: number;
    },
  ) {
    this.limiter = new SalesforceRateLimiter(options.pool);
  }

  async process(claimed: OutboxRow): Promise<void> {
    const records = new RecordRepository(this.options.pool);
    const record = await records.findById(claimed.record_id);
    if (!record) {
      await new OutboxRepository(this.options.pool).markFailed(
        claimed.id,
        this.options.workerId,
        "record disappeared",
      );
      return;
    }

    if (record.type === "Contact") {
      const customerReference = await records.listContactCustomer(record.id);
      const customerSalesforceId = customerReference?.value
        ? await records.findCustomerSalesforceId(customerReference.value)
        : null;
      if (!customerSalesforceId) {
        await new OutboxRepository(this.options.pool).defer(
          claimed.id,
          this.options.workerId,
          new Date(Date.now() + this.options.pollIntervalMs),
        );
        return;
      }
    }

    const currentSnapshots = await new OutboxRepository(this.options.pool)
      .getCurrentFieldSnapshots(claimed.record_id, Object.keys(claimed.fields));
    const currentFields: Record<string, string | null> = {};
    const sentVersions: Record<string, string> = {};
    for (const [field, queuedValue] of Object.entries(claimed.fields)) {
      const current = currentSnapshots.get(field);
      currentFields[field] = current ? current.value : queuedValue;
      if (current) {
        sentVersions[field] = current.version;
      }
    }
    if (record.type === "Contact" && currentFields.customer) {
      const customerSalesforceId = await records.findCustomerSalesforceId(
        currentFields.customer,
      );
      if (!customerSalesforceId) {
        await new OutboxRepository(this.options.pool).defer(
          claimed.id,
          this.options.workerId,
          new Date(Date.now() + this.options.pollIntervalMs),
        );
        return;
      }
      currentFields.customer = customerSalesforceId;
    }

    let result: SalesforceResult;
    try {
      await this.reserveRateSlot();
      result = await this.renewLeaseWhileRunning(claimed.id, () =>
        this.options.crm.upsert({
          operation: claimed.operation,
          operationId: claimed.id,
          externalId: record.portal_external_id,
          salesforceId: record.sf_id,
          objectType: record.type,
          recordId: record.id,
          fields: currentFields,
        }),
      );
    } catch (error) {
      await this.handleClientException(claimed.id, error);
      return;
    }

    if (result.kind === "success") {
      await withTransaction(this.options.pool, (client) =>
        new OutboxRepository(client).finalizeSuccess(
          client,
          claimed.id,
          this.options.workerId,
          currentFields,
          sentVersions,
          result.salesforceId ?? null,
        ),
      );
      return;
    }

    const outbox = new OutboxRepository(this.options.pool);
    if (result.kind === "timeout" && claimed.operation === "create" && record.portal_external_id) {
      let reconciled: string | null;
      try {
        await this.reserveRateSlot();
        reconciled = await this.options.crm.reconcileExternalId(record.portal_external_id);
      } catch (error) {
        await this.handleClientException(claimed.id, error);
        return;
      }
      if (reconciled) {
        await withTransaction(this.options.pool, (client) =>
          new OutboxRepository(client).finalizeSuccess(
            client,
            claimed.id,
            this.options.workerId,
            currentFields,
            sentVersions,
            reconciled,
          ),
        );
        return;
      }
    }

    if (result.kind === "rate-limited") {
      await outbox.markRetry(
        claimed.id,
        this.options.workerId,
        new Date(Date.now() + result.retryAfterMs),
        "429 rate limited",
      );
      return;
    }
    if (result.kind === "timeout" || result.kind === "server-error") {
      await new RuntimeStateRepository(this.options.pool).setIfAbsent(
        "salesforce_outage_started_at",
        new Date().toISOString(),
      );
      const base = result.kind === "server-error" ? result.retryAfterMs : undefined;
      const jitter = Math.floor(Math.random() * this.options.retryJitterMs);
      const delay = Math.min(
        base ?? this.options.retryBaseDelayMs * 2 ** Math.min(claimed.attempts, 6),
        this.options.maxBackoffMs,
      ) + jitter;
      await outbox.markRetry(
        claimed.id,
        this.options.workerId,
        new Date(Date.now() + delay),
        result.kind,
      );
      return;
    }
    await outbox.markFailed(
      claimed.id,
      this.options.workerId,
      `Salesforce rejected ${result.status}: ${result.message}`,
    );
    console.error(`Salesforce rejected outbox operation ${claimed.id}`, result);
  }

  private async reserveRateSlot(): Promise<void> {
    await this.limiter.reserve(this.options.requestsPerSecond);
  }

  private async renewLeaseWhileRunning(
    outboxId: string,
    work: () => Promise<SalesforceResult>,
  ): Promise<SalesforceResult> {
    const interval = setInterval(() => {
      void new OutboxRepository(this.options.pool).renewLease(
        outboxId,
        this.options.workerId,
        this.options.leaseMs,
      );
    }, this.options.leaseRenewIntervalMs);
    try {
      return await work();
    } finally {
      clearInterval(interval);
    }
  }

  private async handleClientException(outboxId: string, error: unknown): Promise<void> {
    const repository = new OutboxRepository(this.options.pool);
    if (error instanceof SalesforceClientError && error.options.transient) {
      if (error.options.status !== 429) {
        await new RuntimeStateRepository(this.options.pool).setIfAbsent(
          "salesforce_outage_started_at",
          new Date().toISOString(),
        );
      }
      await repository.markRetry(
        outboxId,
        this.options.workerId,
        new Date(
          Date.now() +
            (error.options.retryAfterMs ?? this.options.retryBaseDelayMs),
        ),
        error.message,
      );
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    await repository.markFailed(outboxId, this.options.workerId, message);
    console.error(`Salesforce outbox operation ${outboxId} failed`, error);
    if (!(error instanceof SalesforceClientError)) {
      throw error;
    }
  }
}

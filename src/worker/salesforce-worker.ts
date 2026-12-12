import crypto from "node:crypto";
import type { Pool } from "pg";
import {
  FieldRepository,
  OutboxRepository,
  ProcessedEventRepository,
  RecordRepository,
} from "../db/repositories.js";
import { SalesforceRateLimiter, RuntimeStateRepository } from "../db/runtime-state.js";
import { withTransaction } from "../db/transaction.js";

export type SalesforceResult =
  | { kind: "success"; salesforceId?: string }
  | { kind: "rate-limited"; retryAfterMs: number }
  | { kind: "timeout" }
  | { kind: "server-error"; retryAfterMs?: number }
  | { kind: "rejected"; status: number; message: string };

export interface SalesforceClient {
  upsert(input: {
    operation: "create" | "update";
    operationId: string;
    externalId: string | null;
    salesforceId: string | null;
    objectType: "Customer" | "Contact";
    recordId: string;
    fields: Record<string, string | null>;
  }): Promise<SalesforceResult>;
  reconcileExternalId(externalId: string): Promise<string | null>;
  fetchRecord(salesforceId: string): Promise<SalesforceSnapshot | null>;
  queryChangesSince(
    since: Date,
    cursor: string | null,
    limit: number,
  ): Promise<{ records: SalesforceChange[]; nextCursor: string | null }>;
}

export interface SalesforceSnapshot {
  objectType: "Customer" | "Contact";
  fields: Record<string, string | null>;
  modifiedAt: Date;
  actor: string;
}

export interface SalesforceChange extends SalesforceSnapshot {
  recordId: string;
}

export class SalesforceClientError extends Error {
  constructor(
    message: string,
    readonly options: {
      transient: boolean;
      status?: number;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = "SalesforceClientError";
  }
}

export interface WorkerOptions {
  pool: Pool;
  crm: SalesforceClient;
  requestsPerSecond: number;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
}

export class SalesforceWorker {
  private readonly workerId = crypto.randomUUID();
  private readonly limiter: SalesforceRateLimiter;
  private stopped = false;

  constructor(private readonly options: WorkerOptions) {
    if (!Number.isFinite(options.requestsPerSecond) || options.requestsPerSecond <= 0) {
      throw new RangeError("requestsPerSecond must be positive");
    }
    this.limiter = new SalesforceRateLimiter(options.pool);
  }

  private async reserveRateSlot(): Promise<void> {
    await this.limiter.reserve(this.options.requestsPerSecond);
  }

  private async renewLeaseWhileRunning(
    outboxId: string,
    work: () => Promise<SalesforceResult>,
  ): Promise<SalesforceResult> {
    const leaseMs = 30_000;
    const interval = setInterval(() => {
      void new OutboxRepository(this.options.pool).renewLease(
        outboxId,
        this.workerId,
        leaseMs,
      );
    }, 10_000);
    try {
      return await work();
    } finally {
      clearInterval(interval);
    }
  }

  async pollOnce(): Promise<void> {
    await new OutboxRepository(this.options.pool).releaseExpiredClaims();

    if (!(await this.resumeOutageIfNeeded())) {
      return;
    }
    if (await this.completePendingInitialSync()) {
      return;
    }

    const claimed = await withTransaction(this.options.pool, async (client) => {
      return new OutboxRepository(client).claimNext(
        client,
        this.workerId,
        30_000,
      );
    });
    if (!claimed) {
      return;
    }

    const records = new RecordRepository(this.options.pool);
    const record = await records.findById(claimed.record_id);
    if (!record) {
      await new OutboxRepository(this.options.pool).markFailed(
        claimed.id,
        this.workerId,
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
          this.workerId,
          new Date(Date.now() + (this.options.pollIntervalMs ?? 1000)),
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
          this.workerId,
          new Date(Date.now() + (this.options.pollIntervalMs ?? 1000)),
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
          this.workerId,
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
            this.workerId,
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
        this.workerId,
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
      const jitter = Math.floor(Math.random() * 250);
      const delay = Math.min(
        base ?? 1000 * 2 ** Math.min(claimed.attempts, 6),
        this.options.maxBackoffMs ?? 60_000,
      ) + jitter;
      await outbox.markRetry(
        claimed.id,
        this.workerId,
        new Date(Date.now() + delay),
        result.kind,
      );
      return;
    }
    await outbox.markFailed(
      claimed.id,
      this.workerId,
      `Salesforce rejected ${result.status}: ${result.message}`,
    );
    console.error(`Salesforce rejected outbox operation ${claimed.id}`, result);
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
        this.workerId,
        new Date(Date.now() + (error.options.retryAfterMs ?? 1000)),
        error.message,
      );
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    await repository.markFailed(outboxId, this.workerId, message);
    console.error(`Salesforce outbox operation ${outboxId} failed`, error);
    if (!(error instanceof SalesforceClientError)) {
      throw error;
    }
  }

  private async resumeOutageIfNeeded(): Promise<boolean> {
    const state = new RuntimeStateRepository(this.options.pool);
    const outageStartedAt = await state.get("salesforce_outage_started_at");
    if (!outageStartedAt) {
      return true;
    }

    const cursor = await state.get("salesforce_outage_cursor");
    const since = new Date(new Date(outageStartedAt).getTime() - 5 * 60_000);
    try {
      await this.reserveRateSlot();
      const page = await this.options.crm.queryChangesSince(since, cursor, 200);
      await withTransaction(this.options.pool, async (client) => {
        const records = new RecordRepository(client);
        const events = new ProcessedEventRepository(client);
        const fields = new FieldRepository(client);
        for (const change of page.records) {
          let record = await records.lockBySalesforceId(client, change.recordId);
          if (!record) {
            record = await records.create({
              id: change.recordId,
              sfId: change.recordId,
              type: change.objectType,
            });
          }
          if (record.type !== change.objectType) {
            throw new Error(`Recovery object type mismatch for ${change.recordId}`);
          }
          const eventId = `recovery:${change.recordId}:${change.modifiedAt.toISOString()}`;
          if (!(await events.tryInsert(eventId))) {
            continue;
          }
          await fields.applySalesforceFields({
            recordId: record.id,
            eventId,
            occurredAt: change.modifiedAt,
            actor: change.actor,
            changedFields: change.fields,
            isEcho: false,
          });
        }

        if (page.nextCursor) {
          await client.query(
            `INSERT INTO sync_state (key, value)
             VALUES ('salesforce_outage_cursor', $1)
             ON CONFLICT (key)
             DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [page.nextCursor],
          );
        } else {
          await client.query(
            "DELETE FROM sync_state WHERE key IN ('salesforce_outage_started_at', 'salesforce_outage_cursor')",
          );
        }
      });
      return page.nextCursor === null;
    } catch (error) {
      if (error instanceof SalesforceClientError && error.options.transient) {
        return false;
      }
      throw error;
    }
  }

  private async completePendingInitialSync(): Promise<boolean> {
    const records = new RecordRepository(this.options.pool);
    const record = await records.findPendingInitialSync();
    if (!record) {
      return false;
    }
    try {
      await this.reserveRateSlot();
      const snapshot = await this.options.crm.fetchRecord(record.sf_id ?? record.id);
      if (!snapshot) {
        await withTransaction(this.options.pool, async (client) => {
          await new RecordRepository(client).failInitialSync(
            client,
            record.id,
            "Salesforce record was not found during initial sync",
          );
        });
        console.error(`Initial sync failed for Salesforce record ${record.sf_id ?? record.id}`);
        return false;
      }
      await withTransaction(this.options.pool, async (client) => {
        const current = await new RecordRepository(client).lockById(client, record.id);
        if (!current) {
          throw new Error(`Initial-sync record ${record.id} disappeared`);
        }
        if (current.type !== snapshot.objectType) {
          throw new Error(`Initial-sync object type mismatch for ${record.id}`);
        }
        await new FieldRepository(client).applySalesforceFields({
          recordId: record.id,
          eventId: `initial-sync:${record.id}:${snapshot.modifiedAt.toISOString()}`,
          occurredAt: snapshot.modifiedAt,
          actor: snapshot.actor,
          changedFields: snapshot.fields,
          isEcho: false,
        });
        await new RecordRepository(client).completeInitialSync(client, record.id);
      });
      return true;
    } catch (error) {
      if (error instanceof SalesforceClientError && error.options.transient) {
        return false;
      }
      throw error;
    }
  }

  async run(): Promise<void> {
    this.stopped = false;
    while (!this.stopped) {
      await this.pollOnce();
      await new Promise((resolve) =>
        setTimeout(resolve, this.options.pollIntervalMs ?? 1000),
      );
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

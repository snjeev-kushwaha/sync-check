import type { Pool } from "pg";
import { OutboxRepository, RecordRepository } from "../db/repositories.js";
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
}

export interface WorkerOptions {
  pool: Pool;
  crm: SalesforceClient;
  requestsPerSecond: number;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
}

export class SalesforceWorker {
  private nextCallAt = 0;
  private stopped = false;

  constructor(private readonly options: WorkerOptions) {
    if (!Number.isFinite(options.requestsPerSecond) || options.requestsPerSecond <= 0) {
      throw new RangeError("requestsPerSecond must be positive");
    }
  }

  async waitUntilReady(): Promise<void> {
    let retryDelay = 0;
    const result = await this.options.pool.query<{ next_attempt_at: Date }>(
      `SELECT next_attempt_at FROM outbox
       WHERE status = 'retry'
       ORDER BY next_attempt_at
       LIMIT 1`,
    );
    if (result.rows[0]) {
      retryDelay = Math.max(
        0,
        new Date(result.rows[0].next_attempt_at).getTime() - Date.now(),
      );
    }
    const delay = Math.max(retryDelay, this.nextCallAt - Date.now());
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  private async reserveRateSlot(): Promise<void> {
    await this.waitUntilReady();
    const interval = 1000 / this.options.requestsPerSecond;
    this.nextCallAt = Math.max(Date.now(), this.nextCallAt) + interval;
  }

  async pollOnce(): Promise<void> {
    await this.options.pool.query(
      `UPDATE outbox
       SET status = 'retry', next_attempt_at = NOW(), last_error = 'worker interrupted'
       WHERE status = 'sending'`,
    );

    const claimed = await withTransaction(this.options.pool, async (client) => {
      return new OutboxRepository(client).claimNext(client);
    });
    if (!claimed) {
      return;
    }

    await this.reserveRateSlot();
    const records = new RecordRepository(this.options.pool);
    const record = await records.findById(claimed.record_id);
    if (!record) {
      await new OutboxRepository(this.options.pool).markFailed(
        claimed.id,
        "record disappeared",
      );
      return;
    }

    let result: SalesforceResult;
    try {
      result = await this.options.crm.upsert({
        operation: claimed.operation,
        operationId: claimed.id,
        externalId: record.portal_external_id,
        salesforceId: record.sf_id,
        objectType: record.type,
        recordId: record.id,
        fields: claimed.fields,
      });
    } catch {
      result = { kind: "timeout" };
    }

    const outbox = new OutboxRepository(this.options.pool);
    if (result.kind === "success") {
      if (result.salesforceId) {
        await records.bindSalesforceId(record.id, result.salesforceId);
      }
      await outbox.markSent(claimed.id, claimed.fields);
      return;
    }

    if (result.kind === "timeout" && claimed.operation === "create" && record.portal_external_id) {
      await this.reserveRateSlot();
      let reconciled: string | null;
      try {
        reconciled = await this.options.crm.reconcileExternalId(record.portal_external_id);
      } catch {
        reconciled = null;
      }
      if (reconciled) {
        await records.bindSalesforceId(record.id, reconciled);
        await outbox.markSent(claimed.id, claimed.fields);
        return;
      }
    }

    if (result.kind === "rate-limited") {
      await outbox.markRetry(
        claimed.id,
        new Date(Date.now() + result.retryAfterMs),
        "429 rate limited",
      );
      return;
    }
    if (result.kind === "timeout" || result.kind === "server-error") {
      const base = result.kind === "server-error" ? result.retryAfterMs : undefined;
      const jitter = Math.floor(Math.random() * 250);
      const delay = Math.min(
        base ?? 1000 * 2 ** Math.min(claimed.attempts, 6),
        this.options.maxBackoffMs ?? 60_000,
      ) + jitter;
      await outbox.markRetry(
        claimed.id,
        new Date(Date.now() + delay),
        result.kind,
      );
      return;
    }
    await outbox.markFailed(
      claimed.id,
      `Salesforce rejected ${result.status}: ${result.message}`,
    );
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

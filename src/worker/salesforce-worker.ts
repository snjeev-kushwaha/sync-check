import crypto from "node:crypto";
import type { Pool } from "pg";
import { OutboundSyncService } from "../application/outbound-sync.js";
import { RecoveryService } from "../application/recovery.js";
import { OutboxRepository } from "../infra/db/repositories.js";
import { withTransaction } from "../infra/db/transaction.js";
import type { SalesforceClient } from "../infra/crm/salesforce-client.js";

export interface WorkerOptions {
  pool: Pool;
  crm: SalesforceClient;
  requestsPerSecond: number;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
}

export class SalesforceWorker {
  private readonly workerId = crypto.randomUUID();
  private readonly outbound: OutboundSyncService;
  private readonly recovery: RecoveryService;
  private stopped = false;

  constructor(private readonly options: WorkerOptions) {
    if (!Number.isFinite(options.requestsPerSecond) || options.requestsPerSecond <= 0) {
      throw new RangeError("requestsPerSecond must be positive");
    }
    this.outbound = new OutboundSyncService({
      ...options,
      workerId: this.workerId,
    });
    this.recovery = new RecoveryService(options);
  }

  async pollOnce(): Promise<void> {
    await new OutboxRepository(this.options.pool).releaseExpiredClaims();

    if (!(await this.recovery.resumeOutageIfNeeded())) {
      return;
    }
    if (await this.recovery.completePendingInitialSync()) {
      return;
    }

    const claimed = await withTransaction(this.options.pool, async (client) => {
      return new OutboxRepository(client).claimNext(
        client,
        this.workerId,
        30_000,
      );
    });
    if (claimed) {
      await this.outbound.process(claimed);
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

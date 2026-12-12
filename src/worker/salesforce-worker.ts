import crypto from "node:crypto";
import type { Pool } from "pg";
import { OutboundSyncService } from "../application/outbound-sync.js";
import { RecoveryService } from "../application/recovery.js";
import { OutboxRepository } from "../infra/db/repositories.js";
import { withTransaction } from "../infra/db/transaction.js";
import type { SalesforceClient } from "../infra/crm/salesforce-client.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../config/environment.js";

export interface WorkerOptions {
  pool: Pool;
  crm: SalesforceClient;
  requestsPerSecond?: number;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  outboxLeaseMs?: number;
  outboxLeaseRenewIntervalMs?: number;
  retryBaseDelayMs?: number;
  retryJitterMs?: number;
  recoveryOverlapMs?: number;
  recoveryPageSize?: number;
  recoveryIntervalMs?: number;
}

export class SalesforceWorker {
  private readonly workerId = crypto.randomUUID();
  private readonly outbound: OutboundSyncService;
  private readonly recovery: RecoveryService;
  private lastReconciliationAt = 0;
  private readonly recoveryIntervalMs: number;
  private stopped = false;

  constructor(private readonly options: WorkerOptions) {
    const requestsPerSecond =
      options.requestsPerSecond ?? DEFAULT_RUNTIME_SETTINGS.salesforceRequestsPerSecond;
    if (!Number.isInteger(requestsPerSecond) || requestsPerSecond < 1 || requestsPerSecond > 100) {
      throw new RangeError("requestsPerSecond must be an integer between 1 and 100");
    }
    const leaseMs =
      options.outboxLeaseMs ?? DEFAULT_RUNTIME_SETTINGS.outboxLeaseMs;
    const leaseRenewIntervalMs =
      options.outboxLeaseRenewIntervalMs ??
      DEFAULT_RUNTIME_SETTINGS.outboxLeaseRenewIntervalMs;
    if (
      !Number.isInteger(leaseMs) ||
      leaseMs <= 0 ||
      !Number.isInteger(leaseRenewIntervalMs) ||
      leaseRenewIntervalMs <= 0 ||
      leaseRenewIntervalMs >= leaseMs
    ) {
      throw new RangeError("outbox lease renewal interval must be less than lease duration");
    }
    this.outbound = new OutboundSyncService({
      ...options,
      requestsPerSecond,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_RUNTIME_SETTINGS.workerPollIntervalMs,
      maxBackoffMs: options.maxBackoffMs ?? DEFAULT_RUNTIME_SETTINGS.workerMaxBackoffMs,
      leaseMs,
      leaseRenewIntervalMs,
      retryBaseDelayMs:
        options.retryBaseDelayMs ?? DEFAULT_RUNTIME_SETTINGS.outboxRetryBaseDelayMs,
      retryJitterMs:
        options.retryJitterMs ?? DEFAULT_RUNTIME_SETTINGS.outboxRetryJitterMs,
      workerId: this.workerId,
    });
    this.recovery = new RecoveryService({
      pool: options.pool,
      crm: options.crm,
      requestsPerSecond,
      overlapMs:
        options.recoveryOverlapMs ?? DEFAULT_RUNTIME_SETTINGS.recoveryOverlapMs,
      pageSize:
        options.recoveryPageSize ?? DEFAULT_RUNTIME_SETTINGS.recoveryPageSize,
    });
    this.recoveryIntervalMs =
      options.recoveryIntervalMs ?? DEFAULT_RUNTIME_SETTINGS.recoveryIntervalMs;
  }

  async pollOnce(): Promise<void> {
    await new OutboxRepository(this.options.pool).releaseExpiredClaims();

    if (!(await this.recovery.resumeOutageIfNeeded())) {
      return;
    }
    const now = Date.now();
    if (now - this.lastReconciliationAt >= this.recoveryIntervalMs) {
      this.lastReconciliationAt = now;
      await this.recovery.reconcileMissedChanges(
        new Date(now - (this.options.recoveryOverlapMs ?? DEFAULT_RUNTIME_SETTINGS.recoveryOverlapMs)),
      );
    }
    if (await this.recovery.completePendingInitialSync()) {
      return;
    }

    const claimed = await withTransaction(this.options.pool, async (client) => {
      return new OutboxRepository(client).claimNext(
        client,
        this.workerId,
        this.options.outboxLeaseMs ?? DEFAULT_RUNTIME_SETTINGS.outboxLeaseMs,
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
        setTimeout(
          resolve,
          this.options.pollIntervalMs ??
            DEFAULT_RUNTIME_SETTINGS.workerPollIntervalMs,
        ),
      );
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

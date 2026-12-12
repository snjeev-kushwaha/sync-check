import type { Pool } from "pg";
import {
  FieldRepository,
  ProcessedEventRepository,
  RecordRepository,
} from "../infra/db/repositories.js";
import { RuntimeStateRepository } from "../infra/db/runtime-state.js";
import { withTransaction } from "../infra/db/transaction.js";
import { SalesforceRateLimiter } from "../infra/crm/rate-limiter.js";
import type { SalesforceClient } from "../infra/crm/salesforce-client.js";
import { SalesforceClientError } from "../infra/crm/salesforce-client.js";

export class RecoveryService {
  private readonly limiter: SalesforceRateLimiter;

  constructor(
    private readonly options: {
      pool: Pool;
      crm: SalesforceClient;
      requestsPerSecond: number;
      overlapMs: number;
      pageSize: number;
    },
  ) {
    this.limiter = new SalesforceRateLimiter(options.pool);
  }

  async resumeOutageIfNeeded(): Promise<boolean> {
    const state = new RuntimeStateRepository(this.options.pool);
    const outageStartedAt = await state.get("salesforce_outage_started_at");
    if (!outageStartedAt) {
      return true;
    }

    const cursor = await state.get("salesforce_outage_cursor");
    const since = new Date(
      new Date(outageStartedAt).getTime() - this.options.overlapMs,
    );
    try {
      await this.reserveRateSlot();
      const page = await this.options.crm.queryChangesSince(
        since,
        cursor,
        this.options.pageSize,
      );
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

  async reconcileMissedChanges(since: Date): Promise<boolean> {
    let cursor: string | null = null;
    try {
      do {
        await this.reserveRateSlot();
        const page = await this.options.crm.queryChangesSince(
          since,
          cursor,
          this.options.pageSize,
        );
        await this.applyRecoveredChanges(page.records);
        cursor = page.nextCursor;
      } while (cursor);
      return true;
    } catch (error) {
      if (error instanceof SalesforceClientError && error.options.transient) {
        return false;
      }
      throw error;
    }
  }

  private async applyRecoveredChanges(
    changes: Array<{
      recordId: string;
      objectType: "Customer" | "Contact";
      fields: Record<string, string | null>;
      modifiedAt: Date;
      actor: string;
    }>,
  ): Promise<void> {
    await withTransaction(this.options.pool, async (client) => {
      const records = new RecordRepository(client);
      const events = new ProcessedEventRepository(client);
      const fields = new FieldRepository(client);
      for (const change of changes) {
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
    });
  }

  async completePendingInitialSync(): Promise<boolean> {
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

  private async reserveRateSlot(): Promise<void> {
    await this.limiter.reserve(this.options.requestsPerSecond);
  }
}

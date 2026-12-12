import type { Queryable, TransactionClient } from "./types.js";
import type { FieldStateRow, OutboxRow } from "./models.js";
import { cryptoRandomId } from "./repository-utils.js";

export class OutboxRepository {
  constructor(private readonly db: Queryable) {}

  async claimNext(
    client: TransactionClient,
    leaseOwner: string,
    leaseMs: number,
  ): Promise<OutboxRow | null> {
    const candidates = await client.query<{ id: string; record_id: string }>(
      `SELECT id, record_id FROM outbox
       WHERE status IN ('pending', 'retry')
         AND next_attempt_at <= NOW()
       ORDER BY next_attempt_at, id
       LIMIT 100`,
    );
    for (const candidate of candidates.rows) {
      const locked = await client.query(
        `SELECT id FROM outbox
         WHERE id = $1 AND status IN ('pending', 'retry')
           AND next_attempt_at <= NOW()
         FOR UPDATE`,
        [candidate.id],
      );
      if (locked.rows.length === 0) {
        continue;
      }

      await client.query("SELECT id FROM records WHERE id = $1 FOR UPDATE", [
        candidate.record_id,
      ]);
      const active = await client.query(
        `SELECT 1 FROM outbox
         WHERE record_id = $1 AND status = 'sending'
           AND lease_expires_at > NOW()
         LIMIT 1`,
        [candidate.record_id],
      );
      if (active.rows.length > 0) {
        continue;
      }

      const updated = await client.query<OutboxRow>(
        `UPDATE outbox
         SET status = 'sending',
             attempts = attempts + 1,
             lease_owner = $2,
             lease_expires_at = $3
         WHERE id = $1
         RETURNING *`,
        [candidate.id, leaseOwner, new Date(Date.now() + leaseMs)],
      );
      if (updated.rows[0]) {
        return updated.rows[0];
      }
    }
    return null;
  }

  async markRetry(
    id: string,
    leaseOwner: string,
    nextAttemptAt: Date,
    error: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'retry', next_attempt_at = $2, last_error = $3,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'sending' AND lease_owner = $4`,
      [id, nextAttemptAt, error, leaseOwner],
    );
  }

  async markFailed(id: string, leaseOwner: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'failed', last_error = $2,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'sending' AND lease_owner = $3`,
      [id, error, leaseOwner],
    );
  }

  async find(id: string): Promise<OutboxRow | null> {
    const result = await this.db.query<OutboxRow>(
      "SELECT * FROM outbox WHERE id = $1",
      [id],
    );
    return result.rows[0] ?? null;
  }

  async defer(id: string, leaseOwner: string, nextAttemptAt: Date): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'pending',
           attempts = GREATEST(attempts - 1, 0),
           next_attempt_at = $2,
           lease_owner = NULL,
           lease_expires_at = NULL
       WHERE id = $1 AND status = 'sending' AND lease_owner = $3`,
      [id, nextAttemptAt, leaseOwner],
    );
  }

  async releaseExpiredClaims(now = new Date()): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'retry',
           next_attempt_at = $1,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = 'worker lease expired'
       WHERE status = 'sending' AND lease_expires_at <= $1`,
      [now],
    );
  }

  async renewLease(id: string, leaseOwner: string, leaseMs: number): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET lease_expires_at = $3
       WHERE id = $1 AND status = 'sending' AND lease_owner = $2`,
      [id, leaseOwner, new Date(Date.now() + leaseMs)],
    );
  }

  async getCurrentFieldSnapshots(
    recordId: string,
    fields: string[],
  ): Promise<Map<string, { value: string | null; version: string }>> {
    const result = await this.db.query<FieldStateRow>(
      `SELECT * FROM field_state
       WHERE record_id = $1 AND field = ANY($2)`,
      [recordId, fields],
    );
    return new Map(
      result.rows.map((row) => [row.field, { value: row.value, version: row.version }]),
    );
  }

  async enqueueCrossedWriteRepair(
    client: TransactionClient,
    recordId: string,
    occurredAt: Date,
    changedFields: Record<string, string | null>,
  ): Promise<void> {
    const sentRows = await client.query<{
      sent_at: Date;
      sent_values: Record<string, string | null> | null;
    }>(
      `SELECT sent_at, sent_values FROM outbox
       WHERE record_id = $1 AND status = 'sent' AND sent_at > $2
       ORDER BY sent_at DESC`,
      [recordId, occurredAt],
    );
    const latestSent = new Map<string, string | null>();
    for (const row of sentRows.rows) {
      for (const field of Object.keys(changedFields)) {
        if (
          !latestSent.has(field) &&
          row.sent_values &&
          Object.prototype.hasOwnProperty.call(row.sent_values, field)
        ) {
          latestSent.set(field, row.sent_values[field]);
        }
      }
    }

    const currentRows = await client.query<{ field: string; value: string | null }>(
      `SELECT field, value FROM field_state
       WHERE record_id = $1 AND field = ANY($2)
       FOR UPDATE`,
      [recordId, [...latestSent.keys()]],
    );
    const repairs = Object.fromEntries(
      currentRows.rows
        .filter((row) =>
          latestSent.has(row.field) && latestSent.get(row.field) !== row.value
        )
        .map((row) => [row.field, row.value]),
    );
    if (Object.keys(repairs).length === 0) {
      return;
    }
    await client.query(
      `INSERT INTO outbox
       (id, record_id, operation, fields, status, attempts, next_attempt_at)
       VALUES ($1, $2, 'update', $3, 'pending', 0, NOW())`,
      [cryptoRandomId(), recordId, JSON.stringify(repairs)],
    );
  }

  async finalizeSuccess(
    client: TransactionClient,
    id: string,
    leaseOwner: string,
    sentValues: Record<string, string | null>,
    sentVersions: Record<string, string>,
    salesforceId: string | null,
  ): Promise<void> {
    const outboxResult = await client.query<{ record_id: string }>(
      `UPDATE outbox
       SET status = 'sent', sent_at = NOW(), sent_values = $2, last_error = NULL,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'sending' AND lease_owner = $3
       RETURNING record_id`,
      [id, JSON.stringify(sentValues), leaseOwner],
    );
    let recordId = outboxResult.rows[0]?.record_id;
    if (!recordId) {
      const stale = await client.query<{ record_id: string }>(
        "SELECT record_id FROM outbox WHERE id = $1",
        [id],
      );
      recordId = stale.rows[0]?.record_id;
      if (!recordId) {
        throw new Error(`Outbox operation ${id} disappeared before completion`);
      }

      const latest = await client.query<FieldStateRow>(
        `SELECT * FROM field_state
         WHERE record_id = $1 AND field = ANY($2)
         FOR UPDATE`,
        [recordId, Object.keys(sentValues)],
      );
      const repair = Object.fromEntries(
        latest.rows
          .filter((row) => row.value !== null)
          .map((row) => [row.field, row.value]),
      );
      if (Object.keys(repair).length > 0) {
        await client.query(
          `INSERT INTO outbox
           (id, record_id, operation, fields, status, attempts, next_attempt_at)
           VALUES ($1, $2, 'update', $3, 'pending', 0, NOW())`,
          [cryptoRandomId(), recordId, JSON.stringify(repair)],
        );
      }
      return;
    }

    if (salesforceId) {
      await client.query(
        "UPDATE records SET sf_id = $2 WHERE id = $1",
        [recordId, salesforceId],
      );
    }

    for (const [field, sentValue] of Object.entries(sentValues)) {
      await client.query(
        `UPDATE field_state
         SET sf_value = $3, sf_seen_at = NOW()
         WHERE record_id = $1 AND field = $2`,
        [recordId, field, sentValue],
      );
    }

    const current = await client.query<FieldStateRow>(
      `SELECT * FROM field_state
       WHERE record_id = $1 AND field = ANY($2)
       FOR UPDATE`,
      [recordId, Object.keys(sentValues)],
    );
    const repairs: Record<string, string | null> = {};
    for (const row of current.rows) {
      const sentVersion = sentVersions[row.field];
      if (sentVersion !== undefined && row.version !== sentVersion && row.value !== sentValues[row.field]) {
        repairs[row.field] = row.value;
      }
    }
    if (Object.keys(repairs).length > 0) {
      await client.query(
        `INSERT INTO outbox
         (id, record_id, operation, fields, status, attempts, next_attempt_at)
         VALUES ($1, $2, 'update', $3, 'pending', 0, NOW())`,
        [cryptoRandomId(), recordId, JSON.stringify(repairs)],
      );
    }
  }

}

import type { Queryable, TransactionClient } from "./types.js";

export type RecordType = "Customer" | "Contact";
export type FieldSource = "salesforce" | "portal";

export interface RecordRow {
  id: string;
  sf_id: string | null;
  portal_external_id: string | null;
  type: RecordType;
  created_at: Date;
}

export interface FieldStateRow {
  record_id: string;
  field: string;
  value: string | null;
  effective_at: Date;
  actor: string;
  source: FieldSource;
  version: string;
  sf_value: string | null;
  sf_seen_at: Date | null;
}

export interface OutboxRow {
  id: string;
  record_id: string;
  operation: "create" | "update";
  fields: Record<string, string>;
  status: "pending" | "sending" | "retry" | "sent" | "failed";
  attempts: number;
  next_attempt_at: Date;
  sent_at: Date | null;
  sent_values: Record<string, string> | null;
  last_error: string | null;
}

export class RecordRepository {
  constructor(private readonly db: Queryable) {}

  async findById(id: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      "SELECT * FROM records WHERE id = $1",
      [id],
    );
    return result.rows[0] ?? null;
  }

  async findBySfId(sfId: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      "SELECT * FROM records WHERE sf_id = $1",
      [sfId],
    );
    return result.rows[0] ?? null;
  }

  async findByExternalId(portalExternalId: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      "SELECT * FROM records WHERE portal_external_id = $1",
      [portalExternalId],
    );
    return result.rows[0] ?? null;
  }

  async create(record: {
    id: string;
    type: RecordType;
    sfId?: string;
    portalExternalId?: string;
  }): Promise<RecordRow> {
    const result = await this.db.query<RecordRow>(
      `INSERT INTO records (id, sf_id, portal_external_id, type)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [record.id, record.sfId ?? null, record.portalExternalId ?? null, record.type],
    );
    return result.rows[0];
  }

  async bindSalesforceId(recordId: string, sfId: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      `UPDATE records
       SET sf_id = $2
       WHERE id = $1
       RETURNING *`,
      [recordId, sfId],
    );
    return result.rows[0] ?? null;
  }

  async lockById(client: TransactionClient, id: string): Promise<RecordRow | null> {
    const result = await client.query<RecordRow>(
      "SELECT * FROM records WHERE id = $1 FOR UPDATE",
      [id],
    );
    return result.rows[0] ?? null;
  }
}

export class ProcessedEventRepository {
  constructor(private readonly db: Queryable) {}

  async tryInsert(eventId: string): Promise<boolean> {
    const existing = await this.db.query(
      "SELECT 1 FROM processed_events WHERE event_id = $1",
      [eventId],
    );
    if ((existing.rowCount ?? 0) !== 0) {
      return false;
    }

    const result = await this.db.query(
      `INSERT INTO processed_events (event_id)
       VALUES ($1)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId],
    );
    return result.rows.length === 1;
  }
}

export class FieldRepository {
  constructor(private readonly db: Queryable) {}

  async getState(recordId: string, field: string): Promise<FieldStateRow | null> {
    const result = await this.db.query<FieldStateRow>(
      `SELECT * FROM field_state
       WHERE record_id = $1 AND field = $2`,
      [recordId, field],
    );
    return result.rows[0] ?? null;
  }

  async applySalesforceFields(input: {
    recordId: string;
    eventId: string;
    occurredAt: Date;
    actor: string;
    changedFields: Record<string, string | null>;
    isEcho: boolean;
  }): Promise<void> {
    for (const [field, value] of Object.entries(input.changedFields)) {
      const stateResult = await this.db.query<FieldStateRow>(
        `SELECT * FROM field_state
         WHERE record_id = $1 AND field = $2
         FOR UPDATE`,
        [input.recordId, field],
      );
      const state = stateResult.rows[0] ?? null;
      const effectiveAt = state?.effective_at ? new Date(state.effective_at) : null;
      const wins = !effectiveAt || input.occurredAt > effectiveAt ||
        input.occurredAt.getTime() === effectiveAt.getTime();
      const applied = wins && !input.isEcho;

      const historyResult = await this.db.query(
        `INSERT INTO field_history
         (record_id, field, value, actor, source, occurred_at, applied)
         VALUES ($1, $2, $3, $4, 'salesforce', $5, $6)`,
        [input.recordId, field, value, input.actor, input.occurredAt, applied],
      );
      void historyResult;

      if (input.isEcho) {
        await this.db.query(
          `UPDATE field_state
           SET sf_value = $3, sf_seen_at = $4
           WHERE record_id = $1 AND field = $2`,
          [input.recordId, field, value, input.occurredAt],
        );
        continue;
      }

      if (wins) {
        await this.db.query(
          `INSERT INTO field_state
           (record_id, field, value, effective_at, actor, source, version, sf_value, sf_seen_at)
           VALUES ($1, $2, $3, $4, $5, 'salesforce', 1, $3, $4)
           ON CONFLICT (record_id, field)
           DO UPDATE SET
             value = EXCLUDED.value,
             effective_at = EXCLUDED.effective_at,
             actor = EXCLUDED.actor,
             source = 'salesforce',
             version = field_state.version + 1,
             sf_value = EXCLUDED.sf_value,
             sf_seen_at = EXCLUDED.sf_seen_at`,
          [input.recordId, field, value, input.occurredAt, input.actor],
        );
      }
    }
  }

  async applyPortalEdit(input: {
    recordId: string;
    actor: string;
    occurredAt: Date;
    changedFields: Record<string, string | null>;
    expectedVersions: Record<string, number>;
  }): Promise<{ fields: Record<string, string | null>; outboxId: string }> {
    for (const [field, expectedVersion] of Object.entries(input.expectedVersions)) {
      const result = await this.db.query<FieldStateRow>(
        `SELECT version FROM field_state
         WHERE record_id = $1 AND field = $2
         FOR UPDATE`,
        [input.recordId, field],
      );
      const actual = result.rows[0]?.version;
      if (
        (actual === undefined && BigInt(expectedVersion) !== 0n) ||
        (actual !== undefined && BigInt(actual) !== BigInt(expectedVersion))
      ) {
        throw new PortalVersionConflict(
          field,
          actual === undefined ? "missing" : BigInt(actual).toString(),
        );
      }
    }

    const winningFields: Record<string, string | null> = {};
    for (const [field, value] of Object.entries(input.changedFields)) {
      const state = await this.db.query<FieldStateRow>(
        `SELECT * FROM field_state
         WHERE record_id = $1 AND field = $2
         FOR UPDATE`,
        [input.recordId, field],
      );
      const current = state.rows[0];
      const wins = !current ||
        input.occurredAt.getTime() > new Date(current.effective_at).getTime();

      await this.db.query(
        `INSERT INTO field_history
         (record_id, field, value, actor, source, occurred_at, applied)
         VALUES ($1, $2, $3, $4, 'portal', $5, $6)`,
        [input.recordId, field, value, input.actor, input.occurredAt, wins],
      );

      if (wins) {
        winningFields[field] = value;
        await this.db.query(
          `INSERT INTO field_state
           (record_id, field, value, effective_at, actor, source, version)
           VALUES ($1, $2, $3, $4, $5, 'portal', 1)
           ON CONFLICT (record_id, field)
           DO UPDATE SET
             value = EXCLUDED.value,
             effective_at = EXCLUDED.effective_at,
             actor = EXCLUDED.actor,
             source = 'portal',
             version = field_state.version + 1`,
          [input.recordId, field, value, input.occurredAt, input.actor],
        );
      }
    }

    if (Object.keys(winningFields).length === 0) {
      return { fields: {}, outboxId: "" };
    }

    const outboxId = cryptoRandomId();
    await this.db.query(
      `INSERT INTO outbox
       (id, record_id, operation, fields, status, attempts, next_attempt_at)
       VALUES ($1, $2, 'update', $3, 'pending', 0, NOW())`,
      [outboxId, input.recordId, JSON.stringify(winningFields)],
    );
    return { fields: winningFields, outboxId };
  }
}

export class OutboxRepository {
  constructor(private readonly db: Queryable) {}

  async claimNext(client: TransactionClient, now = new Date()): Promise<OutboxRow | null> {
    const selected = await client.query<{ id: string }>(
      `SELECT id FROM outbox
       WHERE status IN ('pending', 'retry')
         AND next_attempt_at <= $1
         AND record_id NOT IN (
           SELECT record_id FROM outbox WHERE status = 'sending'
         )
       ORDER BY next_attempt_at, id
       LIMIT 1
       FOR UPDATE`,
      [now],
    );
    const id = selected.rows[0]?.id;
    if (!id) {
      return null;
    }
    const updated = await client.query<OutboxRow>(
      `UPDATE outbox
       SET status = 'sending', attempts = attempts + 1
       WHERE id = $1
       RETURNING *`,
      [id],
    );
    return updated.rows[0] ?? null;
  }

  async markSent(id: string, sentValues: Record<string, string | null>): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'sent', sent_at = NOW(), sent_values = $2, last_error = NULL
       WHERE id = $1`,
      [id, JSON.stringify(sentValues)],
    );

    for (const [field, value] of Object.entries(sentValues)) {
      await this.db.query(
        `UPDATE field_state
         SET sf_value = $3, sf_seen_at = NOW()
         WHERE record_id = (
           SELECT record_id FROM outbox WHERE id = $1
         )
           AND field = $2`,
        [id, field, value],
      );
    }
  }

  async markRetry(id: string, nextAttemptAt: Date, error: string): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'retry', next_attempt_at = $2, last_error = $3
       WHERE id = $1`,
      [id, nextAttemptAt, error],
    );
  }

  async markFailed(id: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE outbox
       SET status = 'failed', last_error = $2
       WHERE id = $1`,
      [id, error],
    );
  }

  async find(id: string): Promise<OutboxRow | null> {
    const result = await this.db.query<OutboxRow>(
      "SELECT * FROM outbox WHERE id = $1",
      [id],
    );
    return result.rows[0] ?? null;
  }
}

export class PortalVersionConflict extends Error {
  constructor(field: string, actualVersion: string) {
    super(`Version conflict for field ${field}; actual version ${actualVersion}`);
    this.name = "PortalVersionConflict";
  }
}

function cryptoRandomId(): string {
  return globalThis.crypto.randomUUID();
}

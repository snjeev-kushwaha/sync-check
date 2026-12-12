import type { Queryable, TransactionClient } from "./types.js";

export type RecordType = "Customer" | "Contact";
export type FieldSource = "salesforce" | "portal";

export interface RecordRow {
  id: string;
  sf_id: string | null;
  portal_external_id: string | null;
  type: RecordType;
  created_at: Date;
  initial_sync_pending: boolean;
  initial_sync_error: string | null;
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
  fields: Record<string, string | null>;
  status: "pending" | "sending" | "retry" | "sent" | "failed";
  attempts: number;
  next_attempt_at: Date;
  sent_at: Date | null;
  sent_values: Record<string, string> | null;
  last_error: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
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

  async lockBySalesforceId(client: TransactionClient, sfId: string): Promise<RecordRow | null> {
    const result = await client.query<RecordRow>(
      "SELECT * FROM records WHERE sf_id = $1 FOR UPDATE",
      [sfId],
    );
    return result.rows[0] ?? null;
  }

  async lockByExternalId(client: TransactionClient, externalId: string): Promise<RecordRow | null> {
    const result = await client.query<RecordRow>(
      "SELECT * FROM records WHERE portal_external_id = $1 FOR UPDATE",
      [externalId],
    );
    return result.rows[0] ?? null;
  }

  async create(record: {
    id: string;
    type: RecordType;
    sfId?: string;
    portalExternalId?: string;
    initialSyncPending?: boolean;
  }): Promise<RecordRow> {
    const result = await this.db.query<RecordRow>(
      `INSERT INTO records (id, sf_id, portal_external_id, type, initial_sync_pending)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        record.id,
        record.sfId ?? null,
        record.portalExternalId ?? null,
        record.type,
        record.initialSyncPending ?? false,
      ],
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

  async findPendingInitialSync(): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      `SELECT * FROM records
       WHERE initial_sync_pending = true
       ORDER BY created_at, id
       LIMIT 1`,
    );
    return result.rows[0] ?? null;
  }

  async completeInitialSync(client: TransactionClient, recordId: string): Promise<void> {
    await client.query(
      "UPDATE records SET initial_sync_pending = false, initial_sync_error = NULL WHERE id = $1",
      [recordId],
    );
  }

  async failInitialSync(client: TransactionClient, recordId: string, reason: string): Promise<void> {
    await client.query(
      `UPDATE records
       SET initial_sync_pending = false, initial_sync_error = $2
       WHERE id = $1`,
      [recordId, reason],
    );
  }

  async listContactCustomer(recordId: string): Promise<{ value: string | null } | null> {
    const result = await this.db.query<{ value: string | null }>(
      `SELECT fs.value
       FROM records r
       LEFT JOIN field_state fs
         ON fs.record_id = r.id AND fs.field = 'customer'
       WHERE r.id = $1 AND r.type = 'Contact'`,
      [recordId],
    );
    return result.rows[0] ?? null;
  }

  async findCustomerSalesforceId(customerReference: string): Promise<string | null> {
    const result = await this.db.query<{ sf_id: string | null }>(
      `SELECT sf_id FROM records
       WHERE type = 'Customer'
         AND (id = $1 OR sf_id = $1 OR portal_external_id = $1)
       LIMIT 1`,
      [customerReference],
    );
    return result.rows[0]?.sf_id ?? null;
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
    isAmbiguous?: boolean;
  }): Promise<void> {
    const entries = Object.entries(input.changedFields);
    if (entries.length === 0) {
      return;
    }

    const stateResult = await this.db.query<FieldStateRow>(
      `SELECT * FROM field_state
       WHERE record_id = $1 AND field = ANY($2)
       FOR UPDATE`,
      [input.recordId, entries.map(([field]) => field)],
    );
    const currentByField = new Map(stateResult.rows.map((row) => [row.field, row]));
    const historyRows: unknown[][] = [];
    const stateRows: unknown[][] = [];
    const echoRows: Array<[string, string | null]> = [];

    for (const [field, value] of entries) {
      const current = currentByField.get(field);
      const effectiveAt = current ? new Date(current.effective_at).getTime() : null;
      const wins = effectiveAt === null ||
        input.occurredAt.getTime() >= effectiveAt;
      historyRows.push([
        input.recordId,
        field,
        value,
        input.actor,
        "salesforce",
        input.occurredAt,
        wins && !input.isEcho && !input.isAmbiguous,
      ]);

      if (input.isEcho) {
        echoRows.push([field, value]);
      } else if (!input.isAmbiguous && wins) {
        stateRows.push([
          input.recordId,
          field,
          value,
          input.occurredAt,
          input.actor,
          "salesforce",
          1,
          value,
          input.occurredAt,
        ]);
      }
    }

    await insertMany(
      this.db,
      `INSERT INTO field_history
       (record_id, field, value, actor, source, occurred_at, applied)`,
      historyRows,
    );

    if (stateRows.length > 0) {
      await insertMany(
        this.db,
        `INSERT INTO field_state
         (record_id, field, value, effective_at, actor, source, version, sf_value, sf_seen_at)`,
        stateRows,
        `ON CONFLICT (record_id, field)
         DO UPDATE SET
           value = EXCLUDED.value,
           effective_at = EXCLUDED.effective_at,
           actor = EXCLUDED.actor,
           source = 'salesforce',
           version = field_state.version + 1,
           sf_value = EXCLUDED.sf_value,
           sf_seen_at = EXCLUDED.sf_seen_at`,
      );
    }
    for (const [field, value] of echoRows) {
      await this.db.query(
        `UPDATE field_state
         SET sf_value = $3, sf_seen_at = $4
         WHERE record_id = $1 AND field = $2`,
        [input.recordId, field, value, input.occurredAt],
      );
    }
  }

  async applyPortalEdit(input: {
    recordId: string;
    actor: string;
    occurredAt: Date;
    changedFields: Record<string, string | null>;
    expectedVersions: Record<string, number>;
    operation?: "create" | "update";
  }): Promise<{ fields: Record<string, string | null>; outboxId: string }> {
    const entries = Object.entries(input.changedFields);
    const stateResult = await this.db.query<FieldStateRow>(
      `SELECT * FROM field_state
       WHERE record_id = $1 AND field = ANY($2)
       FOR UPDATE`,
      [input.recordId, entries.map(([field]) => field)],
    );
    const currentStates = new Map(stateResult.rows.map((row) => [row.field, row]));
    for (const [field] of entries) {
      const state = currentStates.get(field);
      const expectedVersion = input.expectedVersions[field];
      const hasExpectedVersion = Object.prototype.hasOwnProperty.call(
        input.expectedVersions,
        field,
      );
      const actual = state?.version;
      if (
        !hasExpectedVersion ||
        (actual === undefined && BigInt(expectedVersion ?? -1) !== 0n) ||
        (actual !== undefined && BigInt(actual) !== BigInt(expectedVersion ?? -1))
      ) {
        throw new PortalVersionConflict(
          field,
          actual === undefined ? "missing" : BigInt(actual).toString(),
        );
      }
    }

    const winningFields: Record<string, string | null> = {};
    const historyRows: unknown[][] = [];
    const stateRows: unknown[][] = [];
    for (const [field, value] of entries) {
      const current = currentStates.get(field);
      const wins = !current ||
        input.occurredAt.getTime() > new Date(current.effective_at).getTime();

      historyRows.push([
        input.recordId,
        field,
        value,
        input.actor,
        "portal",
        input.occurredAt,
        wins,
      ]);

      if (wins) {
        winningFields[field] = value;
        stateRows.push([
          input.recordId,
          field,
          value,
          input.occurredAt,
          input.actor,
        ]);
      }
    }

    await insertMany(
      this.db,
      `INSERT INTO field_history
       (record_id, field, value, actor, source, occurred_at, applied)`,
      historyRows,
    );
    await insertMany(
      this.db,
      `INSERT INTO field_state
       (record_id, field, value, effective_at, actor, source, version)`,
      stateRows.map((row) => [...row, "portal", 1]),
      `ON CONFLICT (record_id, field)
       DO UPDATE SET
         value = EXCLUDED.value,
         effective_at = EXCLUDED.effective_at,
         actor = EXCLUDED.actor,
         source = 'portal',
         version = field_state.version + 1`,
    );

    if (Object.keys(winningFields).length === 0) {
      return { fields: {}, outboxId: "" };
    }

    const outboxId = cryptoRandomId();
    await this.db.query(
      `INSERT INTO outbox
       (id, record_id, operation, fields, status, attempts, next_attempt_at)
       VALUES ($1, $2, $3, $4, 'pending', 0, NOW())`,
      [outboxId, input.recordId, input.operation ?? "update", JSON.stringify(winningFields)],
    );
    return { fields: winningFields, outboxId };
  }
}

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

  async findReadyParentCustomer(recordId: string): Promise<string | null> {
    const result = await this.db.query<{ sf_id: string | null }>(
      `SELECT customer.sf_id
       FROM records contact
       LEFT JOIN field_state relation
         ON relation.record_id = contact.id AND relation.field = 'customer'
       LEFT JOIN records customer
         ON customer.id = relation.value
         OR customer.sf_id = relation.value
         OR customer.portal_external_id = relation.value
       WHERE contact.id = $1 AND contact.type = 'Contact'
       LIMIT 1`,
      [recordId],
    );
    return result.rows[0]?.sf_id ?? null;
  }

  async beginOutage(startedAt: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO sync_state (key, value)
       VALUES ('salesforce_outage_started_at', $1)
       ON CONFLICT (key) DO NOTHING`,
      [startedAt.toISOString()],
    );
  }
}

export class PortalVersionConflict extends Error {
  constructor(field: string, actualVersion: string) {
    super(`Version conflict for field ${field}; actual version ${actualVersion}`);
    this.name = "PortalVersionConflict";
  }
}

async function insertMany(
  db: Queryable,
  statement: string,
  rows: unknown[][],
  suffix = "",
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const values: unknown[] = [];
  const valueGroups = rows.map((row) => {
    const placeholders = row.map((value) => {
      values.push(value);
      return `$${values.length}`;
    });
    return `(${placeholders.join(", ")})`;
  });
  await db.query(
    `${statement} VALUES ${valueGroups.join(", ")} ${suffix}`,
    values,
  );
}

function cryptoRandomId(): string {
  return globalThis.crypto.randomUUID();
}

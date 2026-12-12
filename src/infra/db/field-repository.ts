import type { Queryable } from "./types.js";
import { PortalVersionConflict } from "../../domain/errors.js";
import type { FieldStateRow } from "./models.js";
import { cryptoRandomId, insertMany } from "./repository-utils.js";

export class FieldRepository {
  constructor(private readonly db: Queryable) {}

  async filterFullRecordFields(
    recordId: string,
    occurredAt: Date,
    changedFields: Record<string, string | null>,
  ): Promise<Record<string, string | null>> {
    const fields = Object.keys(changedFields);
    if (fields.length === 0) {
      return {};
    }
    const stateResult = await this.db.query<FieldStateRow>(
      `SELECT * FROM field_state
       WHERE record_id = $1 AND field = ANY($2)`,
      [recordId, fields],
    );
    const stateByField = new Map(stateResult.rows.map((row) => [row.field, row]));
    const filtered: Record<string, string | null> = {};
    for (const [field, value] of Object.entries(changedFields)) {
      const state = stateByField.get(field);
      if (state) {
        const effectiveMs = new Date(state.effective_at).getTime();
        const sfSeenMs = state.sf_seen_at ? new Date(state.sf_seen_at).getTime() : null;
        if (
          occurredAt.getTime() < effectiveMs ||
          (sfSeenMs !== null && occurredAt.getTime() < sfSeenMs)
        ) {
          continue;
        }
        const knownSalesforceValue = state.sf_value ?? state.value;
        if (knownSalesforceValue === value) {
          continue;
        }
      }
      filtered[field] = value;
    }
    return filtered;
  }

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

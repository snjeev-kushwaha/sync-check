import type { Pool } from "pg";
import {
  FieldRepository,
  RecordRepository,
} from "../infra/db/repositories.js";
import { withTransaction } from "../infra/db/transaction.js";
import type { RecordType } from "../infra/db/models.js";

export interface PortalCreateInput {
  id: string;
  objectType: RecordType;
  externalId: string;
  actor: string;
  changedFields: Record<string, string | null>;
}

export interface PortalEditInput {
  recordId: string;
  actor: string;
  changedFields: Record<string, string | null>;
  expectedVersions: Record<string, number>;
}

export class PortalEditService {
  constructor(private readonly pool: Pool) {}

  async create(input: PortalCreateInput): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const records = new RecordRepository(client);
      const existing = await records.findByExternalId(input.externalId);
      if (existing) {
        throw new DuplicatePortalRecordError(existing.id);
      }

      await records.create({
        id: input.id,
        type: input.objectType,
        portalExternalId: input.externalId,
      });
      await new FieldRepository(client).applyPortalEdit({
        recordId: input.id,
        actor: input.actor,
        occurredAt: new Date(),
        changedFields: input.changedFields,
        expectedVersions: Object.fromEntries(
          Object.keys(input.changedFields).map((field) => [field, 0]),
        ),
        operation: "create",
      });
    });
  }

  async edit(input: PortalEditInput): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const records = new RecordRepository(client);
      const record = await records.lockById(client, input.recordId);
      if (!record) {
        throw new UnknownPortalRecordError(input.recordId);
      }
      await new FieldRepository(client).applyPortalEdit({
        recordId: input.recordId,
        actor: input.actor,
        occurredAt: new Date(),
        changedFields: input.changedFields,
        expectedVersions: input.expectedVersions,
      });
    });
  }
}

export class UnknownPortalRecordError extends Error {}
export class DuplicatePortalRecordError extends Error {}

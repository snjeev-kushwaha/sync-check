import type { Pool } from "pg";
import {
  FieldRepository,
  OutboxRepository,
  ProcessedEventRepository,
  RecordRepository,
} from "../infra/db/repositories.js";
import { withTransaction } from "../infra/db/transaction.js";
import type { TransactionClient } from "../infra/db/types.js";
import { classifySalesforceWebhook } from "../domain/sync-rules.js";
import type { SalesforceWebhookBody } from "../domain/events.js";

export interface InboundSyncResult {
  duplicate: boolean;
  ambiguous: boolean;
}

export class InboundSyncService {
  constructor(
    private readonly options: {
      pool: Pool;
      integrationUser?: string;
    },
  ) {}

  async process(webhook: SalesforceWebhookBody): Promise<InboundSyncResult> {
    return withTransaction(this.options.pool, async (client) => {
      const events = new ProcessedEventRepository(client);
      if (!(await events.tryInsert(webhook.eventId))) {
        return { duplicate: true, ambiguous: false };
      }

      const records = new RecordRepository(client);
      let record = await records.lockById(client, webhook.recordId);
      if (!record) {
        record = await records.lockBySalesforceId(client, webhook.recordId);
      }
      if (!record && webhook.externalId) {
        record = await records.lockByExternalId(client, webhook.externalId);
      }
      if (!record && webhook.externalId) {
        record = await records.create({
          id: webhook.recordId,
          sfId: webhook.recordId,
          portalExternalId: webhook.externalId,
          type: webhook.objectType,
          initialSyncPending: true,
        });
        record = await records.lockById(client, webhook.recordId);
      }
      if (!record && !webhook.externalId) {
        record = await records.create({
          id: webhook.recordId,
          sfId: webhook.recordId,
          type: webhook.objectType,
          initialSyncPending: true,
        });
        record = await records.lockById(client, webhook.recordId);
      }
      if (!record) {
        throw new UnknownWebhookRecordError(webhook.recordId);
      }
      if (record.type !== webhook.objectType) {
        throw new WebhookObjectTypeMismatchError(record.id);
      }
      if (!record.sf_id) {
        await records.bindSalesforceId(record.id, webhook.recordId);
      }

      const echoKind = await classifyCorrelatedWebhook(
        client,
        record.id,
        webhook,
        this.options.integrationUser,
      );
      const occurredAt = new Date(webhook.occurredAt);
      const fields = new FieldRepository(client);
      let changedFields = webhook.changedFields;
      if (webhook.fullRecord && echoKind !== "echo") {
        changedFields = await fields.filterFullRecordFields(
          record.id,
          occurredAt,
          webhook.changedFields,
        );
      }
      await new FieldRepository(client).applySalesforceFields({
        recordId: record.id,
        eventId: webhook.eventId,
        occurredAt,
        actor: webhook.changedBy,
        changedFields,
        isEcho: echoKind === "echo",
        isAmbiguous: echoKind === "ambiguous",
      });
      if (echoKind === "real-edit") {
        await new OutboxRepository(client).enqueueCrossedWriteRepair(
          client,
          record.id,
          occurredAt,
          changedFields,
        );
      }
      return { duplicate: false, ambiguous: echoKind === "ambiguous" };
    });
  }
}

export class UnknownWebhookRecordError extends Error {
  constructor(recordId: string) {
    super(`Unknown Salesforce record: ${recordId}`);
    this.name = "UnknownWebhookRecordError";
  }
}

export class WebhookObjectTypeMismatchError extends Error {}

async function classifyCorrelatedWebhook(
  client: TransactionClient,
  recordId: string,
  webhook: SalesforceWebhookBody,
  integrationUser: string | undefined,
): Promise<"echo" | "real-edit" | "ambiguous"> {
  let operationId: string | undefined;
  if (webhook.operationId) {
    const operation = await client.query<{ id: string }>(
      `SELECT id FROM outbox
       WHERE id = $1 AND record_id = $2`,
      [webhook.operationId, recordId],
    );
    operationId = operation.rows[0]?.id;
  }
  return classifySalesforceWebhook(
    {
      eventId: webhook.eventId,
      changedBy: webhook.changedBy,
      operationId: webhook.operationId,
    },
    {
      integrationUser,
      operationId,
    },
  ).kind;
}

import crypto from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool } from "pg";
import {
  FieldRepository,
  OutboxRepository,
  ProcessedEventRepository,
  RecordRepository,
} from "../db/repositories.js";
import { withTransaction } from "../db/transaction.js";
import { classifySalesforceWebhook } from "../sync/rules.js";

export const DEFAULT_WEBHOOK_BODY_LIMIT_BYTES = 1024 * 1024;

export interface WebhookServerOptions {
  pool: Pool;
  webhookSecret: string;
  integrationUser?: string;
  bodyLimitBytes?: number;
}

export interface SalesforceWebhookBody {
  eventId: string;
  recordId: string;
  objectType: "Customer" | "Contact";
  occurredAt: string;
  changedBy: string;
  changedFields: Record<string, string | null>;
  externalId?: string;
  operationId?: string;
}

const allowedFields = new Set([
  "name",
  "status",
  "owner",
  "fullName",
  "phone",
  "email",
  "city",
  "customer",
]);

export function verifyWebhookSignature(
  rawBody: Buffer,
  secret: string,
  suppliedSignature: string | undefined,
): boolean {
  if (!secret || !suppliedSignature) {
    return false;
  }
  const normalized = suppliedSignature.replace(/^sha256=/i, "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  const supplied = Buffer.from(normalized, "hex");
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

export function validateWebhookBody(value: unknown): SalesforceWebhookBody | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const body = value as Record<string, unknown>;
  if (
    typeof body.eventId !== "string" || body.eventId.length === 0 ||
    typeof body.recordId !== "string" || body.recordId.length === 0 ||
    (body.objectType !== "Customer" && body.objectType !== "Contact") ||
    typeof body.occurredAt !== "string" ||
    !Number.isFinite(Date.parse(body.occurredAt)) ||
    typeof body.changedBy !== "string" || body.changedBy.length === 0 ||
    !body.changedFields ||
    typeof body.changedFields !== "object" ||
    Array.isArray(body.changedFields)
  ) {
    return null;
  }

  const changedFields: Record<string, string | null> = {};
  const entries = Object.entries(body.changedFields as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 50) {
    return null;
  }
  for (const [field, fieldValue] of entries) {
    if (!allowedFields.has(field) || (fieldValue !== null && typeof fieldValue !== "string")) {
      return null;
    }
    changedFields[field] = fieldValue as string | null;
  }

  if (
    body.externalId !== undefined && typeof body.externalId !== "string" ||
    body.operationId !== undefined && typeof body.operationId !== "string"
  ) {
    return null;
  }

  return {
    eventId: body.eventId,
    recordId: body.recordId,
    objectType: body.objectType,
    occurredAt: body.occurredAt,
    changedBy: body.changedBy,
    changedFields,
    externalId: body.externalId as string | undefined,
    operationId: body.operationId as string | undefined,
  };
}

function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

async function readBody(
  request: IncomingMessage,
  limitBytes: number,
): Promise<{ body: Buffer; oversized: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limitBytes) {
        resolve({ body: Buffer.alloc(0), oversized: true });
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      resolve({ body: Buffer.concat(chunks), oversized: false });
    });
    request.on("error", reject);
  });
}

export function createWebhookServer(options: WebhookServerOptions): Server {
  if (!options.webhookSecret) {
    throw new Error("webhookSecret must be configured");
  }
  const bodyLimitBytes = options.bodyLimitBytes ?? DEFAULT_WEBHOOK_BODY_LIMIT_BYTES;

  return http.createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/webhooks/salesforce") {
      sendJson(response, 404, { error: "Not found" });
      return;
    }

    let rawBody: { body: Buffer; oversized: boolean };
    try {
      rawBody = await readBody(request, bodyLimitBytes);
    } catch {
      sendJson(response, 400, { error: "Invalid request body" });
      return;
    }
    if (rawBody.oversized) {
      sendJson(response, 413, { error: "Request body too large" });
      return;
    }

    const signature = Array.isArray(request.headers["x-salesforce-signature"])
      ? request.headers["x-salesforce-signature"][0]
      : request.headers["x-salesforce-signature"];
    if (!verifyWebhookSignature(rawBody.body, options.webhookSecret, signature)) {
      sendJson(response, 401, { error: "Invalid signature" });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.body.toString("utf8"));
    } catch {
      sendJson(response, 400, { error: "Malformed JSON" });
      return;
    }

    const webhook = validateWebhookBody(parsed);
    if (!webhook) {
      sendJson(response, 400, { error: "Invalid webhook schema" });
      return;
    }

    try {
      const eventResult = await withTransaction(options.pool, async (client) => {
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
          options.integrationUser,
        );
        const occurredAt = new Date(webhook.occurredAt);
        await new FieldRepository(client).applySalesforceFields({
          recordId: record.id,
          eventId: webhook.eventId,
          occurredAt,
          actor: webhook.changedBy,
          changedFields: webhook.changedFields,
          isEcho: echoKind === "echo",
          isAmbiguous: echoKind === "ambiguous",
        });
        if (echoKind === "real-edit") {
          await new OutboxRepository(client).enqueueCrossedWriteRepair(
            client,
            record.id,
            occurredAt,
            webhook.changedFields,
          );
        }
        return { duplicate: false, ambiguous: echoKind === "ambiguous" };
      });
      if (eventResult.ambiguous) {
        sendJson(response, 202, {
          received: true,
          reviewRequired: true,
          reason: "Integration-user event lacks matching operation correlation",
        });
      } else {
        sendJson(response, 200, { received: true, duplicate: eventResult.duplicate });
      }
    } catch (error) {
      if (error instanceof UnknownWebhookRecordError) {
        sendJson(response, 404, { error: "Unknown Salesforce record" });
        return;
      }
      if (error instanceof WebhookObjectTypeMismatchError) {
        sendJson(response, 409, { error: "Salesforce object type does not match stored record" });
        return;
      }
      console.error("Webhook transaction failed", error);
      sendJson(response, 500, { error: "Webhook processing failed" });
    }
  });
}

async function classifyCorrelatedWebhook(
  client: import("pg").PoolClient,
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

class UnknownWebhookRecordError extends Error {
  constructor(recordId: string) {
    super(`Unknown Salesforce record: ${recordId}`);
    this.name = "UnknownWebhookRecordError";
  }
}

class WebhookObjectTypeMismatchError extends Error {}

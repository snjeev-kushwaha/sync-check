import crypto from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool } from "pg";
import type { SalesforceWebhookBody } from "../domain/events.js";
export type { SalesforceWebhookBody } from "../domain/events.js";
import {
  InboundSyncService,
  UnknownWebhookRecordError,
  WebhookObjectTypeMismatchError,
} from "../application/inbound-sync.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../config/environment.js";

export const DEFAULT_WEBHOOK_BODY_LIMIT_BYTES =
  DEFAULT_RUNTIME_SETTINGS.httpBodyLimitBytes;

export interface WebhookServerOptions {
  pool: Pool;
  webhookSecret: string;
  integrationUser?: string;
  bodyLimitBytes?: number;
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
    body.operationId !== undefined && typeof body.operationId !== "string" ||
    body.fullRecord !== undefined && typeof body.fullRecord !== "boolean"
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
    fullRecord: body.fullRecord as boolean | undefined,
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
  const inboundSync = new InboundSyncService({
    pool: options.pool,
    integrationUser: options.integrationUser,
  });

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
      const eventResult = await inboundSync.process(webhook);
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

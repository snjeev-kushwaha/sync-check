import crypto from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool } from "pg";
import {
  FieldRepository,
  PortalVersionConflict,
  RecordRepository,
} from "../db/repositories.js";
import { withTransaction } from "../db/transaction.js";

export const DEFAULT_PORTAL_BODY_LIMIT_BYTES = 1024 * 1024;

export interface PortalServerOptions {
  pool: Pool;
  actors: ReadonlyMap<string, string>;
  bodyLimitBytes?: number;
}

const allowedFields = new Set([
  "name", "status", "owner", "fullName", "phone", "email", "city", "customer",
]);

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        resolve({ __oversized__: true });
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve({ __malformed__: true });
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function actorFromRequest(request: IncomingMessage, actors: ReadonlyMap<string, string>): string | null {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }
  return actors.get(authorization.slice("Bearer ".length).trim()) ?? null;
}

function validateFields(value: unknown): Record<string, string | null> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const fields: Record<string, string | null> = {};
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 50) {
    return null;
  }
  for (const [field, fieldValue] of entries) {
    if (!allowedFields.has(field) || (fieldValue !== null && typeof fieldValue !== "string")) {
      return null;
    }
    fields[field] = fieldValue as string | null;
  }
  return fields;
}

export function createPortalServer(options: PortalServerOptions): Server {
  const limit = options.bodyLimitBytes ?? DEFAULT_PORTAL_BODY_LIMIT_BYTES;

  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const actor = actorFromRequest(request, options.actors);
    if (!actor) {
      sendJson(response, 401, { error: "Unauthorized" });
      return;
    }

    if (request.method !== "POST" && request.method !== "PATCH") {
      sendJson(response, 404, { error: "Not found" });
      return;
    }

    let parsed: unknown;
    try {
      parsed = await readJson(request, limit);
    } catch {
      sendJson(response, 400, { error: "Invalid request body" });
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      sendJson(response, 400, { error: "Invalid request body" });
      return;
    }
    const marker = parsed as Record<string, unknown>;
    if (marker.__oversized__) {
      sendJson(response, 413, { error: "Request body too large" });
      return;
    }
    if (marker.__malformed__) {
      sendJson(response, 400, { error: "Malformed JSON" });
      return;
    }

    const body = parsed as Record<string, unknown>;
    const changedFields = validateFields(body.changedFields);
    if (!changedFields) {
      sendJson(response, 400, { error: "Invalid changedFields" });
      return;
    }

    try {
      if (request.method === "POST" && url.pathname === "/api/records") {
        const id = body.id;
        const objectType = body.objectType;
        const externalId = body.portalExternalId;
        if (
          typeof id !== "string" || id.length === 0 ||
          (objectType !== "Customer" && objectType !== "Contact") ||
          typeof externalId !== "string" || externalId.length === 0
        ) {
          sendJson(response, 400, { error: "Invalid create payload" });
          return;
        }

        await withTransaction(options.pool, async (client) => {
          const records = new RecordRepository(client);
          const existing = await records.findByExternalId(externalId);
          if (existing) {
            throw new DuplicatePortalRecordError(existing.id);
          }

          await records.create({
            id,
            type: objectType,
            portalExternalId: externalId,
          });
          const occurredAt = new Date();
          for (const [field, value] of Object.entries(changedFields)) {
            await client.query(
              `INSERT INTO field_history
               (record_id, field, value, actor, source, occurred_at, applied)
               VALUES ($1, $2, $3, $4, 'portal', $5, true)`,
              [id, field, value, actor, occurredAt],
            );
            await client.query(
              `INSERT INTO field_state
               (record_id, field, value, effective_at, actor, source, version)
               VALUES ($1, $2, $3, $4, $5, 'portal', 1)`,
              [id, field, value, occurredAt, actor],
            );
          }
          await client.query(
            `INSERT INTO outbox
             (id, record_id, operation, fields, status, attempts, next_attempt_at)
             VALUES ($1, $2, 'create', $3, 'pending', 0, NOW())`,
            [crypto.randomUUID(), id, JSON.stringify(changedFields)],
          );
        });
        sendJson(response, 201, { id: body.id });
        return;
      }

      const match = url.pathname.match(/^\/api\/records\/([^/]+)$/);
      if (request.method === "PATCH" && match) {
        const recordId = decodeURIComponent(match[1]);
        const expectedVersions = body.expectedVersions;
        if (!expectedVersions || typeof expectedVersions !== "object" || Array.isArray(expectedVersions)) {
          sendJson(response, 400, { error: "Invalid expectedVersions" });
          return;
        }
        const normalizedVersions: Record<string, number> = {};
        for (const [field, version] of Object.entries(expectedVersions)) {
          if (!Number.isSafeInteger(version) || (version as number) < 0) {
            sendJson(response, 400, { error: "Invalid expectedVersions" });
            return;
          }
          normalizedVersions[field] = version as number;
        }

        await withTransaction(options.pool, async (client) => {
          const records = new RecordRepository(client);
          const record = await records.lockById(client, recordId);
          if (!record) {
            throw new UnknownPortalRecordError(recordId);
          }
          await new FieldRepository(client).applyPortalEdit({
            recordId,
            actor,
            occurredAt: new Date(),
            changedFields,
            expectedVersions: normalizedVersions,
          });
        });
        sendJson(response, 200, { id: recordId });
        return;
      }

      sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof PortalVersionConflict) {
        sendJson(response, 409, { error: error.message });
        return;
      }
      if (error instanceof UnknownPortalRecordError) {
        sendJson(response, 404, { error: "Unknown portal record" });
        return;
      }
      if (error instanceof DuplicatePortalRecordError) {
        sendJson(response, 409, { error: "Portal external ID already exists" });
        return;
      }
      console.error("Portal API failed", error);
      sendJson(response, 500, { error: "Portal request failed" });
    }
  });
}

class UnknownPortalRecordError extends Error {}
class DuplicatePortalRecordError extends Error {}

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { newDb } from "pg-mem";
import { migrate } from "../src/db/migrate.js";
import { RecordRepository } from "../src/db/repositories.js";
import { createWebhookServer } from "../src/http/webhook.js";

async function setup() {
  const mem = newDb();
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  await migrate(pool, path.join(process.cwd(), "src", "db", "migrations"));
  await new RecordRepository(pool).create({
    id: "0031A00000Abc",
    sfId: "0031A00000Abc",
    type: "Contact",
  });

  const secret = "test-webhook-secret";
  const server = createWebhookServer({ pool, webhookSecret: secret });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/webhooks/salesforce`;

  const post = async (body: string, signature?: string) => {
    return fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-salesforce-signature":
          signature ?? crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex"),
      },
      body,
    });
  };

  return { pool, server, post };
}

test("webhook rejects bad signatures, invalid schemas, and oversized bodies", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  const valid = JSON.stringify({
    eventId: "evt-bad-signature",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:30:04.000Z",
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+919876543210" },
  });

  assert.equal((await context.post(valid, "not-a-valid-signature")).status, 401);

  const badSchema = JSON.stringify({
    eventId: "evt-bad",
    recordId: "",
    objectType: "Invoice",
    occurredAt: "not-a-date",
    changedBy: "",
    changedFields: [],
  });
  assert.equal((await context.post(badSchema)).status, 400);

  const oversized = JSON.stringify({
    eventId: "evt-big",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:30:04.000Z",
    changedBy: "sales.user@client.example",
    changedFields: { phone: "x".repeat(1024 * 1024) },
  });
  assert.equal((await context.post(oversized)).status, 413);
});

test("duplicate webhook is committed once and returns 200 twice", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  const body = JSON.stringify({
    eventId: "evt-duplicate",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:30:04.000Z",
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+919876543210" },
  });

  assert.equal((await context.post(body)).status, 200);
  assert.equal((await context.post(body)).status, 200);

  const history = await context.pool.query(
    "SELECT COUNT(*) AS count FROM field_history WHERE record_id = $1 AND field = 'phone'",
    ["0031A00000Abc"],
  );
  assert.equal(Number(history.rows[0].count), 1);
});

test("older webhook is retained in history and does not replace newer state", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  const newer = JSON.stringify({
    eventId: "evt-new",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:31:04.000Z",
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+111" },
  });
  const older = JSON.stringify({
    eventId: "evt-old",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:30:04.000Z",
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+000" },
  });

  assert.equal((await context.post(newer)).status, 200);
  assert.equal((await context.post(older)).status, 200);

  const state = await context.pool.query(
    "SELECT value FROM field_state WHERE record_id = $1 AND field = 'phone'",
    ["0031A00000Abc"],
  );
  assert.equal(state.rows[0].value, "+111");

  const history = await context.pool.query(
    "SELECT value, applied FROM field_history WHERE record_id = $1 AND field = 'phone' ORDER BY occurred_at",
    ["0031A00000Abc"],
  );
  assert.deepEqual(history.rows, [
    { value: "+000", applied: false },
    { value: "+111", applied: true },
  ]);
});

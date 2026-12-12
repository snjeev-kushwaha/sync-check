import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { newDb } from "pg-mem";
import { migrate } from "../src/infra/db/migrate.js";
import { RecordRepository } from "../src/infra/db/repositories.js";
import { createWebhookServer, type SalesforceWebhookBody } from "../src/http/webhook.js";
import { FakeSalesforce } from "../src/fake-salesforce/fake-salesforce.js";
import { SalesforceWorker } from "../src/worker/salesforce-worker.js";

async function setup(integrationUser?: string) {
  const mem = newDb();
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  await migrate(pool, path.join(process.cwd(), "src", "infra", "db", "migrations"));
  await new RecordRepository(pool).create({
    id: "0031A00000Abc",
    sfId: "0031A00000Abc",
    type: "Contact",
  });

  const secret = "test-webhook-secret";
  const server = createWebhookServer({ pool, webhookSecret: secret, integrationUser });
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

  return { pool, server, baseUrl, post };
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

test("unknown Salesforce records are stored and queued for snapshot completion", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  const body = JSON.stringify({
    eventId: "evt-unknown",
    recordId: "003-new",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:30:04.000Z",
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+123" },
  });
  assert.equal((await context.post(body)).status, 200);
  const record = await context.pool.query(
    "SELECT sf_id, initial_sync_pending FROM records WHERE id = '003-new'",
  );
  assert.equal(record.rows[0].sf_id, "003-new");
  assert.equal(record.rows[0].initial_sync_pending, true);
  const state = await context.pool.query(
    "SELECT value FROM field_state WHERE record_id = '003-new' AND field = 'phone'",
  );
  assert.equal(state.rows[0].value, "+123");
});

test("worker fills omitted fields for an unknown partial Salesforce record", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  const fake = new FakeSalesforce({
    webhookUrl: context.baseUrl,
    webhookSecret: "test-webhook-secret",
  });
  await fake.simulateSalesforceEdit({
    recordId: "003-partial",
    objectType: "Contact",
    changedFields: { phone: "+123", email: "pat@example.test" },
    actor: "sales.user@client.example",
    deliverWebhook: false,
  });
  const body = JSON.stringify({
    eventId: "evt-partial",
    recordId: "003-partial",
    objectType: "Contact",
    occurredAt: new Date().toISOString(),
    changedBy: "sales.user@client.example",
    changedFields: { phone: "+123" },
  });
  assert.equal((await context.post(body)).status, 200);

  await new SalesforceWorker({
    pool: context.pool,
    crm: fake,
    requestsPerSecond: 100,
  }).pollOnce();
  const fields = await context.pool.query(
    "SELECT field, value FROM field_state WHERE record_id = '003-partial' ORDER BY field",
  );
  assert.deepEqual(fields.rows, [
    { field: "email", value: "pat@example.test" },
    { field: "phone", value: "+123" },
  ]);
  const record = await context.pool.query(
    "SELECT initial_sync_pending FROM records WHERE id = '003-partial'",
  );
  assert.equal(record.rows[0].initial_sync_pending, false);
});

test("webhook links portal-created records by external ID and rejects object-type mismatch", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  await new RecordRepository(context.pool).create({
    id: "local-contact",
    type: "Contact",
    portalExternalId: "local-contact",
  });
  const linked: SalesforceWebhookBody = {
    eventId: "evt-link",
    recordId: "003-linked",
    objectType: "Contact",
    occurredAt: "2026-11-02T11:30:04.000Z",
    changedBy: "sync.integration@example.test",
    changedFields: { phone: "+456" },
    externalId: "local-contact",
  };
  assert.equal((await context.post(JSON.stringify(linked))).status, 200);
  const row = await context.pool.query(
    "SELECT id, sf_id FROM records WHERE portal_external_id = 'local-contact'",
  );
  assert.deepEqual(row.rows, [{ id: "local-contact", sf_id: "003-linked" }]);
  const recordCount = await context.pool.query("SELECT COUNT(*) AS count FROM records");
  assert.equal(Number(recordCount.rows[0].count), 2);

  const mismatched = JSON.stringify({
    ...linked,
    eventId: "evt-mismatch",
    recordId: "0031A00000Abc",
    objectType: "Customer",
  });
  assert.equal((await context.post(mismatched)).status, 409);
});

test("webhook server rejects an empty HMAC secret", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  assert.throws(
    () => createWebhookServer({ pool: context.pool, webhookSecret: "" }),
    /webhookSecret must be configured/,
  );
});

test("full-record webhook applies only changed fields", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value, sf_seen_at)
     VALUES ('0031A00000Abc', 'city', 'Noida', NOW() - INTERVAL '1 hour', 'sales',
             'salesforce', 1, 'Noida', NOW() - INTERVAL '1 hour')`,
  );
  const body = JSON.stringify({
    eventId: "evt-full-record-changed",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: new Date().toISOString(),
    changedBy: "sales.user@client.example",
    fullRecord: true,
    changedFields: { city: "Noida", phone: "+919876543210" },
  });

  assert.equal((await context.post(body)).status, 200);
  const state = await context.pool.query(
    "SELECT field, value FROM field_state WHERE record_id = '0031A00000Abc' ORDER BY field",
  );
  assert.deepEqual(state.rows, [
    { field: "city", value: "Noida" },
    { field: "phone", value: "+919876543210" },
  ]);
  const cityHistory = await context.pool.query(
    "SELECT COUNT(*) AS count FROM field_history WHERE record_id = '0031A00000Abc' AND field = 'city'",
  );
  assert.equal(Number(cityHistory.rows[0].count), 0);
});

test("stale full-record webhook cannot overwrite newer field state", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value, sf_seen_at)
     VALUES ('0031A00000Abc', 'city', 'Current portal value', NOW(),
             'finance', 'portal', 2, 'Current Salesforce value', NOW())`,
  );
  const body = JSON.stringify({
    eventId: "evt-full-record-stale",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: new Date(Date.now() - 60_000).toISOString(),
    changedBy: "sales.user@client.example",
    fullRecord: true,
    changedFields: { city: "Stale Salesforce value" },
  });

  assert.equal((await context.post(body)).status, 200);
  const state = await context.pool.query(
    "SELECT value, sf_value FROM field_state WHERE record_id = '0031A00000Abc' AND field = 'city'",
  );
  assert.deepEqual(state.rows[0], {
    value: "Current portal value",
    sf_value: "Current Salesforce value",
  });
});

test("full-record echo confirms exact operation without changing portal state", async (t) => {
  const integrationUser = "sync.integration@example.test";
  const context = await setup(integrationUser);
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value)
     VALUES ('0031A00000Abc', 'city', 'Noida', NOW(), 'finance', 'portal', 1, NULL)`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields, status)
     VALUES ('outbox-full-echo', '0031A00000Abc', 'update',
             '{"city":"Noida"}', 'sent')`,
  );
  const body = JSON.stringify({
    eventId: "evt-full-record-echo",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: new Date().toISOString(),
    changedBy: integrationUser,
    operationId: "outbox-full-echo",
    fullRecord: true,
    changedFields: { city: "Noida", phone: "+919876543210" },
  });

  assert.equal((await context.post(body)).status, 200);
  const state = await context.pool.query(
    "SELECT value, sf_value, source, actor FROM field_state WHERE record_id = '0031A00000Abc' AND field = 'city'",
  );
  assert.deepEqual(state.rows[0], {
    value: "Noida",
    sf_value: "Noida",
    source: "portal",
    actor: "finance",
  });
});

test("late winning Salesforce webhook queues repair for an already-sent older portal value", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  const portalEditAt = new Date(Date.now() - 20_000);
  const salesforceEditAt = new Date(Date.now() - 10_000);
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value)
     VALUES ('0031A00000Abc', 'city', 'Portal value', $1, 'finance', 'portal', 1, 'Portal value')`,
    [portalEditAt],
  );
  await context.pool.query(
    `INSERT INTO outbox
     (id, record_id, operation, fields, status, sent_at, sent_values)
     VALUES ('outbox-already-sent', '0031A00000Abc', 'update',
             '{"city":"Portal value"}', 'sent', NOW(), '{"city":"Portal value"}')`,
  );
  const body = JSON.stringify({
    eventId: "evt-crossed-write",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: salesforceEditAt.toISOString(),
    changedBy: "sales.user@client.example",
    changedFields: { city: "Salesforce value" },
  });

  assert.equal((await context.post(body)).status, 200);
  const state = await context.pool.query(
    "SELECT value FROM field_state WHERE record_id = '0031A00000Abc' AND field = 'city'",
  );
  assert.equal(state.rows[0].value, "Salesforce value");
  const repairs = await context.pool.query(
    `SELECT fields FROM outbox
     WHERE record_id = '0031A00000Abc' AND status = 'pending'`,
  );
  assert.deepEqual(repairs.rows, [{ fields: { city: "Salesforce value" } }]);
});

test("uncorrelated integration-user webhook is recorded for review, not applied as a real edit", async (t) => {
  const integrationUser = "sync.integration@example.test";
  const context = await setup(integrationUser);
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value)
     VALUES ('0031A00000Abc', 'city', 'Noida', NOW(), 'finance', 'portal', 2, 'Noida')`,
  );
  const body = JSON.stringify({
    eventId: "evt-ambiguous-echo",
    recordId: "0031A00000Abc",
    objectType: "Contact",
    occurredAt: new Date(Date.now() + 10_000).toISOString(),
    changedBy: integrationUser,
    changedFields: { city: "Delhi" },
  });

  assert.equal((await context.post(body)).status, 202);
  const state = await context.pool.query(
    "SELECT value, actor, source FROM field_state WHERE record_id = '0031A00000Abc' AND field = 'city'",
  );
  assert.deepEqual(state.rows[0], {
    value: "Noida",
    actor: "finance",
    source: "portal",
  });
  const history = await context.pool.query(
    "SELECT applied FROM field_history WHERE record_id = '0031A00000Abc' AND field = 'city'",
  );
  assert.deepEqual(history.rows, [{ applied: false }]);
});

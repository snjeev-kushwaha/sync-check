import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { newDb } from "pg-mem";
import { migrate } from "../src/infra/db/migrate.js";
import { FieldRepository, RecordRepository } from "../src/infra/db/repositories.js";
import { createPortalServer } from "../src/http/portal.js";
import {
  SalesforceWorker,
} from "../src/worker/salesforce-worker.js";
import {
  SalesforceClientError,
  type SalesforceClient,
} from "../src/infra/crm/salesforce-client.js";
import { withTransaction } from "../src/infra/db/transaction.js";
import { FakeSalesforce } from "../src/fake-salesforce/fake-salesforce.js";
import { RuntimeStateRepository } from "../src/infra/db/runtime-state.js";
import { SalesforceRateLimiter } from "../src/infra/crm/rate-limiter.js";

async function setup(
  authorizeRecord: (actor: string, recordId: string, action: "create" | "write") => boolean =
    () => true,
) {
  const mem = newDb();
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  await migrate(pool, path.join(process.cwd(), "src", "infra", "db", "migrations"));
  const actors = new Map([
    ["stub-finance", "finance.user@client.example"],
    ["stub-other", "other.user@client.example"],
  ]);
  const server = createPortalServer({
    pool,
    requestParsingOrigin: "http://localhost",
    actors,
    authorizeRecord,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    pool,
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

test("portal authorization denies out-of-scope record edits without side effects", async (t) => {
  const context = await setup((actor) => actor === "finance.user@client.example");
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  const create = await fetch(`${context.baseUrl}/api/records`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer stub-finance",
    },
    body: JSON.stringify({
      id: "scoped-record",
      objectType: "Customer",
      portalExternalId: "scoped-record",
      changedFields: { name: "Original" },
    }),
  });
  assert.equal(create.status, 201);

  const patch = await fetch(`${context.baseUrl}/api/records/scoped-record`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer stub-other",
    },
    body: JSON.stringify({
      changedFields: { name: "Unauthorized" },
      expectedVersions: { name: 1 },
    }),
  });
  assert.equal(patch.status, 403);
  const state = await context.pool.query(
    "SELECT value FROM field_state WHERE record_id = 'scoped-record' AND field = 'name'",
  );
  assert.equal(state.rows[0].value, "Original");
});

test("portal edit saves fields, history and outbox atomically; actor comes from token", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  const create = await fetch(`${context.baseUrl}/api/records`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer stub-finance" },
    body: JSON.stringify({
      id: "portal-1",
      objectType: "Customer",
      portalExternalId: "portal-1",
      editedBy: "attacker@example.test",
      changedFields: { name: "Acme", status: "Active" },
    }),
  });
  assert.equal(create.status, 201);

  const missingVersion = await fetch(`${context.baseUrl}/api/records/portal-1`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer stub-finance" },
    body: JSON.stringify({
      changedFields: { name: "Stale edit" },
      expectedVersions: {},
    }),
  });
  assert.equal(missingVersion.status, 409);

  const patch = await fetch(`${context.baseUrl}/api/records/portal-1`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer stub-finance" },
    body: JSON.stringify({
      editedBy: "attacker@example.test",
      changedFields: { name: "Acme Two" },
      expectedVersions: { name: 1 },
    }),
  });
  assert.equal(patch.status, 200);

  const history = await context.pool.query(
    `SELECT actor, source FROM field_history
     WHERE record_id = 'portal-1'
     ORDER BY id`,
  );
  assert.ok(history.rows.every((row) => row.actor === "finance.user@client.example"));
  assert.ok(history.rows.every((row) => row.source === "portal"));

  const outbox = await context.pool.query(
    "SELECT operation, status FROM outbox WHERE record_id = 'portal-1'",
  );
  assert.deepEqual(
    outbox.rows
      .map((row) => [row.operation, row.status])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    [
      ["create", "pending"],
      ["update", "pending"],
    ],
  );
});

test("worker counts retries against the rate limit and backs off 429", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('portal-2', NULL, 'portal-2', 'Customer')`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields, status)
     VALUES ('outbox-2', 'portal-2', 'create', '{"name":"Acme"}', 'pending')`,
  );

  let calls = 0;
  const crm: SalesforceClient = {
    async upsert() {
      calls += 1;
      if (calls === 1) {
        return { kind: "rate-limited", retryAfterMs: 100 };
      }
      return { kind: "success", salesforceId: "001-created" };
    },
    async reconcileExternalId() {
      return null;
    },
    async fetchRecord() {
      return null;
    },
    async queryChangesSince() {
      return { records: [], nextCursor: null };
    },
  };

  const worker = new SalesforceWorker({
    pool: context.pool,
    crm,
    requestsPerSecond: 100,
  });
  await worker.pollOnce();
  let row = await context.pool.query(
    "SELECT status, attempts, next_attempt_at FROM outbox WHERE id = 'outbox-2'",
  );
  assert.equal(row.rows[0].status, "retry");
  assert.equal(row.rows[0].attempts, 1);

  await new Promise((resolve) => setTimeout(resolve, 120));
  await worker.pollOnce();
  row = await context.pool.query(
    "SELECT status, attempts, sent_at FROM outbox WHERE id = 'outbox-2'",
  );
  assert.equal(row.rows[0].status, "sent");
  assert.equal(row.rows[0].attempts, 2);
});

test("Salesforce rate slots are shared across limiter instances and survive restart", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    "UPDATE sf_rate_limit SET next_allowed_at = NOW() - INTERVAL '1 minute' WHERE id = 1",
  );
  await new SalesforceRateLimiter(context.pool).reserve(20);

  const started = Date.now();
  await new SalesforceRateLimiter(context.pool).reserve(20);
  assert.ok(Date.now() - started >= 30);
  await assert.rejects(
    new SalesforceRateLimiter(context.pool).reserve(10),
    /inconsistent rate-limit configuration/,
  );
});

test("permanent Salesforce client errors mark the outbox operation failed", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('record-permanent-error', NULL, 'record-permanent-error', 'Customer')`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields, status, next_attempt_at)
     VALUES ('outbox-permanent-error', 'record-permanent-error', 'create',
             '{"name":"Rejected"}', 'pending', NOW() - INTERVAL '1 minute')`,
  );
  const crm: SalesforceClient = {
    async upsert() {
      throw new SalesforceClientError("validation failed", {
        transient: false,
        status: 400,
      });
    },
    async reconcileExternalId() { return null; },
    async fetchRecord() { return null; },
    async queryChangesSince() { return { records: [], nextCursor: null }; },
  };

  await new SalesforceWorker({
    pool: context.pool,
    crm,
    requestsPerSecond: 100,
  }).pollOnce();
  const result = await context.pool.query(
    "SELECT status, last_error FROM outbox WHERE id = 'outbox-permanent-error'",
  );
  assert.equal(result.rows[0].status, "failed");
  assert.equal(result.rows[0].last_error, "validation failed");
});

test("timed-out create is reconciled by external ID and never duplicated", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('portal-3', NULL, 'portal-3', 'Customer')`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields, status)
     VALUES ('outbox-3', 'portal-3', 'create', '{"name":"Acme"}', 'pending')`,
  );

  let upsertCalls = 0;
  let reconcileCalls = 0;
  const crm: SalesforceClient = {
    async upsert() {
      upsertCalls += 1;
      return { kind: "timeout" };
    },
    async reconcileExternalId() {
      reconcileCalls += 1;
      return "001-existing";
    },
    async fetchRecord() {
      return null;
    },
    async queryChangesSince() {
      return { records: [], nextCursor: null };
    },
  };

  const worker = new SalesforceWorker({
    pool: context.pool,
    crm,
    requestsPerSecond: 100,
  });
  await worker.pollOnce();
  await worker.stop();

  assert.equal(upsertCalls, 1);
  assert.equal(reconcileCalls, 1);
  const record = await context.pool.query(
    "SELECT sf_id FROM records WHERE id = 'portal-3'",
  );
  assert.equal(record.rows[0].sf_id, "001-existing");

  const outbox = await context.pool.query(
    "SELECT status FROM outbox WHERE id = 'outbox-3'",
  );
  assert.equal(outbox.rows[0].status, "sent");
});

test("restart while Salesforce is down keeps the portal outbox until recovery", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  await new RecordRepository(context.pool).create({
    id: "restart-down-record",
    type: "Customer",
    portalExternalId: "restart-down-record",
  });
  const edit = await fetch(`${context.baseUrl}/api/records/restart-down-record`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer stub-finance",
    },
    body: JSON.stringify({
      changedFields: { name: "Restarted customer" },
      expectedVersions: { name: 0 },
    }),
  });
  assert.equal(edit.status, 200);

  const fake = new FakeSalesforce({
    webhookUrl: "http://127.0.0.1:1/webhooks/salesforce",
    webhookSecret: "restart-down-secret",
  });
  fake.setDown(true);
  await new SalesforceWorker({
    pool: context.pool,
    crm: fake,
    requestsPerSecond: 100,
    maxBackoffMs: 1,
  }).pollOnce();

  const beforeRestart = await context.pool.query(
    "SELECT status, attempts FROM outbox WHERE record_id = 'restart-down-record'",
  );
  assert.equal(beforeRestart.rowCount, 1);
  assert.equal(beforeRestart.rows[0].status, "retry");

  await new SalesforceWorker({
    pool: context.pool,
    crm: fake,
    requestsPerSecond: 100,
    maxBackoffMs: 1,
  }).pollOnce();

  const whileStillDown = await context.pool.query(
    "SELECT status FROM outbox WHERE record_id = 'restart-down-record'",
  );
  assert.equal(whileStillDown.rowCount, 1);
  assert.equal(whileStillDown.rows[0].status, "retry");

  fake.setDown(false);
  const restartedWorker = new SalesforceWorker({
    pool: context.pool,
    crm: fake,
    requestsPerSecond: 100,
  });
  const deadline = Date.now() + 5000;
  let afterRecovery = await context.pool.query(
    "SELECT status FROM outbox WHERE record_id = 'restart-down-record'",
  );
  while (afterRecovery.rows[0].status !== "sent" && Date.now() < deadline) {
    await restartedWorker.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));
    afterRecovery = await context.pool.query(
      "SELECT status FROM outbox WHERE record_id = 'restart-down-record'",
    );
  }

  assert.equal(afterRecovery.rows[0].status, "sent");
});

test("worker restart recovers an interrupted sending row", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('portal-restart', NULL, 'portal-restart', 'Customer')`,
  );
  await context.pool.query(
    `INSERT INTO outbox
     (id, record_id, operation, fields, status, lease_owner, lease_expires_at)
     VALUES ('outbox-restart', 'portal-restart', 'create', '{"name":"Acme"}',
             'sending', 'dead-worker', NOW() - INTERVAL '1 minute')`,
  );

  const crm: SalesforceClient = {
    async upsert() {
      return { kind: "success", salesforceId: "001-after-restart" };
    },
    async reconcileExternalId() {
      return null;
    },
    async fetchRecord() {
      return null;
    },
    async queryChangesSince() {
      return { records: [], nextCursor: null };
    },
  };
  const worker = new SalesforceWorker({
    pool: context.pool,
    crm,
    requestsPerSecond: 100,
  });

  await worker.pollOnce();
  const record = await context.pool.query(
    "SELECT sf_id FROM records WHERE id = 'portal-restart'",
  );
  const outbox = await context.pool.query(
    "SELECT status FROM outbox WHERE id = 'outbox-restart'",
  );
  assert.equal(record.rows[0].sf_id, "001-after-restart");
  assert.equal(outbox.rows[0].status, "sent");
});

test("worker reads current winning fields instead of sending stale outbox snapshots", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await new RecordRepository(context.pool).create({
    id: "record-current-value",
    sfId: "001-current",
    type: "Contact",
    portalExternalId: "record-current-value",
  });
  await new RecordRepository(context.pool).create({
    id: "customer-current-value",
    sfId: "001-parent",
    type: "Customer",
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version)
     VALUES ('record-current-value', 'customer', 'customer-current-value',
             NOW(), 'finance', 'portal', 1)`,
  );
  await withTransaction(context.pool, (client) =>
    new FieldRepository(client).applyPortalEdit({
      recordId: "record-current-value",
      actor: "finance",
      occurredAt: new Date("2026-11-02T12:00:00Z"),
      changedFields: { city: "Noida" },
      expectedVersions: { city: 0 },
    }),
  );
  await new FieldRepository(context.pool).applySalesforceFields({
    recordId: "record-current-value",
    eventId: "evt-newer-city",
    occurredAt: new Date("2026-11-02T12:01:00Z"),
    actor: "sales",
    changedFields: { city: "Delhi" },
    isEcho: false,
  });
  await context.pool.query(
    "UPDATE outbox SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE record_id = 'record-current-value'",
  );
  let sent: Record<string, string | null> | undefined;
  const crm: SalesforceClient = {
    async upsert(input) {
      sent = input.fields;
      return { kind: "success" };
    },
    async reconcileExternalId() { return null; },
    async fetchRecord() { return null; },
    async queryChangesSince() { return { records: [], nextCursor: null }; },
  };
  await new SalesforceWorker({ pool: context.pool, crm, requestsPerSecond: 100 }).pollOnce();
  assert.equal(sent?.city, "Delhi");
});

test("worker queues a repair if the winner changes while Salesforce is in flight", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await new RecordRepository(context.pool).create({
    id: "record-race",
    sfId: "001-race",
    type: "Contact",
    portalExternalId: "record-race",
  });
  await new RecordRepository(context.pool).create({
    id: "customer-race",
    sfId: "001-race-parent",
    type: "Customer",
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version)
     VALUES ('record-race', 'customer', 'customer-race', NOW(), 'finance', 'portal', 1)`,
  );
  await withTransaction(context.pool, (client) =>
    new FieldRepository(client).applyPortalEdit({
      recordId: "record-race",
      actor: "finance",
      occurredAt: new Date(Date.now() - 10_000),
      changedFields: { city: "Noida" },
      expectedVersions: { city: 0 },
    }),
  );
  await context.pool.query(
    "UPDATE outbox SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE record_id = 'record-race'",
  );

  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  let finishRequest!: () => void;
  const requestPromise = new Promise<void>((resolve) => { finishRequest = resolve; });
  const crm: SalesforceClient = {
    async upsert() {
      started();
      await requestPromise;
      return { kind: "success" };
    },
    async reconcileExternalId() { return null; },
    async fetchRecord() { return null; },
    async queryChangesSince() { return { records: [], nextCursor: null }; },
  };

  const workerPromise = new SalesforceWorker({
    pool: context.pool,
    crm,
    requestsPerSecond: 100,
  }).pollOnce();
  await startedPromise;
  await new FieldRepository(context.pool).applySalesforceFields({
    recordId: "record-race",
    eventId: "evt-race-winner",
    occurredAt: new Date(Date.now() + 10_000),
    actor: "sales",
    changedFields: { city: "Delhi" },
    isEcho: false,
  });
  finishRequest();
  await workerPromise;

  const repairs = await context.pool.query(
    `SELECT fields FROM outbox
     WHERE record_id = 'record-race' AND status = 'pending'`,
  );
  assert.equal(repairs.rows.length, 1);
  assert.deepEqual(repairs.rows[0].fields, { city: "Delhi" });
});

test("a live lease is not reclaimed by a second worker", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('record-live-lease', NULL, 'record-live-lease', 'Customer')`,
  );
  await context.pool.query(
    `INSERT INTO outbox
     (id, record_id, operation, fields, status, lease_owner, lease_expires_at)
     VALUES ('outbox-live-lease', 'record-live-lease', 'create', '{"name":"Acme"}',
             'sending', 'worker-a', NOW() + INTERVAL '1 minute')`,
  );
  let calls = 0;
  const crm: SalesforceClient = {
    async upsert() { calls += 1; return { kind: "success" }; },
    async reconcileExternalId() { return null; },
    async fetchRecord() { return null; },
    async queryChangesSince() { return { records: [], nextCursor: null }; },
  };
  await new SalesforceWorker({ pool: context.pool, crm, requestsPerSecond: 100 }).pollOnce();
  assert.equal(calls, 0);
  const row = await context.pool.query(
    "SELECT status, lease_owner FROM outbox WHERE id = 'outbox-live-lease'",
  );
  assert.equal(row.rows[0].status, "sending");
  assert.equal(row.rows[0].lease_owner, "worker-a");
});

test("a future retry does not delay a separate ready outbox row", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('record-ready', NULL, 'record-ready', 'Customer'),
            ('record-delayed', NULL, 'record-delayed', 'Customer')`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields, status, next_attempt_at)
     VALUES ('outbox-ready', 'record-ready', 'create', '{"name":"Ready"}', 'pending', NOW()),
            ('outbox-delayed', 'record-delayed', 'create', '{"name":"Later"}', 'retry', NOW() + INTERVAL '1 hour')`,
  );
  let sentExternalId: string | null = null;
  const crm: SalesforceClient = {
    async upsert(input) {
      sentExternalId = input.externalId;
      return { kind: "success" };
    },
    async reconcileExternalId() { return null; },
    async fetchRecord() { return null; },
    async queryChangesSince() { return { records: [], nextCursor: null }; },
  };
  await new SalesforceWorker({ pool: context.pool, crm, requestsPerSecond: 100 }).pollOnce();
  assert.equal(sentExternalId, "record-ready");
});

test("contact outbox waits until its customer has a Salesforce ID", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await context.pool.query(
    `INSERT INTO records (id, sf_id, portal_external_id, type)
     VALUES ('customer-not-ready', NULL, 'customer-not-ready', 'Customer'),
            ('contact-waiting', NULL, 'contact-waiting', 'Contact')`,
  );
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version)
     VALUES ('contact-waiting', 'customer', 'customer-not-ready', NOW(), 'finance', 'portal', 1)`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields)
     VALUES ('contact-create-waiting', 'contact-waiting', 'create',
             '{"fullName":"Pat","customer":"customer-not-ready"}')`,
  );
  let calls = 0;
  const crm: SalesforceClient = {
    async upsert() { calls += 1; return { kind: "success" }; },
    async reconcileExternalId() { return null; },
    async fetchRecord() { return null; },
    async queryChangesSince() { return { records: [], nextCursor: null }; },
  };
  await new SalesforceWorker({
    pool: context.pool,
    crm,
    requestsPerSecond: 100,
    pollIntervalMs: 20,
  }).pollOnce();
  assert.equal(calls, 0);
  const row = await context.pool.query(
    "SELECT status, attempts FROM outbox WHERE id = 'contact-create-waiting'",
  );
  assert.equal(row.rows[0].status, "pending");
  assert.equal(row.rows[0].attempts, 0);
});

test("startup reconciliation recovers a lost webhook without a failed outbound call", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });

  await new RecordRepository(context.pool).create({
    id: "periodic-recovery-record",
    sfId: "001-periodic",
    type: "Customer",
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value)
     VALUES ('periodic-recovery-record', 'name', 'Old name', NOW() - INTERVAL '1 hour',
             'finance', 'portal', 1, 'Old name')`,
  );

  const fake = new FakeSalesforce({
    webhookUrl: "http://127.0.0.1:1/webhooks/salesforce",
    webhookSecret: "periodic-recovery-secret",
  });
  await fake.simulateSalesforceEdit({
    recordId: "001-periodic",
    objectType: "Customer",
    changedFields: { name: "Recovered name" },
    actor: "sales.user@client.example",
    deliverWebhook: false,
  });

  const worker = new SalesforceWorker({
    pool: context.pool,
    crm: fake,
    requestsPerSecond: 100,
  });
  await worker.pollOnce();

  const state = await context.pool.query(
    "SELECT value FROM field_state WHERE record_id = 'periodic-recovery-record' AND field = 'name'",
  );
  assert.equal(state.rows[0].value, "Recovered name");
  assert.equal(fake.apiCalls.filter((call) => call.kind === "query").length, 1);
  assert.equal(
    await new RuntimeStateRepository(context.pool).get("salesforce_outage_started_at"),
    null,
  );
});

test("worker recovers Salesforce changes whose webhook was missed during an outage", async (t) => {
  const context = await setup();
  t.after(async () => {
    context.server.close();
    await context.pool.end();
  });
  await new RecordRepository(context.pool).create({
    id: "local-outage-record",
    sfId: "001-offline",
    type: "Customer",
    portalExternalId: "local-outage-record",
  });
  await context.pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version, sf_value)
     VALUES ('local-outage-record', 'city', 'Noida', NOW(), 'finance', 'portal', 1, 'Noida')`,
  );
  await context.pool.query(
    `INSERT INTO outbox (id, record_id, operation, fields, status)
     VALUES ('outbox-outage', 'local-outage-record', 'update', '{"city":"Noida"}', 'pending')`,
  );
  await context.pool.query(
    "UPDATE outbox SET next_attempt_at = NOW() - INTERVAL '1 minute' WHERE id = 'outbox-outage'",
  );

  const fake = new FakeSalesforce({
    webhookUrl: "http://127.0.0.1:1/webhooks/salesforce",
    webhookSecret: "recovery-secret",
  });
  fake.setDown(true);
  const worker = new SalesforceWorker({
    pool: context.pool,
    crm: fake,
    requestsPerSecond: 100,
    maxBackoffMs: 1,
  });
  await worker.pollOnce();
  const runtimeState = new RuntimeStateRepository(context.pool);
  assert.ok(await runtimeState.get("salesforce_outage_started_at"));

  await fake.simulateSalesforceEdit({
    recordId: "001-offline",
    objectType: "Customer",
    changedFields: { city: "Delhi" },
    actor: "sales.user@client.example",
    deliverWebhook: false,
  });
  fake.setDown(false);
  await worker.pollOnce();

  const state = await context.pool.query(
    "SELECT value FROM field_state WHERE record_id = 'local-outage-record' AND field = 'city'",
  );
  assert.equal(state.rows[0].value, "Delhi");
  assert.equal(
    await runtimeState.get("salesforce_outage_started_at"),
    null,
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { newDb } from "pg-mem";
import { migrate } from "../src/db/migrate.js";
import { createPortalServer } from "../src/http/portal.js";
import { SalesforceWorker, type SalesforceClient } from "../src/worker/salesforce-worker.js";

async function setup() {
  const mem = newDb();
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  await migrate(pool, path.join(process.cwd(), "src", "db", "migrations"));
  const actors = new Map([["stub-finance", "finance.user@client.example"]]);
  const server = createPortalServer({ pool, actors });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    pool,
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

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

  const patch = await fetch(`${context.baseUrl}/api/records/portal-1`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer stub-finance" },
    body: JSON.stringify({
      editedBy: "attacker@example.test",
      changedFields: { name: "Acme Two" },
      expectedVersions: {},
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

  await worker.waitUntilReady();
  await worker.pollOnce();
  row = await context.pool.query(
    "SELECT status, attempts, sent_at FROM outbox WHERE id = 'outbox-2'",
  );
  assert.equal(row.rows[0].status, "sent");
  assert.equal(row.rows[0].attempts, 2);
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
    `INSERT INTO outbox (id, record_id, operation, fields, status)
     VALUES ('outbox-restart', 'portal-restart', 'create', '{"name":"Acme"}', 'sending')`,
  );

  const crm: SalesforceClient = {
    async upsert() {
      return { kind: "success", salesforceId: "001-after-restart" };
    },
    async reconcileExternalId() {
      return null;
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

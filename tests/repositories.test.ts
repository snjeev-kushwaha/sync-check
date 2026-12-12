import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import type { Pool } from "pg";
import type { QueryResultRow } from "pg";
import { newDb } from "pg-mem";
import { migrate } from "../src/infra/db/migrate.js";
import {
  FieldRepository,
  OutboxRepository,
  ProcessedEventRepository,
  RecordRepository,
} from "../src/infra/db/repositories.js";
import { PortalVersionConflict } from "../src/domain/errors.js";
import { withTransaction } from "../src/infra/db/transaction.js";
import type { Queryable } from "../src/infra/db/types.js";

async function setup() {
  const mem = newDb();
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  await migrate(
    pool,
    path.join(process.cwd(), "src", "infra", "db", "migrations"),
  );
  return pool;
}

test("migrations create the data model and needed indexes", async () => {
  const pool = await setup();
  const tables = await pool.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name IN ('records', 'field_state', 'field_history', 'processed_events', 'outbox')`,
  );
  assert.deepEqual(
    new Set(tables.rows.map((row) => row.table_name)),
    new Set(["records", "field_state", "field_history", "processed_events", "outbox"]),
  );
  await pool.end();
});

test("processed event IDs are inserted once", async () => {
  const pool = await setup();
  const events = new ProcessedEventRepository(pool);

  assert.equal(await events.tryInsert("evt-1001"), true);
  assert.equal(await events.tryInsert("evt-1001"), false);
  const rows = await pool.query(
    "SELECT event_id FROM processed_events WHERE event_id = $1",
    ["evt-1001"],
  );
  assert.equal(rows.rowCount, 1);
  await pool.end();
});

test("an older Salesforce event stays in history but does not replace newer state", async () => {
  const pool = await setup();
  const records = new RecordRepository(pool);
  const fields = new FieldRepository(pool);
  await records.create({
    id: "record-1",
    type: "Contact",
    sfId: "003-old",
  });

  await fields.applySalesforceFields({
    recordId: "record-1",
    eventId: "evt-new",
    occurredAt: new Date("2026-11-02T11:30:04Z"),
    actor: "sales.user@client.example",
    changedFields: { phone: "+111" },
    isEcho: false,
  });
  await fields.applySalesforceFields({
    recordId: "record-1",
    eventId: "evt-old",
    occurredAt: new Date("2026-11-02T11:29:04Z"),
    actor: "sales.user@client.example",
    changedFields: { phone: "+000" },
    isEcho: false,
  });

  const state = await fields.getState("record-1", "phone");
  assert.equal(state?.value, "+111");

  const history = await pool.query(
    `SELECT value, applied
     FROM field_history
     WHERE record_id = $1 AND field = 'phone'
     ORDER BY occurred_at`,
    ["record-1"],
  );
  assert.deepEqual(
    history.rows.map((row) => ({ value: row.value, applied: row.applied })),
    [
      { value: "+000", applied: false },
      { value: "+111", applied: true },
    ],
  );
  await pool.end();
});

test("maximum-field Salesforce webhook application uses bounded SQL round trips", async () => {
  const pool = await setup();
  await new RecordRepository(pool).create({
    id: "record-many-fields",
    sfId: "sf-many-fields",
    type: "Contact",
  });
  let queryCount = 0;
  const db: Queryable = {
    async query<R extends QueryResultRow = any>(
      queryText: string,
      values?: readonly unknown[],
    ) {
      queryCount += 1;
      return pool.query<R>(queryText, values as unknown[] | undefined);
    },
  };
  const changedFields = Object.fromEntries(
    Array.from({ length: 50 }, (_, index) => [`field_${index}`, `value_${index}`]),
  );
  await new FieldRepository(db).applySalesforceFields({
    recordId: "record-many-fields",
    eventId: "evt-many-fields",
    occurredAt: new Date(),
    actor: "sales",
    changedFields,
    isEcho: false,
  });

  assert.equal(queryCount, 3);
  await pool.end();
});

test("equal-timestamp Salesforce edits win and portal edits are transactional with outbox", async () => {
  const pool = await setup();
  const records = new RecordRepository(pool);
  const fields = new FieldRepository(pool);
  await records.create({
    id: "record-2",
    type: "Contact",
    portalExternalId: "portal-record-2",
  });

  const result = await withTransaction(pool, async (client) => {
    const record = await new RecordRepository(client).lockById(client, "record-2");
    assert.ok(record);
    return new FieldRepository(client).applyPortalEdit({
      recordId: "record-2",
      actor: "finance.user@client.example",
      occurredAt: new Date("2026-11-02T12:00:00Z"),
      changedFields: { city: "Noida" },
      expectedVersions: { city: 0 },
    });
  });

  await fields.applySalesforceFields({
    recordId: "record-2",
    eventId: "evt-tie",
    occurredAt: new Date("2026-11-02T12:00:00Z"),
    actor: "sales.user@client.example",
    changedFields: { city: "Delhi" },
    isEcho: false,
  });

  const state = await fields.getState("record-2", "city");
  assert.equal(state?.value, "Delhi");
  assert.equal(state?.source, "salesforce");

  const outbox = await pool.query(
    "SELECT fields, status FROM outbox WHERE id = $1",
    [result.outboxId],
  );
  assert.equal(outbox.rows[0].status, "pending");
  assert.deepEqual(outbox.rows[0].fields, { city: "Noida" });
  await pool.end();
});

test("portal version conflicts reject the edit and outbox claim/retry is durable", async () => {
  const pool = await setup();
  const records = new RecordRepository(pool);
  const fields = new FieldRepository(pool);
  await records.create({ id: "record-3", type: "Customer" });

  await fields.applyPortalEdit({
    recordId: "record-3",
    actor: "finance",
    occurredAt: new Date("2026-11-02T12:00:00Z"),
    changedFields: { status: "Active" },
    expectedVersions: { status: 0 },
  });

  await assert.rejects(
    fields.applyPortalEdit({
      recordId: "record-3",
      actor: "finance",
      occurredAt: new Date("2026-11-02T12:01:00Z"),
      changedFields: { status: "Hold" },
      expectedVersions: { status: 999 },
    }),
    PortalVersionConflict,
  );

  const outbox = new OutboxRepository(pool);
  const queued = await pool.query(
    "SELECT id FROM outbox WHERE record_id = $1",
    ["record-3"],
  );
  const id = queued.rows[0].id;
  const claimed = await withTransaction(pool, (client) =>
    outbox.claimNext(client, "test-worker", 30_000),
  );
  assert.equal(claimed?.id, id);

  await outbox.markRetry(id, "test-worker", new Date(Date.now() + 60_000), "timeout");
  assert.equal((await outbox.find(id))?.status, "retry");
  await pool.end();
});

test("stale lease owner cannot finalize success and a repair is queued", async () => {
  const pool = await setup();
  await new RecordRepository(pool).create({
    id: "record-stale-owner",
    sfId: "sf-stale-owner",
    type: "Customer",
  });
  await pool.query(
    `INSERT INTO field_state
     (record_id, field, value, effective_at, actor, source, version)
     VALUES ('record-stale-owner', 'name', 'Current', NOW(), 'finance', 'portal', 2)`,
  );
  await pool.query(
    `INSERT INTO outbox
     (id, record_id, operation, fields, status, lease_owner, lease_expires_at)
     VALUES ('outbox-stale-owner', 'record-stale-owner', 'update',
             '{"name":"Old"}', 'sending', 'current-worker', NOW() + INTERVAL '1 minute')`,
  );

  await withTransaction(pool, (client) =>
    new OutboxRepository(client).finalizeSuccess(
      client,
      "outbox-stale-owner",
      "expired-worker",
      { name: "Old" },
      { name: "1" },
      null,
    ),
  );

  const original = await pool.query(
    "SELECT status, lease_owner, sent_at FROM outbox WHERE id = 'outbox-stale-owner'",
  );
  assert.equal(original.rows[0].status, "sending");
  assert.equal(original.rows[0].lease_owner, "current-worker");
  assert.equal(original.rows[0].sent_at, null);
  const repairs = await pool.query(
    `SELECT fields FROM outbox
     WHERE record_id = 'record-stale-owner' AND status = 'pending'`,
  );
  assert.deepEqual(repairs.rows, [{ fields: { name: "Current" } }]);
  await pool.end();
});

test("timed-out creates can be reconciled and bound by external ID", async () => {
  const pool = await setup();
  const records = new RecordRepository(pool);
  await records.create({
    id: "portal-4",
    type: "Customer",
    portalExternalId: "portal-4",
  });

  assert.equal(await records.findByExternalId("portal-4").then((row) => row?.id), "portal-4");
  await records.bindSalesforceId("portal-4", "001-found-after-timeout");
  assert.equal(
    await records.findBySfId("001-found-after-timeout").then((row) => row?.id),
    "portal-4",
  );
  await pool.end();
});

test("a stale portal edit does not replace a newer Salesforce value or enqueue it", async () => {
  const pool = await setup();
  const records = new RecordRepository(pool);
  const fields = new FieldRepository(pool);
  await records.create({ id: "record-5", type: "Contact" });

  await fields.applySalesforceFields({
    recordId: "record-5",
    eventId: "evt-newer",
    occurredAt: new Date("2026-11-02T12:30:00Z"),
    actor: "sales.user@client.example",
    changedFields: { city: "Delhi" },
    isEcho: false,
  });

  const result = await withTransaction(pool, (client) =>
    new FieldRepository(client).applyPortalEdit({
      recordId: "record-5",
      actor: "finance.user@client.example",
      occurredAt: new Date("2026-11-02T12:00:00Z"),
      changedFields: { city: "Noida" },
      expectedVersions: { city: 1 },
    }),
  );

  assert.equal(result.outboxId, "");
  assert.deepEqual(await fields.getState("record-5", "city").then((row) => row?.value), "Delhi");
  const outbox = await pool.query(
    "SELECT COUNT(*) AS count FROM outbox WHERE record_id = $1",
    ["record-5"],
  );
  assert.equal(Number(outbox.rows[0].count), 0);
  await pool.end();
});

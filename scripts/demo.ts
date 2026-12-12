import assert from "node:assert/strict";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { newDb } from "pg-mem";
import { DEMO_CONFIG } from "../src/config/demo.js";
import { migrate } from "../src/infra/db/migrate.js";
import { RecordRepository } from "../src/infra/db/repositories.js";
import { createPortalServer } from "../src/http/portal.js";
import { createWebhookServer, type SalesforceWebhookBody } from "../src/http/webhook.js";
import { FakeSalesforce } from "../src/fake-salesforce/fake-salesforce.js";
import { SalesforceWorker } from "../src/worker/salesforce-worker.js";

const checks: Array<{ name: string; run: () => Promise<void> }> = [];

function check(name: string, run: () => Promise<void>): void {
  checks.push({ name, run });
}

async function main(): Promise<void> {
  const {
    webhookSecret,
    portalToken,
    integrationUser,
    requestParsingOrigin,
    host,
  } = DEMO_CONFIG;
  const memoryDb = newDb();
  const adapter = memoryDb.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  const migrationDirectory = path.join(__dirname, "..", "src", "infra", "db", "migrations");
  await migrate(pool, migrationDirectory);

  const webhookServer = createWebhookServer({
    pool,
    webhookSecret,
    integrationUser,
  });
  await new Promise<void>((resolve) => webhookServer.listen(0, host, resolve));
  const webhookPort = (webhookServer.address() as AddressInfo).port;
  const fake = new FakeSalesforce({
    webhookUrl: `http://${host}:${webhookPort}/webhooks/salesforce`,
    webhookSecret,
    integrationUser,
  });

  const portalServer = createPortalServer({
    pool,
    requestParsingOrigin,
    actors: new Map([[portalToken, "finance.user@client.example"]]),
    authorizeRecord: () => true,
  });
  await new Promise<void>((resolve) => portalServer.listen(0, host, resolve));
  const portalPort = (portalServer.address() as AddressInfo).port;
  const portalUrl = `http://${host}:${portalPort}`;

  const workerOptions = {
    pool,
    crm: fake,
    requestsPerSecond: DEMO_CONFIG.salesforceRequestsPerSecond,
    maxBackoffMs: DEMO_CONFIG.maxBackoffMs,
    pollIntervalMs: DEMO_CONFIG.pollIntervalMs,
  };
  const portalCreate = async (
    id: string,
    objectType: "Customer" | "Contact",
    fields: Record<string, string | null>,
  ) => {
    const response = await fetch(`${portalUrl}/api/records`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${portalToken}`,
      },
      body: JSON.stringify({
        id,
        objectType,
        portalExternalId: id,
        changedFields: fields,
      }),
    });
    assert.equal(response.status, 201);
  };

  check("duplicate webhook is acknowledged once", async () => {
    await new RecordRepository(pool).create({
      id: "sf-duplicate",
      sfId: "sf-duplicate",
      type: "Contact",
    });
    const event: SalesforceWebhookBody = {
      eventId: "demo-duplicate-event",
      recordId: "sf-duplicate",
      objectType: "Contact",
      occurredAt: "2026-11-02T11:30:04.000Z",
      changedBy: "sales.user@client.example",
      changedFields: { phone: "+919876543210" },
    };
    assert.deepEqual(await fake.deliverWebhook(event, 2), [200, 200]);
    const history = await pool.query(
      "SELECT COUNT(*) AS count FROM field_history WHERE record_id = $1 AND field = 'phone'",
      ["sf-duplicate"],
    );
    assert.equal(Number(history.rows[0].count), 1);
  });

  check("out-of-order webhooks keep the newer value and retain history", async () => {
    await new RecordRepository(pool).create({
      id: "sf-reordered",
      sfId: "sf-reordered",
      type: "Contact",
    });
    const oldEvent: SalesforceWebhookBody = {
      eventId: "demo-old-event",
      recordId: "sf-reordered",
      objectType: "Contact",
      occurredAt: "2026-11-02T11:30:04.000Z",
      changedBy: "sales.user@client.example",
      changedFields: { phone: "+000" },
    };
    const newEvent: SalesforceWebhookBody = {
      ...oldEvent,
      eventId: "demo-new-event",
      occurredAt: "2026-11-02T11:31:04.000Z",
      changedFields: { phone: "+111" },
    };
    assert.deepEqual(await fake.deliverReordered([oldEvent, newEvent]), [200, 200]);
    const state = await pool.query(
      "SELECT value FROM field_state WHERE record_id = $1 AND field = 'phone'",
      ["sf-reordered"],
    );
    assert.equal(state.rows[0].value, "+111");
    const history = await pool.query(
      "SELECT COUNT(*) AS count FROM field_history WHERE record_id = $1 AND field = 'phone'",
      ["sf-reordered"],
    );
    assert.equal(Number(history.rows[0].count), 2);
  });

  check("Salesforce echo is not sent back to Salesforce", async () => {
    fake.setEchoWrites(true);
    await portalCreate("portal-echo", "Customer", { name: "Echo customer" });
    const worker = new SalesforceWorker(workerOptions);
    const beforeCalls = fake.apiCalls.length;
    await worker.pollOnce();
    const afterFirstCall = fake.apiCalls.length;
    assert.ok(afterFirstCall > beforeCalls);
    assert.ok(fake.apiCalls.some((call) => call.kind === "upsert"));

    const outbox = await pool.query(
      "SELECT status FROM outbox WHERE record_id = $1",
      ["portal-echo"],
    );
    assert.deepEqual(outbox.rows.map((row) => row.status), ["sent"]);
    const state = await pool.query(
      "SELECT value, sf_value, source, actor FROM field_state WHERE record_id = $1 AND field = 'name'",
      ["portal-echo"],
    );
    assert.equal(state.rows[0].value, "Echo customer");
    assert.equal(state.rows[0].sf_value, "Echo customer");
    assert.equal(state.rows[0].source, "portal");
    assert.equal(state.rows[0].actor, "finance.user@client.example");

    await worker.pollOnce();
    assert.equal(fake.apiCalls.length, afterFirstCall);
    fake.setEchoWrites(false);
  });

  check("pending outbox survives outage and worker restart", async () => {
    fake.setDown(true);
    await portalCreate("portal-outage", "Customer", { name: "Outage customer" });
    const firstWorker = new SalesforceWorker(workerOptions);
    await firstWorker.pollOnce();

    const pending = await pool.query(
      "SELECT status, attempts FROM outbox WHERE record_id = $1",
      ["portal-outage"],
    );
    assert.equal(pending.rows[0].status, "retry");
    assert.equal(pending.rows[0].attempts, 1);

    const restartedWhileDown = new SalesforceWorker(workerOptions);
    await restartedWhileDown.pollOnce();
    const stillPending = await pool.query(
      "SELECT status FROM outbox WHERE record_id = $1",
      ["portal-outage"],
    );
    assert.equal(stillPending.rowCount, 1);
    assert.equal(stillPending.rows[0].status, "retry");

    fake.setDown(false);
    const restartedWorker = new SalesforceWorker(workerOptions);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await restartedWorker.pollOnce();
      const result = await pool.query(
        "SELECT status, attempts FROM outbox WHERE record_id = $1",
        ["portal-outage"],
      );
      if (result.rows[0].status === "sent") {
        assert.ok(Number(result.rows[0].attempts) >= 2);
        const record = await pool.query(
          "SELECT sf_id FROM records WHERE id = $1",
          ["portal-outage"],
        );
        assert.ok(record.rows[0].sf_id);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Outbox did not drain after recovery");
  });

  let failures = 0;
  for (const item of checks) {
    try {
      await item.run();
      console.log(`PASS ${item.name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${item.name}`);
      console.error(error);
    }
  }

  await new Promise<void>((resolve, reject) => {
    webhookServer.close((error) => error ? reject(error) : resolve());
    portalServer.close();
  });
  await pool.end();

  console.log(`${checks.length - failures}/${checks.length} demo checks passed`);
  if (failures > 0) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error("Demo failed to initialize", error);
  process.exitCode = 1;
});

import assert from "node:assert/strict";
import test from "node:test";
import { FakeSalesforce } from "../src/fake-salesforce/fake-salesforce.js";

test("fake Salesforce can throttle and go down", async () => {
  const fake = new FakeSalesforce({
    webhookUrl: "http://127.0.0.1:1/webhooks/salesforce",
    webhookSecret: "test",
  });
  const input = {
    operation: "create" as const,
    operationId: "op-1",
    externalId: "portal-1",
    salesforceId: null,
    objectType: "Customer" as const,
    recordId: "portal-1",
    fields: { name: "Acme" },
  };

  fake.throttleNext(1, 25);
  assert.deepEqual(await fake.upsert(input), {
    kind: "rate-limited",
    retryAfterMs: 25,
  });

  fake.setDown(true);
  assert.deepEqual(await fake.upsert(input), {
    kind: "server-error",
    retryAfterMs: 1,
  });
});

test("fake Salesforce times out after accepting a create, then reconciles its external ID", async () => {
  const fake = new FakeSalesforce({
    webhookUrl: "http://127.0.0.1:1/webhooks/salesforce",
    webhookSecret: "test",
  });
  fake.timeoutNextCreateAfterAccept();

  assert.deepEqual(await fake.upsert({
    operation: "create",
    operationId: "op-2",
    externalId: "portal-2",
    salesforceId: null,
    objectType: "Customer",
    recordId: "portal-2",
    fields: { name: "Acme" },
  }), { kind: "timeout" });

  const first = await fake.reconcileExternalId("portal-2");
  assert.ok(first);
  assert.equal(await fake.reconcileExternalId("portal-2"), first);
});

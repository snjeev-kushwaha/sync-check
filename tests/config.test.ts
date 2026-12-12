import assert from "node:assert/strict";
import test from "node:test";
import { loadDemoEnvironment } from "../src/config/environment.js";

test("demo environment trims configured secrets", () => {
  assert.deepEqual(
    loadDemoEnvironment({
      WEBHOOK_SECRET: " webhook-secret ",
      DEMO_PORTAL_TOKEN: " portal-token ",
    }),
    {
      webhookSecret: "webhook-secret",
      portalToken: "portal-token",
    },
  );
});

test("demo environment rejects missing and placeholder secrets", () => {
  assert.throws(() => loadDemoEnvironment({}), /WEBHOOK_SECRET must be set/);
  assert.throws(
    () =>
      loadDemoEnvironment({
        WEBHOOK_SECRET: "replace-with-a-secret",
        DEMO_PORTAL_TOKEN: "portal-token",
      }),
    /WEBHOOK_SECRET must be set/,
  );
});

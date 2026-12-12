import assert from "node:assert/strict";
import test from "node:test";
import { loadRuntimeConfig } from "../src/config/environment.js";

function validEnvironment(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://sync:password@localhost:5432/customer_sync",
    WEBHOOK_SECRET: "a".repeat(32),
    SALESFORCE_INTEGRATION_USER: "sync@example.test",
    REQUEST_PARSING_ORIGIN: "https://portal.example.test",
  };
}

test("runtime config requires database, integration identity, and strong webhook secret", () => {
  assert.throws(() => loadRuntimeConfig({}), /DATABASE_URL is required/);

  const missingIdentity = validEnvironment();
  delete missingIdentity.SALESFORCE_INTEGRATION_USER;
  assert.throws(
    () => loadRuntimeConfig(missingIdentity),
    /SALESFORCE_INTEGRATION_USER is required/,
  );

  const shortSecret = validEnvironment();
  shortSecret.WEBHOOK_SECRET = "do-not-print-this-secret";
  assert.throws(
    () => loadRuntimeConfig(shortSecret),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("WEBHOOK_SECRET") &&
      !error.message.includes("do-not-print-this-secret"),
  );
});

test("runtime config validates URLs, ports, rates, and related timeouts", () => {
  const invalidDatabase = validEnvironment();
  invalidDatabase.DATABASE_URL = "not-a-database-url";
  assert.throws(
    () => loadRuntimeConfig(invalidDatabase),
    /DATABASE_URL must be a valid PostgreSQL connection URL/,
  );

  const invalidParsingOrigin = validEnvironment();
  invalidParsingOrigin.REQUEST_PARSING_ORIGIN = "https://portal.example.test/path";
  assert.throws(
    () => loadRuntimeConfig(invalidParsingOrigin),
    /REQUEST_PARSING_ORIGIN must be an HTTP\(S\) origin without credentials or path/,
  );

  const invalidPort = validEnvironment();
  invalidPort.PORT = "65536";
  assert.throws(() => loadRuntimeConfig(invalidPort), /PORT must be an integer/);

  const excessiveRate = validEnvironment();
  excessiveRate.SALESFORCE_REQUESTS_PER_SECOND = "101";
  assert.throws(
    () => loadRuntimeConfig(excessiveRate),
    /SALESFORCE_REQUESTS_PER_SECOND must be an integer/,
  );

  const invalidLease = validEnvironment();
  invalidLease.OUTBOX_LEASE_RENEW_INTERVAL_MS = "30000";
  assert.throws(
    () => loadRuntimeConfig(invalidLease),
    /OUTBOX_LEASE_RENEW_INTERVAL_MS must be less than OUTBOX_LEASE_MS/,
  );
});

test("runtime config applies the safe Salesforce quota default", () => {
  const config = loadRuntimeConfig(validEnvironment());
  assert.equal(config.salesforceRequestsPerSecond, 80);
  assert.equal(config.port, 3000);
  assert.equal(config.requestParsingOrigin, "https://portal.example.test");

  const maximumRate = validEnvironment();
  maximumRate.SALESFORCE_REQUESTS_PER_SECOND = "100";
  assert.equal(loadRuntimeConfig(maximumRate).salesforceRequestsPerSecond, 100);
});

test("demo uses isolated fake credentials and does not require runtime environment", async () => {
  const { DEMO_CONFIG } = await import("../src/config/demo.js");
  assert.match(DEMO_CONFIG.webhookSecret, /^demo-only-/);
  assert.match(DEMO_CONFIG.portalToken, /^demo-only-/);
  assert.equal(DEMO_CONFIG.salesforceRequestsPerSecond, 80);
});

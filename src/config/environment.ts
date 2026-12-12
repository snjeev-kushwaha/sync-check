import dotenv from "dotenv";
import { isIP } from "node:net";

export interface RuntimeConfig {
  databaseUrl: string;
  webhookSecret: string;
  salesforceIntegrationUser: string;
  requestParsingOrigin: string;
  host: string;
  port: number;
  salesforceRequestsPerSecond: number;
  workerPollIntervalMs: number;
  workerMaxBackoffMs: number;
  outboxLeaseMs: number;
  outboxLeaseRenewIntervalMs: number;
  outboxRetryBaseDelayMs: number;
  outboxRetryJitterMs: number;
  recoveryOverlapMs: number;
  recoveryPageSize: number;
  recoveryIntervalMs: number;
  httpBodyLimitBytes: number;
}

export const DEFAULT_RUNTIME_SETTINGS = {
  host: "0.0.0.0",
  port: 3000,
  salesforceRequestsPerSecond: 80,
  workerPollIntervalMs: 1000,
  workerMaxBackoffMs: 60_000,
  outboxLeaseMs: 30_000,
  outboxLeaseRenewIntervalMs: 10_000,
  outboxRetryBaseDelayMs: 1000,
  outboxRetryJitterMs: 250,
  recoveryOverlapMs: 5 * 60_000,
  recoveryPageSize: 200,
  recoveryIntervalMs: 60_000,
  httpBodyLimitBytes: 1024 * 1024,
} as const;

export function loadRuntimeConfig(
  env?: NodeJS.ProcessEnv,
): RuntimeConfig {
  const values = env ?? loadProcessEnvironment();
  const databaseUrl = requiredString(values, "DATABASE_URL");
  validateDatabaseUrl(databaseUrl);
  const webhookSecret = requiredSecret(values, "WEBHOOK_SECRET");
  const salesforceIntegrationUser = requiredString(
    values,
    "SALESFORCE_INTEGRATION_USER",
  );
  const requestParsingOrigin = validateRequestParsingOrigin(
    requiredString(values, "REQUEST_PARSING_ORIGIN"),
  );
  const host = optionalString(values, "HOST", DEFAULT_RUNTIME_SETTINGS.host);
  if (!isIP(host) && !/^(localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(host)) {
    throw new Error("HOST must be an IP address or valid hostname");
  }
  const config: RuntimeConfig = {
    databaseUrl,
    webhookSecret,
    salesforceIntegrationUser,
    requestParsingOrigin,
    host,
    port: integer(values, "PORT", DEFAULT_RUNTIME_SETTINGS.port, 1, 65535),
    salesforceRequestsPerSecond: integer(
      values,
      "SALESFORCE_REQUESTS_PER_SECOND",
      DEFAULT_RUNTIME_SETTINGS.salesforceRequestsPerSecond,
      1,
      100,
    ),
    workerPollIntervalMs: integer(
      values,
      "WORKER_POLL_INTERVAL_MS",
      DEFAULT_RUNTIME_SETTINGS.workerPollIntervalMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    workerMaxBackoffMs: integer(
      values,
      "WORKER_MAX_BACKOFF_MS",
      DEFAULT_RUNTIME_SETTINGS.workerMaxBackoffMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    outboxLeaseMs: integer(
      values,
      "OUTBOX_LEASE_MS",
      DEFAULT_RUNTIME_SETTINGS.outboxLeaseMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    outboxLeaseRenewIntervalMs: integer(
      values,
      "OUTBOX_LEASE_RENEW_INTERVAL_MS",
      DEFAULT_RUNTIME_SETTINGS.outboxLeaseRenewIntervalMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    outboxRetryBaseDelayMs: integer(
      values,
      "OUTBOX_RETRY_BASE_DELAY_MS",
      DEFAULT_RUNTIME_SETTINGS.outboxRetryBaseDelayMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    outboxRetryJitterMs: integer(
      values,
      "OUTBOX_RETRY_JITTER_MS",
      DEFAULT_RUNTIME_SETTINGS.outboxRetryJitterMs,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    recoveryOverlapMs: integer(
      values,
      "RECOVERY_OVERLAP_MS",
      DEFAULT_RUNTIME_SETTINGS.recoveryOverlapMs,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    recoveryPageSize: integer(
      values,
      "RECOVERY_PAGE_SIZE",
      DEFAULT_RUNTIME_SETTINGS.recoveryPageSize,
      1,
      1000,
    ),
    recoveryIntervalMs: integer(
      values,
      "RECOVERY_INTERVAL_MS",
      DEFAULT_RUNTIME_SETTINGS.recoveryIntervalMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    httpBodyLimitBytes: integer(
      values,
      "HTTP_BODY_LIMIT_BYTES",
      DEFAULT_RUNTIME_SETTINGS.httpBodyLimitBytes,
      1,
      10 * 1024 * 1024,
    ),
  };

  if (config.outboxLeaseRenewIntervalMs >= config.outboxLeaseMs) {
    throw new Error(
      "OUTBOX_LEASE_RENEW_INTERVAL_MS must be less than OUTBOX_LEASE_MS",
    );
  }
  if (config.outboxRetryBaseDelayMs > config.workerMaxBackoffMs) {
    throw new Error(
      "OUTBOX_RETRY_BASE_DELAY_MS must not exceed WORKER_MAX_BACKOFF_MS",
    );
  }
  return config;
}

export function validateRequestParsingOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("REQUEST_PARSING_ORIGIN must be an HTTP(S) origin");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error("REQUEST_PARSING_ORIGIN must be an HTTP(S) origin without credentials or path");
  }
  return url.origin;
}

function loadProcessEnvironment(): NodeJS.ProcessEnv {
  const result = dotenv.config({ quiet: true });
  if (result.error && (result.error as NodeJS.ErrnoException).code !== "ENOENT") {
    throw new Error("Unable to load the .env configuration file");
  }
  return process.env;
}

function requiredString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value || value.startsWith("replace-with-")) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function requiredSecret(env: NodeJS.ProcessEnv, name: string): string {
  const value = requiredString(env, name);
  if (value.length < 32) {
    throw new Error(`${name} must be at least 32 characters`);
  }
  return value;
}

function optionalString(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): string {
  const value = env[name]?.trim() ?? "";
  if (!value) {
    return fallback;
  }
  if (/\s/.test(value)) {
    throw new Error(`${name} must not contain whitespace`);
  }
  return value;
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function validateDatabaseUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL");
  }
  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    !url.hostname ||
    !url.pathname || url.pathname === "/"
  ) {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL");
  }
  if (
    url.username.startsWith("replace-with-") ||
    url.password.startsWith("replace-with-")
  ) {
    throw new Error("DATABASE_URL must not contain placeholder credentials");
  }
}

export const DEMO_CONFIG = {
  webhookSecret: "demo-only-webhook-secret-not-for-real-use",
  portalToken: "demo-only-portal-token-not-for-real-use",
  integrationUser: "sync.integration@example.test",
  requestParsingOrigin: "http://localhost",
  host: "127.0.0.1",
  salesforceRequestsPerSecond: 80,
  pollIntervalMs: 10,
  maxBackoffMs: 1,
  fakeRetryAfterMs: 1000,
} as const;

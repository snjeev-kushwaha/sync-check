import { loadRuntimeConfig } from "./config/environment.js";
export type { RuntimeConfig } from "./config/environment.js";

export { migrate } from "./infra/db/migrate.js";
export {
  FieldRepository,
  OutboxRepository,
  ProcessedEventRepository,
  RecordRepository,
} from "./infra/db/repositories.js";
export { PortalVersionConflict } from "./domain/errors.js";
export { withTransaction } from "./infra/db/transaction.js";
export {
  classifySalesforceWebhook,
  isDuplicateWebhook,
  resolveCrossedWrite,
  resolveFieldConflict,
} from "./domain/sync-rules.js";
export {
  createWebhookServer,
  validateWebhookBody,
  verifyWebhookSignature,
  DEFAULT_WEBHOOK_BODY_LIMIT_BYTES,
} from "./http/webhook.js";
export { createPortalServer, DEFAULT_PORTAL_BODY_LIMIT_BYTES } from "./http/portal.js";
export { SalesforceWorker } from "./worker/salesforce-worker.js";
export { SalesforceRateLimiter } from "./infra/crm/rate-limiter.js";
export {
  SalesforceClientError,
  type SalesforceChange,
  type SalesforceClient,
  type SalesforceResult,
  type SalesforceSnapshot,
} from "./infra/crm/salesforce-client.js";
export type { SalesforceWebhookBody } from "./domain/events.js";

if (require.main === module) {
  try {
    loadRuntimeConfig();
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Invalid runtime configuration",
    );
    process.exitCode = 1;
  }
}
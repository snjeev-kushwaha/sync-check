import type { FieldSource } from "../../domain/sync-rules.js";
export type { FieldSource } from "../../domain/sync-rules.js";

export type RecordType = "Customer" | "Contact";

export interface RecordRow {
  id: string;
  sf_id: string | null;
  portal_external_id: string | null;
  type: RecordType;
  created_at: Date;
  initial_sync_pending: boolean;
  initial_sync_error: string | null;
}

export interface FieldStateRow {
  record_id: string;
  field: string;
  value: string | null;
  effective_at: Date;
  actor: string;
  source: FieldSource;
  version: string;
  sf_value: string | null;
  sf_seen_at: Date | null;
}

export interface OutboxRow {
  id: string;
  record_id: string;
  operation: "create" | "update";
  fields: Record<string, string | null>;
  status: "pending" | "sending" | "retry" | "sent" | "failed";
  attempts: number;
  next_attempt_at: Date;
  sent_at: Date | null;
  sent_values: Record<string, string> | null;
  last_error: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
}

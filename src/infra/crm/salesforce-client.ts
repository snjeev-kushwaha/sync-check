export type SalesforceResult =
  | { kind: "success"; salesforceId?: string }
  | { kind: "rate-limited"; retryAfterMs: number }
  | { kind: "timeout" }
  | { kind: "server-error"; retryAfterMs?: number }
  | { kind: "rejected"; status: number; message: string };

export interface SalesforceClient {
  upsert(input: {
    operation: "create" | "update";
    operationId: string;
    externalId: string | null;
    salesforceId: string | null;
    objectType: "Customer" | "Contact";
    recordId: string;
    fields: Record<string, string | null>;
  }): Promise<SalesforceResult>;
  reconcileExternalId(externalId: string): Promise<string | null>;
  fetchRecord(salesforceId: string): Promise<SalesforceSnapshot | null>;
  queryChangesSince(
    since: Date,
    cursor: string | null,
    limit: number,
  ): Promise<{ records: SalesforceChange[]; nextCursor: string | null }>;
}

export interface SalesforceSnapshot {
  objectType: "Customer" | "Contact";
  fields: Record<string, string | null>;
  modifiedAt: Date;
  actor: string;
}

export interface SalesforceChange extends SalesforceSnapshot {
  recordId: string;
}

export class SalesforceClientError extends Error {
  constructor(
    message: string,
    readonly options: {
      transient: boolean;
      status?: number;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = "SalesforceClientError";
  }
}

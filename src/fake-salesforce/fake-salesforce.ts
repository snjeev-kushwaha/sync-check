import crypto from "node:crypto";
import type { SalesforceWebhookBody } from "../domain/events.js";
import {
  SalesforceClientError,
  type SalesforceClient,
  type SalesforceChange,
  type SalesforceResult,
  type SalesforceSnapshot,
} from "../infra/crm/salesforce-client.js";
import { DEMO_CONFIG } from "../config/demo.js";

export interface FakeSalesforceOptions {
  webhookUrl: string;
  webhookSecret: string;
  integrationUser?: string;
}

interface FakeRecord {
  id: string;
  externalId: string;
  objectType: "Customer" | "Contact";
  fields: Record<string, string | null>;
  modifiedAt: Date;
  actor: string;
}

export class FakeSalesforce implements SalesforceClient {
  private readonly recordsByExternalId = new Map<string, FakeRecord>();
  private readonly recordsById = new Map<string, FakeRecord>();
  private isDown = false;
  private echoWrites = false;
  private throttleCount = 0;
  private retryAfterMs: number = DEMO_CONFIG.fakeRetryAfterMs;
  private timeoutNextCreate = false;
  private nextSalesforceId = 1;
  private readonly changes: SalesforceChange[] = [];
  readonly apiCalls: Array<{
    kind: "upsert" | "reconcile" | "fetch" | "query";
    externalId: string | null;
  }> = [];

  constructor(private readonly options: FakeSalesforceOptions) {}

  setDown(down: boolean): void {
    this.isDown = down;
  }

  setEchoWrites(enabled: boolean): void {
    this.echoWrites = enabled;
  }

  throttleNext(
    count = 1,
    retryAfterMs: number = DEMO_CONFIG.fakeRetryAfterMs,
  ): void {
    this.throttleCount = count;
    this.retryAfterMs = retryAfterMs;
  }

  timeoutNextCreateAfterAccept(): void {
    this.timeoutNextCreate = true;
  }

  async upsert(input: {
    operation: "create" | "update";
    operationId: string;
    externalId: string | null;
    salesforceId: string | null;
    objectType: "Customer" | "Contact";
    recordId: string;
    fields: Record<string, string | null>;
  }): Promise<SalesforceResult> {
    this.apiCalls.push({ kind: "upsert", externalId: input.externalId });
    if (this.isDown) {
      return { kind: "server-error", retryAfterMs: 1 };
    }
    if (this.throttleCount > 0) {
      this.throttleCount -= 1;
      return { kind: "rate-limited", retryAfterMs: this.retryAfterMs };
    }
    if (input.operation === "create" && !input.externalId) {
      return { kind: "rejected", status: 400, message: "Create requires external ID" };
    }

    let record = input.externalId
      ? this.recordsByExternalId.get(input.externalId)
      : undefined;
    if (!record && input.operation === "update" && input.salesforceId) {
      record = this.recordsById.get(input.salesforceId);
    }

    if (!record) {
      const id = `001FAKE${String(this.nextSalesforceId++).padStart(6, "0")}`;
      record = {
        id,
        externalId: input.externalId ?? `unlinked:${input.recordId}`,
        objectType: input.objectType,
        fields: {},
        modifiedAt: new Date(),
        actor: this.options.integrationUser ?? "sync.integration@example.test",
      };
      this.recordsById.set(id, record);
      this.recordsByExternalId.set(record.externalId, record);
    }
    Object.assign(record.fields, input.fields);
    record.modifiedAt = new Date();
    record.actor = this.options.integrationUser ?? "sync.integration@example.test";
    this.changes.push({
      recordId: record.id,
      objectType: record.objectType,
      fields: { ...input.fields },
      modifiedAt: record.modifiedAt,
      actor: record.actor,
    });

    if (this.echoWrites) {
      const event: SalesforceWebhookBody = {
        eventId: `fake-echo-${crypto.randomUUID()}`,
        recordId: record.id,
        objectType: record.objectType,
        occurredAt: new Date().toISOString(),
        changedBy: this.options.integrationUser ?? "sync.integration@example.test",
        changedFields: { ...input.fields },
        externalId: input.externalId ?? undefined,
        operationId: input.operationId,
      };
      await this.deliverWebhook(event);
    }

    if (input.operation === "create" && this.timeoutNextCreate) {
      this.timeoutNextCreate = false;
      return { kind: "timeout" };
    }
    return { kind: "success", salesforceId: record.id };
  }

  async reconcileExternalId(externalId: string): Promise<string | null> {
    this.apiCalls.push({ kind: "reconcile", externalId });
    if (this.isDown) {
      throw new SalesforceClientError("Fake Salesforce is unavailable", {
        transient: true,
        retryAfterMs: DEMO_CONFIG.fakeRetryAfterMs,
      });
    }
    return this.recordsByExternalId.get(externalId)?.id ?? null;
  }

  async fetchRecord(salesforceId: string): Promise<SalesforceSnapshot | null> {
    this.apiCalls.push({ kind: "fetch", externalId: null });
    if (this.isDown) {
      throw new SalesforceClientError("Fake Salesforce is unavailable", {
        transient: true,
        retryAfterMs: DEMO_CONFIG.fakeRetryAfterMs,
      });
    }
    const record = this.recordsById.get(salesforceId);
    if (!record) {
      return null;
    }
    return {
      objectType: record.objectType,
      fields: { ...record.fields },
      modifiedAt: record.modifiedAt,
      actor: record.actor,
    };
  }

  async queryChangesSince(
    since: Date,
    cursor: string | null,
    limit: number,
  ): Promise<{ records: SalesforceChange[]; nextCursor: string | null }> {
    this.apiCalls.push({ kind: "query", externalId: null });
    if (this.isDown) {
      throw new SalesforceClientError("Fake Salesforce is unavailable", {
        transient: true,
        retryAfterMs: DEMO_CONFIG.fakeRetryAfterMs,
      });
    }
    const all = this.changes
      .filter((change) => change.modifiedAt >= since)
      .sort((left, right) => left.modifiedAt.getTime() - right.modifiedAt.getTime());
    const offset = cursor ? Number(cursor) : 0;
    const records = all.slice(offset, offset + limit);
    const nextOffset = offset + records.length;
    return {
      records,
      nextCursor: nextOffset < all.length ? String(nextOffset) : null,
    };
  }

  async simulateSalesforceEdit(input: {
    recordId: string;
    objectType: "Customer" | "Contact";
    changedFields: Record<string, string | null>;
    actor: string;
    occurredAt?: Date;
    deliverWebhook?: boolean;
  }): Promise<void> {
    let record = this.recordsById.get(input.recordId);
    if (!record) {
      record = {
        id: input.recordId,
        externalId: `unlinked:${input.recordId}`,
        objectType: input.objectType,
        fields: {},
        modifiedAt: input.occurredAt ?? new Date(),
        actor: input.actor,
      };
      this.recordsById.set(record.id, record);
      this.recordsByExternalId.set(record.externalId, record);
    }
    Object.assign(record.fields, input.changedFields);
    record.modifiedAt = input.occurredAt ?? new Date();
    record.actor = input.actor;
    const change: SalesforceChange = {
      recordId: record.id,
      objectType: record.objectType,
      fields: { ...input.changedFields },
      modifiedAt: record.modifiedAt,
      actor: input.actor,
    };
    this.changes.push(change);
    if (input.deliverWebhook !== false) {
      await this.deliverWebhook({
        eventId: `fake-sales-${crypto.randomUUID()}`,
        recordId: record.id,
        objectType: record.objectType,
        occurredAt: record.modifiedAt.toISOString(),
        changedBy: input.actor,
        changedFields: { ...input.changedFields },
      });
    }
  }

  async deliverWebhook(
    event: SalesforceWebhookBody,
    duplicateCount = 1,
  ): Promise<number[]> {
    const body = JSON.stringify(event);
    const signature = crypto
      .createHmac("sha256", this.options.webhookSecret)
      .update(body, "utf8")
      .digest("hex");
    const statuses: number[] = [];
    for (let i = 0; i < duplicateCount; i += 1) {
      const response = await fetch(this.options.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-salesforce-signature": signature,
        },
        body,
      });
      statuses.push(response.status);
      await response.arrayBuffer();
    }
    return statuses;
  }

  async deliverReordered(events: SalesforceWebhookBody[]): Promise<number[]> {
    const statuses: number[] = [];
    for (const event of [...events].reverse()) {
      statuses.push(...await this.deliverWebhook(event));
    }
    return statuses;
  }

  getRecordByExternalId(externalId: string): FakeRecord | null {
    return this.recordsByExternalId.get(externalId) ?? null;
  }
}

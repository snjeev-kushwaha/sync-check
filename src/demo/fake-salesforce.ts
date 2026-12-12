import crypto from "node:crypto";
import type { SalesforceWebhookBody } from "../http/webhook.js";
import type {
  SalesforceClient,
  SalesforceResult,
} from "../worker/salesforce-worker.js";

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
}

export class FakeSalesforce implements SalesforceClient {
  private readonly recordsByExternalId = new Map<string, FakeRecord>();
  private readonly recordsById = new Map<string, FakeRecord>();
  private isDown = false;
  private echoWrites = false;
  private throttleCount = 0;
  private retryAfterMs = 1000;
  private timeoutNextCreate = false;
  private nextSalesforceId = 1;
  readonly apiCalls: Array<{ kind: "upsert" | "reconcile"; externalId: string | null }> = [];

  constructor(private readonly options: FakeSalesforceOptions) {}

  setDown(down: boolean): void {
    this.isDown = down;
  }

  setEchoWrites(enabled: boolean): void {
    this.echoWrites = enabled;
  }

  throttleNext(count = 1, retryAfterMs = 1000): void {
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
      };
      this.recordsById.set(id, record);
      this.recordsByExternalId.set(record.externalId, record);
    }
    Object.assign(record.fields, input.fields);

    if (this.echoWrites) {
      const event: SalesforceWebhookBody = {
        eventId: `fake-echo-${crypto.randomUUID()}`,
        recordId: input.recordId,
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
      throw new Error("Fake Salesforce is unavailable");
    }
    return this.recordsByExternalId.get(externalId)?.id ?? null;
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

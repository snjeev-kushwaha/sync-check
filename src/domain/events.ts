export interface SalesforceWebhookBody {
  eventId: string;
  recordId: string;
  objectType: "Customer" | "Contact";
  occurredAt: string;
  changedBy: string;
  changedFields: Record<string, string | null>;
  externalId?: string;
  operationId?: string;
  fullRecord?: boolean;
}

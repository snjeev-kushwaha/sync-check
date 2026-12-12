export type FieldSource = "salesforce" | "portal";

export interface FieldEdit {
  value: string | null;
  effectiveAt: string;
  source: FieldSource;
  actor: string;
}

export interface ConflictOptions {
  clockSkewMs?: number;
}

export type ConflictReason =
  | "candidate-newer"
  | "salesforce-tie"
  | "current-newer"
  | "clock-skew";

export interface ConflictResult {
  winner: "candidate" | "current";
  applied: boolean;
  ambiguous: boolean;
  reason: ConflictReason;
}

export function resolveFieldConflict(
  current: FieldEdit,
  candidate: FieldEdit,
  options: ConflictOptions = {},
): ConflictResult {
  const currentMs = Date.parse(current.effectiveAt);
  const candidateMs = Date.parse(candidate.effectiveAt);
  if (!Number.isFinite(currentMs) || !Number.isFinite(candidateMs)) {
    throw new RangeError("effectiveAt must be a valid ISO timestamp");
  }

  if (candidateMs === currentMs) {
    const winner = candidate.source === "salesforce" ? "candidate" : "current";
    if (candidate.source === "portal" && current.source === "salesforce") {
      return {
        winner: "current",
        applied: false,
        ambiguous: false,
        reason: "salesforce-tie",
      };
    }
    return {
      winner,
      applied: winner === "candidate",
      ambiguous: false,
      reason: "salesforce-tie",
    };
  }

  const winner = candidateMs > currentMs ? "candidate" : "current";
  const differenceMs = Math.abs(candidateMs - currentMs);
  const skewMs = options.clockSkewMs ?? 0;
  if (skewMs > 0 && differenceMs <= skewMs && current.source !== candidate.source) {
    return {
      winner,
      applied: winner === "candidate",
      ambiguous: true,
      reason: "clock-skew",
    };
  }

  return {
    winner,
    applied: winner === "candidate",
    ambiguous: false,
    reason: winner === "candidate" ? "candidate-newer" : "current-newer",
  };
}

export function isDuplicateWebhook(
  processedEventIds: ReadonlySet<string>,
  eventId: string,
): boolean {
  return processedEventIds.has(eventId);
}

export interface SalesforceWebhook {
  eventId: string;
  changedBy: string;
  operationId?: string;
}

export interface EchoContext {
  integrationUser?: string;
  operationId?: string;
  sentValues?: Readonly<Record<string, string | null>>;
}

export type WebhookClassification = {
  kind: "echo" | "real-edit" | "ambiguous";
  reason: string;
};

export function classifySalesforceWebhook(
  webhook: SalesforceWebhook,
  context: EchoContext,
): WebhookClassification {
  if (
    webhook.operationId &&
    context.operationId &&
    webhook.operationId === context.operationId &&
    context.integrationUser &&
    webhook.changedBy === context.integrationUser
  ) {
    return { kind: "echo", reason: "operation-id matches outbound operation" };
  }

  if (
    webhook.operationId &&
    context.operationId &&
    webhook.operationId !== context.operationId
  ) {
    return { kind: "real-edit", reason: "operation-id differs from outbound operation" };
  }

  if (context.integrationUser && webhook.changedBy === context.integrationUser) {
    return {
      kind: "ambiguous",
      reason: "integration-user identity alone is insufficient correlation",
    };
  }

  return { kind: "real-edit", reason: "event is not correlated to an outbound operation" };
}

export interface CrossedWriteInput {
  winningSalesforceEffectiveAt: string;
  sentAt: string;
  sentValue: string | null;
  winningSalesforceValue: string | null;
}

export interface CrossedWriteResult {
  queueWinnerAgain: boolean;
  reason: "repair-required" | "already-sent" | "salesforce-not-older";
}

export function resolveCrossedWrite(input: CrossedWriteInput): CrossedWriteResult {
  const occurredMs = Date.parse(input.winningSalesforceEffectiveAt);
  const sentMs = Date.parse(input.sentAt);
  if (!Number.isFinite(occurredMs) || !Number.isFinite(sentMs)) {
    throw new RangeError("Crossed-write timestamps must be valid ISO timestamps");
  }

  if (occurredMs >= sentMs) {
    return {
      queueWinnerAgain: false,
      reason: "salesforce-not-older",
    };
  }
  if (input.winningSalesforceValue === input.sentValue) {
    return {
      queueWinnerAgain: false,
      reason: "already-sent",
    };
  }
  return {
    queueWinnerAgain: true,
    reason: "repair-required",
  };
}

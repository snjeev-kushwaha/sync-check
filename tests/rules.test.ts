import assert from "node:assert/strict";
import test from "node:test";
import {
  classifySalesforceWebhook,
  isDuplicateWebhook,
  resolveCrossedWrite,
  resolveFieldConflict,
} from "../src/domain/sync-rules.js";

test("equal timestamp Salesforce event wins", () => {
  const result = resolveFieldConflict(
    {
      value: "Noida",
      effectiveAt: "2026-11-02T12:00:00.000Z",
      source: "portal",
      actor: "finance",
    },
    {
      value: "Delhi",
      effectiveAt: "2026-11-02T12:00:00.000Z",
      source: "salesforce",
      actor: "sales",
    },
  );

  assert.equal(result.winner, "candidate");
  assert.equal(result.applied, true);
  assert.equal(result.reason, "salesforce-tie");
});

test("greater effective timestamp wins regardless of source", () => {
  const portalResult = resolveFieldConflict(
    {
      value: "Delhi",
      effectiveAt: "2026-11-02T12:00:00.000Z",
      source: "salesforce",
      actor: "sales",
    },
    {
      value: "Noida",
      effectiveAt: "2026-11-02T12:00:01.000Z",
      source: "portal",
      actor: "finance",
    },
  );
  assert.equal(portalResult.winner, "candidate");
  assert.equal(portalResult.applied, true);

  const oldResult = resolveFieldConflict(
    {
      value: "Noida",
      effectiveAt: "2026-11-02T12:00:01.000Z",
      source: "portal",
      actor: "finance",
    },
    {
      value: "Delhi",
      effectiveAt: "2026-11-02T12:00:00.000Z",
      source: "salesforce",
      actor: "sales",
    },
  );
  assert.equal(oldResult.winner, "current");
  assert.equal(oldResult.applied, false);
});

test("clock skew marks near-simultaneous Salesforce and portal edits ambiguous", () => {
  const result = resolveFieldConflict(
    {
      value: "Delhi",
      effectiveAt: "2026-11-02T12:00:00.000Z",
      source: "salesforce",
      actor: "sales",
    },
    {
      value: "Noida",
      effectiveAt: "2026-11-02T12:00:00.500Z",
      source: "portal",
      actor: "finance",
    },
    { clockSkewMs: 1000 },
  );

  assert.equal(result.ambiguous, true);
  assert.equal(result.reason, "clock-skew");
  assert.equal(result.winner, "candidate");
});

test("duplicate event IDs are no-ops; unknown IDs are processable", () => {
  assert.equal(isDuplicateWebhook(new Set(["evt-1"]), "evt-1"), true);
  assert.equal(isDuplicateWebhook(new Set(["evt-1"]), "evt-2"), false);
});

test("exact operation correlation identifies echo; integration identity alone is ambiguous", () => {
  const exactEcho = classifySalesforceWebhook(
    {
      eventId: "evt-echo",
      changedBy: "integration.user@client.example",
      operationId: "sync-123",
    },
    {
      integrationUser: "integration.user@client.example",
      operationId: "sync-123",
      sentValues: { city: "Noida" },
    },
  );
  assert.equal(exactEcho.kind, "echo");

  const realEdit = classifySalesforceWebhook(
    {
      eventId: "evt-real",
      changedBy: "integration.user@client.example",
      operationId: "manual-change",
    },
    {
      integrationUser: "integration.user@client.example",
      operationId: "sync-123",
      sentValues: { city: "Noida" },
    },
  );
  assert.equal(realEdit.kind, "real-edit");

  const ambiguous = classifySalesforceWebhook(
    {
      eventId: "evt-unknown",
      changedBy: "integration.user@client.example",
    },
    {
      integrationUser: "integration.user@client.example",
    },
  );
  assert.equal(ambiguous.kind, "ambiguous");
  assert.match(ambiguous.reason, /correlation/i);
});

test("crossed write queues the winning Salesforce value only when it differs from the sent value", () => {
  const repair = resolveCrossedWrite({
    winningSalesforceEffectiveAt: "2026-11-02T12:00:00.000Z",
    sentAt: "2026-11-02T12:00:10.000Z",
    sentValue: "Noida",
    winningSalesforceValue: "Delhi",
  });
  assert.equal(repair.queueWinnerAgain, true);

  const alreadySent = resolveCrossedWrite({
    winningSalesforceEffectiveAt: "2026-11-02T12:00:00.000Z",
    sentAt: "2026-11-02T12:00:10.000Z",
    sentValue: "Delhi",
    winningSalesforceValue: "Delhi",
  });
  assert.equal(alreadySent.queueWinnerAgain, false);
});

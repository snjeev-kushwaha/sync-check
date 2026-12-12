# Two-way customer and contact sync: design

## 1. Assumptions and questions

| # | Question | Assumption | If the answer is different |
|---|---|---|---|
| A1 | Peak and quiet edit rate? | Peak 10 edits/s (8 Salesforce, 2 portal); quiet 0.5/s | A portal rate near 80/s means the backlog never drains; we would need batching |
| A2 | Changed fields or full record in webhooks? | Changed fields only | Full record: diff each field against the last Salesforce value we saw |
| A3 | Can we query records changed since a time? | Yes, by SystemModstamp, with LastModifiedById | Without it, lost webhooks cannot be recovered |
| A4 | Who makes our API calls? | A dedicated integration user, shown in `changedBy` on echoes | We would have to match echoes by value and time window, which is weaker |
| A5 | Can we upsert by an external ID? | Yes, a field `Portal_Id__c` exists or can be added | A timed-out create must be looked up before any retry |
| A6 | What orders a portal edit? | Our server time at save; actor from the login session | Client time would be open to wrong clocks and tampering |
| A7 | Are clocks comparable? | Both are NTP-synced, skew under 1s | Near-simultaneous same-field edits could pick the wrong winner |
| A8 | Two portal users edit one field? | The second gets 409 with the current value and editor, then may resubmit | Silent last-write-wins would need no version check |
| A9 | How are webhooks authenticated? | HMAC signature with a shared secret | Use whatever Salesforce provides, such as mutual TLS |

## 2. Systems and interfaces
One Node.js service with two modules: HTTP API and sync worker. They communicate only through the `outbox` table. The Salesforce rate limit is reserved through a database singleton, so multiple workers and restarts share the same limit. Outbox rows use expiring worker leases.

- Salesforce to us: `POST /webhooks/salesforce` (the brief's sample, plus optional `externalId`, `operationId`, and `fullRecord`; `fullRecord=true` means `changedFields` is a snapshot of field values).
- Portal user to us: `POST /api/records`, `PATCH /api/records/:id` with `changedFields` and `expectedVersions`.
- Us to Salesforce: record API create, update, and (assumed, A3) query. All over HTTPS.

## 3. Subproblems, riskiest first
1. Deciding the current value per field while keeping history. Everything depends on it.
2. Duplicate and out-of-order webhooks.
3. Loops and crossed writes.
4. Never losing an outbound change (restart, outage, rate limit).
5. Recovering missed Salesforce changes.
6. Endpoints, security, monitoring.

## 4. Data
- `records(id, sf_id unique null, portal_external_id unique null, type, created_at, initial_sync_pending, initial_sync_error)`
- `field_state(record_id, field, value, effective_at, actor, source, version, sf_value, sf_seen_at)`, key (record_id, field)
- `field_history(id, record_id, field, value, actor, source, occurred_at, received_at, applied)`, append only
- `processed_events(event_id primary key, received_at)`
- `outbox(id, record_id, operation, fields, status, attempts, next_attempt_at, sent_at, sent_values, last_error, lease_owner, lease_expires_at)`
- `sync_state(key, value)` for recovery cursors and outage checkpoints; `sf_rate_limit` for the shared request schedule

## 5. Inbound path
Verify signature, validate schema, then in one transaction: insert `eventId` (stop if present), lock or create the record, apply each field by section 7, and write history. Reply only after commit. An unknown record becomes a placeholder even when the webhook has no portal external ID; mark it for snapshot completion and fetch the rest. A webhook carrying `externalId` can link the placeholder to a portal-created record.

## 6. Outbound path
In one transaction: check every expected field version, update `field_state`, append history, insert outbox row. The worker polls every second, sends the **current** values of the listed fields, and reserves a durable shared quota slot for every Salesforce request, including retries. The configured quota is latched in the database; all worker instances must use the same value.
- Success: set `sent_at`, `sent_values`, `sf_value`.
- 429: wait for Retry-After and keep the row. Timeout or 5xx: exponential backoff with jitter.
- Other 4xx: mark `failed`, keep it, alert.
- One leased send per record at a time. Expired leases are retried after restart. A contact waits for its customer's `sf_id`. Creates upsert by `Portal_Id__c`; after an uncertain create timeout, look up that external ID before retrying.

## 7. Both sides change a record
Compare per field, so edits to different fields both survive. The greater `effective_at` wins: `occurredAt` for Salesforce, server time for the portal. On a tie Salesforce wins. The loser stays in history.

Crossed write: Salesforce is edited, then our older value lands on top of it. If a winning Salesforce event is received after a send, but its `occurredAt` is earlier than that send's `sent_at` and the values differ, queue the current winner again. If it arrives during a send, the worker rechecks versions afterwards and requeues.

## 8. Duplicates and old events
- Duplicate: the unique `eventId` makes it a no-op, answered 200.
- Older event: always added to history; changes the current value only if newer than `effective_at`.
- Full-record payload: if `fullRecord=true`, a field is applied only when the event timestamp is newer than both `effective_at` and `sf_seen_at`, and the payload value differs from `sf_value` (or the known value when `sf_value` is not set). It adds no history entry for unchanged fields and cannot let a stale full record overwrite a newer portal or Salesforce value.

## 9. Loop rule
An event whose `changedBy` is the integration user is an echo only when its `operationId` matches a local outbox operation for that record. Record the event ID and confirm `sf_value`; do not change the current value or queue another send. An integration-user event without matching correlation is recorded as ambiguous for review and is not applied. Other Salesforce events never queue a send, except the crossed-write repair, whose correlated echo stops here. The Salesforce adapter must propagate the operation ID on echoes for exact correlation.

## 10. Six-hour outage
On disk: field state, history and outbox. Retries back off to a 60s maximum.

Recovery order:
1. Query Salesforce for records changed since the outage began, minus a 5 minute margin, using a persisted pagination cursor.
2. Apply returned field values using SystemModstamp; processed recovery IDs make repeated pages idempotent.
3. Complete snapshots for partial unknown-record placeholders.
4. Drain the outbox.

Reconciliation is not recovery-only: every worker performs one reconciliation pass at startup and then every `RECOVERY_INTERVAL_MS` (default 60 seconds), using `RECOVERY_OVERLAP_MS` (default 5 minutes) so a boundary-time webhook can be repeated. Each query or query page reserves one slot in the shared Salesforce quota; the default is 200 records per page, so one reconciliation page costs one call. These calls count toward the same 1–100 requests/second database singleton as sends and retries.

Worst case, portal edits at peak for 6 hours, no merging of rows:
- Backlog: 2 × 21,600 = 43,200
- Net drain rate: 80 − 2 new per second = 78
- Time: 43,200 / 78 = 554s = **9.2 minutes**

Recovery query: at most 8 × 21,600 = 172,800 records; at an assumed 200 per page that is 864 requests, about 11s at 80/s.

Limits: the query shows only the latest value and last modifier, so intermediate Salesforce edits are lost from history unless their webhooks arrive. SystemModstamp is per record, so same-field ordering is approximate here.

## 11. Numbers to watch
| Number | Call someone when |
|---|---|
| Oldest pending outbox row | over 30s for 5 minutes |
| Failed (rejected) rows | more than 0 for 15 minutes |
| Webhook delay (received minus occurredAt), p95 | over 20s for 5 minutes |

## 12. Authorization and deployment requirements
The portal server requires an injected `authorizeRecord(actor, recordId, action)` policy for both creates and writes; the demo policy grants access, but production must provide tenant- and record-scope checks. The current bearer-token map is a test stub, not production authentication. All application instances must share the same PostgreSQL database for outbox leases, recovery cursors, and rate-limit reservations.

## 13. Left out
Deletes, login screens, UI, second region, real Salesforce load test, initial load of the 5 million records.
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
One Node.js service with two modules: HTTP API and sync worker. They communicate only through the `outbox` table. One process keeps the rate limit in one place.

- Salesforce to us: `POST /webhooks/salesforce` (the brief's sample, plus optional `externalId` to link our creates).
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
- `records(id, sf_id unique null, type, created_at)`
- `field_state(record_id, field, value, effective_at, actor, source, version, sf_value, sf_seen_at)`, key (record_id, field)
- `field_history(id, record_id, field, value, actor, source, occurred_at, received_at, applied)`, append only
- `processed_events(event_id primary key, received_at)`
- `outbox(id, record_id, operation, fields, status, attempts, next_attempt_at, sent_at, sent_values, last_error)`

## 5. Inbound path
Verify signature, validate schema, then in one transaction: insert `eventId` (stop if present), lock the record, apply each field by section 7, write history. Reply 200 only after commit. For an unknown record with partial fields, store what arrived and fetch the rest.

## 6. Outbound path
In one transaction: check versions, update `field_state`, append history, insert outbox row. The worker polls every second, sends the **current** values of the listed fields, and runs at 80 requests/s including retries.
- Success: set `sent_at`, `sent_values`, `sf_value`.
- 429: wait for Retry-After and keep the row. Timeout or 5xx: exponential backoff with jitter.
- Other 4xx: mark `failed`, keep it, alert.
- One send per record at a time. A contact waits for its customer's `sf_id`. Creates upsert by `Portal_Id__c`.

## 7. Both sides change a record
Compare per field, so edits to different fields both survive. The greater `effective_at` wins: `occurredAt` for Salesforce, server time for the portal. On a tie Salesforce wins. The loser stays in history.

Crossed write: Salesforce is edited, then our older value lands on top of it. If a winning Salesforce event has `occurredAt` earlier than our `sent_at` and differs from what we sent, queue the winner again. If it arrives during a send, the worker rechecks versions afterwards and requeues.

## 8. Duplicates and old events
- Duplicate: the unique `eventId` makes it a no-op, answered 200.
- Older event: always added to history; changes the current value only if newer than `effective_at`.
- Full-record payload: treat a field as changed only if it differs from `sf_value` and the event is newer than `sf_seen_at`.

## 9. Loop rule
An event whose `changedBy` is the integration user is our echo: record the event ID, confirm `sf_value`, change no current value, queue nothing. Other Salesforce events never queue a send, except the crossed-write repair, whose own echo stops here.

## 10. Six-hour outage
On disk: field state, history and outbox. Retries back off to a 60s maximum.

Recovery order:
1. Query Salesforce for records changed since the outage began, minus a 5 minute margin.
2. Apply differences from `sf_value` using SystemModstamp.
3. Drain the outbox.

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

## 12. Left out
Deletes, login screens, UI, second region, real Salesforce load test, initial load of the 5 million records.
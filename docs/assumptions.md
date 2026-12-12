# Assumptions and open questions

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
| A10 | Can a Salesforce echo include our operation ID? | Yes; the webhook carries the originating outbox ID | Integration-user events without correlation are held for review, not applied |
| A11 | Can every worker share PostgreSQL state? | Yes; leases, rate-limit reservations, and recovery cursors use the shared database | Separate databases would permit duplicate sends and exceed the shared quota |
| A12 | What authorizes portal record access? | A production-injected tenant/record-scope policy | The included demo token map and allow-all policy are test stubs only |
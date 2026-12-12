# Salesforce webhook contract

## Assumptions

- Salesforce signs each webhook with HMAC-SHA256 using a shared secret.
- The hexadecimal digest, optionally prefixed with `sha256=`, is sent in
  `X-Salesforce-Signature`.
- The request body is limited to 1 MiB.
- `changedFields` contains string or null values and uses the brief's field names.
- `fullRecord`, when true, means `changedFields` is a full snapshot. A field is
  applied only if its value differs from `sf_value` and the event is newer than
  `effective_at` and `sf_seen_at`; unchanged and stale fields add no change.
- Unknown Salesforce records are inserted as placeholders whether or not
  `externalId` is present. The worker later fetches a full Salesforce snapshot
  to complete the record; `externalId`, when present, links it to a
  portal-created record.
- Salesforce echoes should include the originating outbox `operationId`.
  An integration-user event with no matching operation correlation is stored
  as ambiguous and is not applied to current field state.
- Recovery requires an adapter that can fetch a record by Salesforce ID and
  query changes since a timestamp with stable cursor pagination. Recovery
  events are idempotent across retries.

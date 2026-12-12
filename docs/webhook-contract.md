# Salesforce webhook contract

## Assumptions

- Salesforce signs each webhook with HMAC-SHA256 using a shared secret.
- The hexadecimal digest, optionally prefixed with `sha256=`, is sent in
  `X-Salesforce-Signature`.
- The request body is limited to 1 MiB.
- `changedFields` contains string or null values and uses the brief's field names.
- An unknown Salesforce record is inserted as a placeholder only when
  `externalId` is present. The design must later reconcile and fetch missing
  fields, since this endpoint has no Salesforce fetch API in the brief.

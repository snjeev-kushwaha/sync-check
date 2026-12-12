# Ambiguities in sync rules

- `clockSkewMs` is not defined by the brief or design. The pure function reports
  `clock-skew` but uses the normal timestamp winner unless a caller supplies a
  tolerance. Production behavior needs a product decision.
- A tie between two portal edits is not defined. The design allows server-time
  ordering, so the repository should reject or merge ties using optimistic
  field versions before calling the pure rule.
- Integration-user identity is not sufficient echo correlation. Salesforce must
  carry an operation ID or otherwise expose a durable correlation marker.
- The design does not say how to reconcile a near-simultaneous ambiguous
  cross-side edit. The result must remain reviewable or require a new explicit
  winner policy before automatic application.

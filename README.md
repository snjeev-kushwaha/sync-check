# Customer sync data layer

PostgreSQL migrations and repository classes for the customer/contact sync design.

```sh
npm install
npm test
npm start
```

`npm test` runs the migration and repository tests against an in-memory PostgreSQL-compatible database.
`npm run demo` runs four end-to-end checks against an in-memory database and a
local fake Salesforce, printing `PASS` or `FAIL` for each check.

## Layout

- `src/db/migrations/` - schema and index migrations
- `src/db/migrate.ts` - migration runner
- `src/db/repositories.ts` - records, field state/history, processed events, and outbox repositories
- `src/db/transaction.ts` - transaction helper
- `src/demo/fake-salesforce.ts` - fake Salesforce API and webhook delivery (duplicates, reordering, echoes, throttling, and outage controls)
- `src/demo.ts` - four-check end-to-end demo
# Customer sync data layer

PostgreSQL migrations and repository classes for the customer/contact sync design.

```sh
npm install
if (!(Test-Path .env)) { Copy-Item .env.example .env }
# Replace the placeholders in .env with local random values.
npm test
npm start
```

`dotenv` loads `.env` at runtime. `.env` is ignored by git; only the placeholder
template `.env.example` should be shared. The demo requires `WEBHOOK_SECRET`
and `DEMO_PORTAL_TOKEN` to be set there.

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
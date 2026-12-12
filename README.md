# Customer sync data layer

PostgreSQL migrations and repository classes for the customer/contact sync design.

```sh
npm install
Copy-Item .env.example .env
# Replace required placeholders in .env with local values and a random webhook secret.
npm test
npm start
```

Runtime configuration is loaded and validated in `src/config/environment.ts`.
`npm start` fails with a variable-specific message for missing or invalid values;
secret values are never included in those messages. `.env` is ignored by git;
only the commented `.env.example` template should be shared.
This repository still requires an injected production Salesforce client and
portal authorization policy; `npm start` validates settings but does not supply
those external integrations.

`REQUEST_PARSING_ORIGIN` is a required HTTP(S) origin used only as the base for
parsing relative request targets. `SALESFORCE_REQUESTS_PER_SECOND` defaults to
80 and accepts values from 1 to 100. The other optional operational settings
and their defaults are listed in `.env.example`. The demo uses isolated fake credentials from
`src/config/demo.ts`; it does not read or require `.env` and those values are
never used by runtime configuration.

`npm test` runs the migration and repository tests against an in-memory PostgreSQL-compatible database.
`npm run demo` runs four end-to-end checks against an in-memory database and a
local fake Salesforce, printing `PASS` or `FAIL` for each check. It works after
`npm install` without creating a `.env` file.

The production Salesforce client and portal authorization policy remain
injected dependencies; this repository does not include a live Salesforce
adapter or production authentication provider.

## Layout

- `src/infra/db/migrations/` - schema and index migrations
- `src/infra/db/migrate.ts` - migration runner
- `src/infra/db/repositories.ts` - records, field state/history, processed events, and outbox repositories
- `src/infra/db/transaction.ts` - transaction helper
- `src/fake-salesforce/fake-salesforce.ts` - fake Salesforce API and webhook delivery (duplicates, reordering, echoes, throttling, and outage controls)
- `src/config/environment.ts` - dotenv loading, typed runtime configuration, and validation
- `src/config/demo.ts` - demo-only fake credentials and local test settings
- `scripts/demo.ts` - four-check end-to-end demo
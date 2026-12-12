# Customer sync data layer

PostgreSQL migrations and repository classes for the customer/contact sync design.

```sh
npm install
npm test
npm start
```

`npm test` runs the migration and repository tests against an in-memory PostgreSQL-compatible database.

## Layout

- `src/db/migrations/` - schema and index migrations
- `src/db/migrate.ts` - migration runner
- `src/db/repositories.ts` - records, field state/history, processed events, and outbox repositories
- `src/db/transaction.ts` - transaction helper
# Customer Sync Assignment - Conversation History

This is a chronological record of the assignment requests and work captured in
the available conversation context. User requests are quoted where available.
Some earlier assistant turns were handed off as summaries rather than verbatim
messages, so those implementation notes are summaries, not reconstructed
transcripts. No real credentials or secret values are included.

## Assignment requests

### 1. Review the sync design before implementation

> Read docs/design.md, docs/assumptions.md and the brief. Don't write code yet.
> Challenge the design: find cases where data is lost, the two sides end up
> different, or a loop occurs. Check especially the crossed-write repair,
> recovery after the outage, and a timed-out create. For each, give the event
> sequence and a proposed fix.

### 2. Implement persistence

> Create migrations and repositories for the data model in the design,
> including field history, processed event IDs and an outbox. Use parameterized
> queries, needed indexes and transactions. Add tests.

### 3. Update ignored files

> [.gitignore](file:///d%3A/customer-sync/.gitignore) update the ignore file so
> will not push the unused files

### 4. Implement pure synchronization rules

> Implement the conflict, ordering, duplicate and loop rules as pure functions.
> Write the tests first, including equal timestamps, clock skew and a real edit
> that looks like our echo. Flag anywhere the design is ambiguous.

### 5. Implement the Salesforce webhook endpoint

> Implement the webhook endpoint: signature check (state it as an assumption),
> schema validation, body size limit, then apply the change in one transaction.
> Test duplicates, reordering and bad input.

### 6. Implement portal edit and outbound worker behavior

> Implement the portal edit API and worker. Save the edit and outbox entry
> atomically. Enforce a configurable rate limit that counts retries, back off on
> 429, and survive restarts. Handle a create that times out without creating a
> duplicate. Take the actor from a stub auth token, not the request body.

### 7. Build a fake Salesforce and demo

> Build a fake Salesforce that can duplicate, reorder, echo, throttle and go
> down. Make `npm run demo` show the brief's four checks and print pass or fail.

### 8. Strict code review

> Act as a strict reviewer. Find race conditions, lost-update paths, security
> holes, slow queries and places where code differs from the design. List them
> by severity with a failing test for each. Don't fix anything yet.

### 9. Environment example and dotenv

> i want you to create a env.example and put all the secret value over there and
> will update the env with value and install the dotenv for security purpose
> which we don't need to push into github

### 10. Inventory the source layout; wait for approval

> The code does not follow the agreed structure. src/application, src/config,
> src/domain, src/infra/crm and src/infra/db appear empty, while src/db,
> src/sync and src/demo exist.
>
> First, list every source file, what it does, and where it should move:
> - domain: pure conflict, ordering, duplicate and loop rules, with no database
>   or HTTP imports
> - application: inbound, portal edit, outbound and recovery use cases
> - infra/db: migrations and repositories
> - infra/crm: CRM client interface and rate limiter
> - http: routes and middleware
> - worker: the outbox polling loop
> - config: validated environment variables
> - fake-salesforce: the fake CRM
> - scripts: the demo
>
> Split files that mix these jobs. Do not change behaviour. Wait for my
> approval before moving anything.

### 11. Apply the approved refactor step by step

> Apply the plan in small steps. After each step run lint, typecheck and tests.
> Fix imports, delete the old empty folders, and do not weaken or delete any
> test.

### 12. Centralize and validate runtime environment configuration

> Set up environment configuration properly.
>
> 1. Rename env.example to .env.example if needed.
> 2. Find every environment variable and hardcoded secret, port, URL, database
>    path, rate limit and timeout in the code.
> 3. Load and validate them in one place, src/config, with a typed schema. No
>    other file should read process.env.
> 4. The app must fail at startup with a clear message if a required value is
>    missing or invalid. Never print secret values in errors or logs.
> 5. .env.example lists every variable with a comment and a safe placeholder.
>    Ensure .env is in .gitignore.
> 6. Use a maximum of 100 requests/s for the Salesforce rate limit, with a
>    default of 80.
> 7. npm run demo must still work on a fresh checkout with only npm install,
>    without a .env file, using fake values that apply to the demo only. The
>    real app must not fall back to them.
> 8. Add tests for missing and invalid values, update the README, then run lint,
>    typecheck, tests and the demo.

### 13. Make the parsing origin environment-configurable

> why you kept this static this will also we have to manage from env based on
> the env requestParsingOrigin: "http://localhost"

### 14. Record the assignment history

> [agents](file:///d%3A/customer-sync/.github/agents) can u create a md file
> and put all the chat history which we use to complete this assignment

## Work completed

- Reviewed the design for crossed writes, outage recovery, timed-out creates,
  ordering, duplicate events and echo loops before implementation.
- Implemented the database migrations and repositories, pure synchronization
  rules, webhook endpoint, portal edit API, durable outbox worker, rate limiting,
  recovery logic, fake Salesforce, and four-check demo, with tests.
- Conducted a strict review and addressed the reported synchronization,
  authorization, retry, recovery and consistency issues with regression tests.
- Added dotenv support and an ignored local `.env`, while retaining a
  placeholder-only `.env.example`.
- Produced a source-file relocation plan and waited for approval before moving
  files.
- Refactored in small validated steps into `src/domain`, `src/application`,
  `src/infra/db`, `src/infra/crm`, `src/http`, `src/worker`,
  `src/fake-salesforce`, `src/config`, and `scripts`. Removed only confirmed
  empty legacy folders; no tests were removed or weakened.
- Added typed runtime configuration and validation, with secret-safe errors.
  Centralized environment access in `src/config/environment.ts`; added
  documented settings to `.env.example` and confirmed `.env` is ignored.
- Capped the Salesforce request rate at 100/s, defaulting to 80/s. Isolated
  demo credentials and loopback settings in `src/config/demo.ts`, so the demo
  runs without a local `.env` and runtime configuration cannot fall back to
  demo values.
- Made `REQUEST_PARSING_ORIGIN` a required, validated HTTP(S) origin and passed
  it explicitly to the portal server. The demo supplies its own isolated
  parsing origin.
- Updated the README to document configuration and note that a production
  Salesforce adapter and portal authorization provider remain injected
  dependencies.

## Latest verification

- `npm run lint` passed.
- `npm run typecheck` passed.
- `npm test` passed: 43 tests.
- `npm run demo` passed: 4/4 checks, without requiring `.env`.
- Direct startup validation was checked with required environment variables
  absent; it exited non-zero with a clear `DATABASE_URL is required` message.

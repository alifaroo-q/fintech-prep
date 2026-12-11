# Fintech Foundations: Core Financial Systems Monorepo

A progressive exploration of core financial engineering primitives, transaction invariants, 
and deterministic verification systems.

The curriculum follows the [Fintech Engineering Handbook](https://handbook.fintechengineer.io/): represent → record → execute → external world → controls → testing, then the handbook's end-to-end flows as a capstone. The ledger (01) comes first, ahead of money representation, because every later module posts to it. Every module serves the handbook's three principles: **no invented data, no lost data, no trust**.

## Modules

| # | Package | Core Concept | Key Invariant |
|---|---|---|---|
| 01 | `packages/01-immutable-double-entry-core` | Double-Entry & Postings | $\sum \text{Debits} - \sum \text{Credits} = 0$, append-only |
| 02 | `packages/02-money-and-fx` | Money Type, Rounding & FX | Per-currency balance; no residual dropped |
| 03 | `packages/03-funds-reservation` | Hold-and-Release & Overdrafts | Available = Total − Active Reservations |
| 04 | `packages/04-idempotency` | Idempotency Keys | Duplicate delivery → one effect |
| 05 | `packages/05-resumable-flows` | Persisted State Machines & Sagas | Every flow reaches exactly one terminal state |
| 06 | `packages/06-external-world` | APIs, Webhooks & Outbox | A webhook is a hint; every commit is published |
| 07 | `packages/07-reconciliation` | 3-Way Reconciliation & Settlement | Every settled cent matches, or is a break |
| 08 | `packages/08-controls-and-audit` | Maker-Checker & Audit Trail | Approver ≠ requester; every change has who/why |
| 09 | `packages/09-adversarial-testing` | Property-Based & Chaos Testing | Invariants hold after every step |
| 10 | `packages/10-end-to-end-flows` | Capstone: Out, In, Within | All of the above, composed |

[MODULES.md](MODULES.md) has each module's handbook reading, primitives, and exercise prompt. Modules 01–04 are implemented so far. See [module 03's guide](packages/03-funds-reservation/README.md) for the card lifecycle and reservation protocol, and [module 04's guide](packages/04-idempotency/README.md) for safe retries.

Module 01 has a visual explainer: [docs/01-ledger-double-entry.html](docs/01-ledger-double-entry.html). Open it in a browser.

## Tech Stack
- **Runtime:** Node.js / TypeScript
- **Database:** PostgreSQL 18 via `docker-compose.yml` (integration tests run against it)
- **Data Modeling:** Drizzle ORM
- **Testing:** Vitest & fast-check

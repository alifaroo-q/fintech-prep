# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

`README.md` has the module overview and `MODULES.md` has each module's primitives and exercise prompt. Modules 01 and 02 are implemented so far. It is a pnpm workspace, and Postgres 18 runs from the root `docker-compose.yml` on `127.0.0.1:54329`.

```bash
pnpm install
pnpm db:up                                   # docker compose up -d --wait
pnpm test                                    # every package, one at a time (they share one DB)
pnpm --filter ./packages/01-* test           # one package
pnpm --filter ./packages/01-* typecheck
pnpm --filter ./packages/01-* db:generate    # drizzle-kit: SQL from src/schema.ts
```

Vitest `globalSetup` drops and recreates the `public` schema, then runs `drizzle/` migrations. Do not point `DATABASE_URL` at a database you want to keep. Triggers live in hand-written custom migrations (`drizzle-kit generate --custom`), because drizzle-kit cannot express them.

## What this is

A learning monorepo: ten progressive packages under `packages/NN-<name>/`, ordered by the chapters of the Fintech Engineering Handbook. Each `MODULES.md` exercise is phrased as "teach me / walk me through", so explain the concept before (or alongside) writing code for a module.

Stack: Node.js + TypeScript, PostgreSQL via Drizzle ORM (node-postgres driver), Vitest, and fast-check. Integration tests run against the docker-compose Postgres, not Testcontainers.

The [Fintech Engineering Handbook](https://handbook.fintechengineer.io/) is the curriculum's source. Each module in `MODULES.md` lists the handbook sections to read. When teaching a module, ground the explanation in those sections, and paraphrase instead of quoting long passages. Its three principles frame every module: no invented data, no lost data, no trust.

## How the modules connect

- **01 double-entry core** is the foundation: `accounts`, `transactions`, `entries`. Later modules build on its ledger.
- **02 money & FX**: `Money` type over `bigint` with an ISO 4217 registry; explicit rounding with a rounding account; directional rates; per-currency balancing through an FX clearing account.
- **03 funds reservation**: hold, settle, and release against `available = total − reserved`, taken under `SELECT ... FOR UPDATE`. Expiry is optional; overdrafts are booked, not prevented with `CHECK`. Card auth/capture is the worked example.
- **04 idempotency**: keys scoped to `(caller_id, operation, idempotency_key)`, claimed in the same Postgres transaction as the effect; a replay policy for errors; no dedupe time window.
- **05 resumable flows**: a withdrawal as a persisted state machine, a `FOR UPDATE SKIP LOCKED` driver that resumes it, and saga compensation.
- **06 external world**: a mock PSP; HMAC verified over raw bytes; webhooks treated as hints and confirmed against the API; request/response log; transactional outbox with at-least-once delivery and consumer dedupe.
- **07 reconciliation**: adds settlement time (T+X) and clearing accounts; matches ledger ↔ PSP ↔ bank (exact ID first, then amount + time window, one-to-many batches); breaks go to `reconciliation_breaks` and are fixed with corrections.
- **08 controls & audit**: maker-checker with approver ≠ requester enforced in the DB; an audit log with who/why; role grants with a trail; crypto-shredding for PII.
- **09 adversarial testing** attacks 01–05 with fast-check: generated operation sequences, races, retries, and crash injection. It checks `assets + expenses = liabilities + equity + revenue` after every step.
- **10 end-to-end flows**: the handbook's Appendix B flows (bank withdrawal, card deposit, EUR→USD conversion with cashback), composed from 01–08. Fiat only.

## Invariants every package must keep

- Money is integer minor units (ISO 4217 exponent per currency, not always 2). Never use JS `number` floats for amounts, and never send money as a JSON number.
- Rounding is explicit and happens once, at a boundary. The strategy is a per-flow business decision (half to even by default). Residuals go to a rounding account and are never dropped.
- Ledger entries are append-only: no `UPDATE`/`DELETE`; corrections are balancing reversals linked to the original.
- A transaction has ≥ 2 postings, and debits − credits = 0, enforced inside the same DB transaction (Postgres constraint trigger), not only in application code.
- Time axes are separate columns: value time (`value_at`, when it happened) and booking time (`booked_at`, when it was recorded). In module 01 both sit on the `transactions` header, and every entry inherits them. Settlement time arrives in module 07.
- "Balance ≥ 0" is a runtime check, never a `CHECK` constraint: the outside world can force an overdraft.
- Prove concurrency invariants with tests against real Postgres (docker compose), not mocks.
- Drizzle wraps driver errors: the Postgres SQLSTATE is on `err.cause.code`, not `err.code`.

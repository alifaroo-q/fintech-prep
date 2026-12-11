# 04 — Idempotent reserve and settle

The handbook's **Idempotency** section starts from an unavoidable ambiguity: an HTTP timeout does not tell the caller whether the server never received a request, rolled it back, or committed and lost the response. Retrying without a stable identity can create a second hold or, for a general payout operation, a second payout. Exactly-once delivery is not available; we aim for **one database effect per logical request**, not one network delivery. Two genuinely separate payouts, even for identical amounts, need different keys.

## Contract

`createApi(db, authenticate)` in `src/http.ts` exposes `POST /reserve` and `POST /settle`. Authentication is injected: the returned caller ID must be derived from verified credentials, not client-supplied identity. Supply `Idempotency-Key` and JSON:

```json
{"accountId":"<uuid>","amount":"300","expiresAt":"2030-01-01T00:00:00Z"}
```

```json
{"reservationId":"<uuid>","amount":"200","clearingAccountId":"<uuid>","valueAt":"2029-01-01T00:00:00Z"}
```

Amounts are positive integer minor-unit **strings**, never JSON numbers; timestamps are UTC. Reserve returns `201` with `reservationId`, `amount`, and the original `active` status; settle returns `201` with `transactionId`. `expiresAt` is optional. The key is scoped to `(caller_id, operation, idempotency_key)`, with no expiry. Store keys durably on the client before the first attempt. Different callers and operations may reuse the same key. Invalid routing, authentication, missing keys, and oversized bodies are rejected before the barrier; request-body validation and known module 03 domain errors are cached as `422`. A `503` denotes an unexpected/temporary failure, not a stored result: retry with the same key. Responses are JSON status and body; a production API should also define which headers to persist.

## The race and the transaction

1. At READ COMMITTED, insert a claim with a unique primary key using `ON CONFLICT DO NOTHING`. Two duplicates can arrive simultaneously; the second insert waits on the first transaction's unique-index conflict.
2. The winner runs module 03 under a nested transaction (a Postgres savepoint); module 03 takes its customer row lock, makes the hold or posts the balanced capture, and updates the hold. The winner stores the HTTP response in the claim and commits everything together. Reserve changes operational hold state; settle also writes ledger entries.
3. If the winner commits, the loser sees the conflict, then a fresh READ COMMITTED statement reads and returns the stored response. If the winner rolls back, the other insert can claim and process instead. A deferred constraint trigger prevents committing a claim with no response.

A permanent, known validation/domain error rolls back the module 03 savepoint and commits a `422` response, so even a later corrected payload with that key receives the same error. Use a **new key** for a new attempt. An unexpected database failure aborts the entire transaction, including the claim; it is not cached. A timeout is different: if the transaction committed before the response was lost, the same-key retry retrieves the committed result; if it rolled back, the retry can do the work. Never infer rollback from a client timeout.

If a hold is later released, an old reserve retry still returns the original reserve response and **does not create a new hold**. That response is a historical result, not current hold state. Likewise, a retry of a successful settle returns the original transaction, even though the hold is already settled. A new settle key against an already settled hold is a separate request and receives an error. Module 03 deliberately permits a *first* late capture after release/expiry: an external capture is a fact that may need booking, even if it causes an overdraft.

## Payload hashes: a deliberate omission

This implementation treats the key as authoritative and **does not compare payloads**. A retry with a different body receives the first result, including its errors. A defensive alternative is to persist a versioned canonical request hash with the claim and return `409` on a mismatch. Hashing must define canonical JSON, omitted/default fields, timestamps, semantic equivalence, and upgrades; raw bytes can produce false mismatches. It can catch accidental key reuse, but cannot decide whether two similar payments are the same intent, and can reject a legitimate corrected retry. The handbook regards the extra confidence as modest relative to the complexity and lost flexibility—not as a substitute for stable explicit keys. If stronger misuse detection is worth the tradeoff, opt in deliberately and test concurrent mismatches.

## Boundaries and tests

`test/idempotency.test.ts` sends actual HTTP requests against Postgres. Its `twice` helper snapshots holds, transactions, entries, and results after the first call and checks that replay changes none of them. Tests force a unique-claim race, cover validation, release-before-retry, lost responses, a rolled-back claim, an injected database failure, key scope, and the restricted app role. Start the local database (`pnpm db:up`), then run `pnpm --filter @fintech/04-idempotency test` and `pnpm --filter @fintech/04-idempotency typecheck`. The test setup **destroys the public and drizzle schemas** of its configured database.

This barrier covers only effects in this Postgres transaction; it cannot atomically send an external bank payout. An external call needs its own stable provider idempotency key and durable workflow/outbox plus reconciliation. Direct module 03 calls bypass this endpoint barrier, and direct ledger writes can bypass module 03's locking protocol. Production also needs authorization for account ownership, operational limits, secure authentication, and a retention/storage plan that preserves deduplication indefinitely.

# 05 — Resumable withdrawals

Read the handbook's **Full resumability**, **Idempotency** (especially out-of-order retries), and **Appendix B, Flow 1**. This exercise adapts the latter to a fixed-amount fiat bank payout to a mock destination. It uses module 03's reservation and module 01's ledger: amounts are integer minor units in one implicit fiat currency; currency/account ownership validation is outside this example.

## Why assume failure every two steps?

A function that reserves, checks, pays, and settles in one call loses its place when the process dies. Worse, a timeout after a bank accepted a payment looks just like a timeout before it did: blindly sending again can invent a second payment; assuming success can invent a ledger entry. A DB rollback cannot undo a bank transfer.

Instead, **commit a small fact before doing the next thing**. A separate poller can reconstruct work from PostgreSQL. Each local effect and its state transition commit together; after an uncertain external effect, consult the bank and retry using the same bank-enforced key. This protects *no lost data* (we know what remains to do) and *no invented data* (we don't pay or post twice). A saga's release is compensation for a reservation, not a rollback of an already-paid transfer.

## State transitions

```
requested --reserve--> reserved --approve--> approved --bank--> payout_submitted --settled--> settled
    |                      |                     |                       |
    | insufficient         | manual              |                       | final bank rejection
    v                      v                     |                       v
 released              manual_review --approve---+                    released
                           | reject
                           v
                        released
           reserved --compliance reject--> released
```

* A reservation is checked and created under the module 03 customer lock, in the same transaction as the transition. Insufficient funds ends the flow without a hold. Settling posts balanced ledger legs (customer debit, bank payable credit) and resolves the hold atomically with the terminal transition. Release creates no ledger posting.
* Manual review is deliberately not runnable by the poller. The hold has **no expiry** and stays in place until `decideReview`; an operator must eventually decide. Rejection releases it atomically. A real review requires authenticated decisions and an audit trail, not this mock.
* `driveOne` selects one runnable row with `FOR UPDATE SKIP LOCKED`, performs one transition, and commits. `runDriver` polls independently, sleeps when idle/on errors, and accepts an abort signal. Multiple workers can skip locked rows. A killed worker's transaction and lock are released by PostgreSQL.
* The mock bank uses a separate connection and commits independently. Its unique withdrawal ID is an idempotency key; on resume we look up the payout before submitting. Even if lookup misses, an atomic unique insert prevents duplicate effects. The mock's result is **final** (`settled` or `rejected`); only final rejection permits release. On settlement we use the bank's recorded time as value time, not the time of recovery. A missing payout after submission is an error requiring reconciliation, not permission to invent one.
* `requestWithdrawal` uses a caller-supplied stable UUID and rejects changed parameters. A real API should scope and authenticate request keys as in module 04; this example does not provide an HTTP endpoint.

The terminal transition has a partial unique index. Reservations, ledger entries and transitions are in one database transaction; the bank effect is not. Those are different guarantees. `mock_bank_payouts` is a stand-in for an independently durable, authoritative bank, **not** a transactional outbox or an actual bank integration.

## Run and explore

From the repository root:

```sh
pnpm db:up
pnpm --filter ./packages/05-* typecheck
pnpm --filter ./packages/05-* test
```

Tests destroy and recreate the configured database schema. The crash suite launches actual Node workers and sends `SIGKILL` after every committed transition, and after a bank commit but before the local transaction commits; it also kills before the reservation transaction commits. It restarts, checks terminal transitions, bank records, reservation status, and balances. It covers compliance and bank rejection, manual approval/rejection, duplicate requests, independent polling, and competing workers with a deliberately locked row. These tests prove the modeled scenarios under the mock's assumptions, not liveness under every real-world failure.

## Hand-rolled vs Temporal

Here we explicitly own the state table, locking, polling, retries, history, operations and recovery. That is transparent and small but easy to get wrong. A durable-execution engine such as Temporal persists workflow history, schedules and retries activities, supports long sleeps/signals for review, and resumes workflow code after worker crashes. It reduces orchestration machinery but adds infrastructure, operational expertise, replay/determinism constraints and workflow-versioning concerns. Neither option makes a bank call atomic with the ledger: Temporal activities can run more than once, so stable bank keys, lookup/reconciliation, idempotent ledger effects, and compensations are still required.

## Deliberate limits

Liveness assumes healthy PostgreSQL and workers, eventual review, and a bank that eventually supplies a final answer. In this mock an acceptance is immediately final; real banks can be pending, ambiguous, return funds later, or lack a usable idempotency key. Never release merely on timeout: keep the hold and reconcile or escalate. Unknown outcomes and mismatches must be investigated, not retried as new payments. The model excludes fees, multi-currency, daily limits, reversal/return flows, and reconciliation (later modules).

The demo holds a DB row lock across the bank call, acceptable for this immediate mock only; a production design needs network timeouts, leases/fencing or an outbox-style protocol, and careful reconciliation. The simple poller logs errors via `onError` and retries after an idle delay; persistent errors on the oldest flow can starve other work. Production needs per-flow retry scheduling/backoff, alerts, dead-letter/manual handling, monitoring, and fair scheduling. Tables are not hardened against arbitrary SQL mutation: restrict grants, validate state transitions at the boundary, audit review decisions, and enforce appropriate account/currency ownership in production. Module 03's locking protocol must be followed by **all** customer balance writers.

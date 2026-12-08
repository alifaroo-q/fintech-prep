### Root Repository Architecture

```text
fintech-foundations/
├── README.md
├── packages/
│   ├── 01-immutable-double-entry-core/
│   ├── 02-money-and-fx/
│   ├── 03-funds-reservation/
│   ├── 04-idempotency/
│   ├── 05-resumable-flows/
│   ├── 06-external-world/
│   ├── 07-reconciliation/
│   ├── 08-controls-and-audit/
│   ├── 09-adversarial-testing/
│   └── 10-end-to-end-flows/
```

The order follows the handbook's chapters (represent → record → execute → external world → controls → testing), then the Appendix B flows as a capstone. One exception: the ledger (01) comes before money representation (02), because every later module posts to it.

Every module keeps the three handbook principles: **no invented data**, **no lost data**, **no trust**. Each exercise names the principle it is mainly about.

"Handbook reading" points at sections of the [Fintech Engineering Handbook](https://handbook.fintechengineer.io/). Read them before you start the exercise.

---

### Project 1: Immutable Double-Entry Core

* **Sub-project Folder:** `packages/01-immutable-double-entry-core`
* **Handbook reading:** Double-entry bookkeeping; Value time vs booking time vs settlement time; Immutability; Reversals and corrections; Invariants.
* **Core Fintech Primitives:**
  * Chart of accounts: asset, liability, equity, revenue, expense. Every account type has a normal side.
  * A transaction has ≥ 2 postings, and debits − credits = 0, checked inside the same database transaction.
  * No stored balance column. The balance is derived from entries; a cache is allowed later, but it is never the source of truth.
  * Append-only ledger: no `UPDATE` or `DELETE`. Corrections are linked reversals.
  * Time axes: value time (when it happened) and booking time (when the system recorded it). Settlement time comes in module 07.
  * Invariants enforced by construction (constraint trigger), not only by application code.

* **AI Agent Prompt / Exercise:**
> *"Act as a Principal Fintech Database Architect. First, explain the difference between a mutable balance column and a balance derived from append-only postings. Then, design a PostgreSQL schema using Drizzle ORM containing `accounts`, `transactions`, and `entries`. Enforce the sum-to-zero invariant using a PostgreSQL constraint trigger. Finally, generate a test suite that attempts concurrent unbalanced writes to prove they roll back."*

* **Follow-up exercise (immutability in depth):**
> *"The ledger blocks `UPDATE`/`DELETE` with triggers, which a superuser or table owner can drop. Teach me the three layers of immutability: by construction, runtime checks, and post-factum checks. Walk me through (1) a separate application role that has no `UPDATE`, `DELETE`, or `TRUNCATE` grant on ledger tables, with a test that connects as that role, and (2) a hash chain over transactions (each row stores a hash of its content plus the previous row's hash), with a verifier that finds a row edited after the fact. Explain why the chain is tamper-evident but not tamper-proof."*

---

### Project 2: Money, Currencies & FX

* **Sub-project Folder:** `packages/02-money-and-fx`
* **Handbook reading:** Precision handling; Rounding strategies; Currency handling; FX Rates. Appendix A, Money & FX.
* **Core Fintech Primitives:**
  * Four ways to represent money (float, arbitrary precision, integer minor units, rationals). Integer minor units for storage; arbitrary precision for intermediate math.
  * The ISO 4217 exponent is per currency and not always 2 (JPY has 0, KWD has 3).
  * A `Money` type that packs amount and currency together and refuses cross-currency arithmetic.
  * A controlled currency set, validated at the boundary. Arbitrary codes are rejected.
  * Money on the wire is a string or integer minor units, never a JSON number.
  * Rounding is explicit, happens once at a boundary, and the strategy is a per-flow business decision (half-even by default). Split residuals go to a rounding account and are never dropped.
  * Rates are directional (EUR→USD is not 1 / USD→EUR). The transactional rate falls out of the two amounts. A reference rate is stored together with its source and time.
  * Cross-currency postings balance per currency through an FX clearing account. The spread is booked as revenue.

* **AI Agent Prompt / Exercise:**
> *"Explain why JavaScript `number` breaks financial arithmetic, and why a JSON number breaks it again at the API edge. Build a `Money` type over `bigint` minor units with a currency registry (ISO 4217 exponents, including JPY and KWD) that rejects cross-currency addition. Show me why rounding is a business decision. Then model a user who pays 10,000 PKR for an item priced at 35.50 USD: use a directional quote, compute at full precision, round once, book the spread to revenue and any residual to a rounding account, and balance both currencies through an FX clearing account. Extend the ledger's balance trigger so that every transaction balances per currency. Add round-trip tests (parse → format → parse) and a split test proving the parts always sum to the whole."* (Principle: no invented data.)

---

### Project 3: Funds Reservation & Overdrafts

* **Sub-project Folder:** `packages/03-funds-reservation`
* **Handbook reading:** Funds reservation; Handling overdrafts; Invariants. Appendix A, Payments, rails & cards.
* **Core Fintech Primitives:**
  * Hold-and-release: reserve before any external interaction, then settle or release.
  * `available = total − active reservations`. Checks and new reservations go against the available balance.
  * The check and the reservation are one linearizable step (`SELECT … FOR UPDATE` on the account row, or an equivalent). Eventual consistency is not acceptable here.
  * The final amount can differ: reserve the estimate, settle the actual amount, release the remainder.
  * Every reservation must resolve. Expiry is an optional safety net, not the mechanism. An orphaned hold locks money but never creates or loses it.
  * "Balance ≥ 0" is a runtime invariant, not a `CHECK` constraint. An overdraft the outside world forces on you (a settlement above the hold, a late reversal) is booked and then recovered explicitly, for example by writing it off to an expense account.
  * Worked example: card authorization (hold) → capture (settle) → void or expiry (release). Hot-account contention on one pooled balance.

* **AI Agent Prompt / Exercise:**
> *"Teach me funds reservation using the card lifecycle as the example: authorization, capture, void, and expiry, with the ISO 8583 message flow as background. Build reserve / settle / release on top of module 01. The available balance check and the hold must be one atomic step under `SELECT ... FOR UPDATE`. Prove with real-Postgres concurrency tests that 50 parallel reservations never oversubscribe one account. Then show a capture that comes in above the authorized amount: explain why `CHECK (balance >= 0)` would be wrong here, book the overdraft, and write it off through an expense account."* (Principle: no invented data.)

---

### Project 4: Idempotency

* **Sub-project Folder:** `packages/04-idempotency`
* **Handbook reading:** Idempotency.
* **Core Fintech Primitives:**
  * Exactly-once delivery is impossible, so callers retry. Processing must collapse duplicate deliveries into one effect.
  * Explicit idempotency keys, scoped to the caller and the operation, beat dedupe based on the payload.
  * The idempotency barrier must be atomic: two identical requests in the same millisecond produce one effect. Use a unique constraint in the same Postgres transaction as the effect, not a separate Redis lock.
  * Error replay policy: permanent errors (validation) are stored and replayed; transient errors (network) can be processed again.
  * Payload-hash checking (409 on a mismatched body) is optional. It costs complexity and gives little extra confidence, so decide it on purpose.
  * No dedupe time window: a 24h TTL trades correctness for storage.
  * Retries that arrive out of order stay idempotent, for example a hold retried after it was released.

* **AI Agent Prompt / Exercise:**
> *"Teach me why HTTP retries create duplicate payouts unless the database guards against them. Walk me through idempotent `reserve` and `settle` endpoints over module 03: the key is scoped to `(caller_id, operation, idempotency_key)`, and it is claimed and the response stored in the same Postgres transaction as the ledger write. Show what happens when two duplicates race, when the first attempt failed with a validation error compared with a timeout, and when a retry arrives after the hold was already released. Discuss whether to store a request hash and return 409 on mismatch, and why the handbook calls that a weak tradeoff. Add a test helper that sends every request twice and asserts that the second call has no effect."* (Principle: no invented data.)

---

### Project 5: Resumable Flows & Sagas

* **Sub-project Folder:** `packages/05-resumable-flows`
* **Handbook reading:** Full resumability; Idempotency (out-of-order retries); Appendix B, Flow 1.
* **Core Fintech Primitives:**
  * A multi-step money flow is an explicit state machine stored in a table. Each step's completion commits before the next step starts.
  * An independent driver (a poller using `FOR UPDATE SKIP LOCKED`) resumes stalled flows. A crashed orchestrator never leaves a flow stuck forever.
  * Every step is safe to run again. On resume, check the outside world before you act again.
  * External effects cannot be rolled back: roll forward, or run compensating steps (saga).
  * Flows may sleep for days (manual review). The reservation stays in place while the flow waits.

* **AI Agent Prompt / Exercise:**
> *"Teach me why 'assume failure every two steps' changes how a withdrawal is written. Model a fiat bank withdrawal as a persisted state machine: requested → funds reserved → compliance check (a mock that may say 'manual review') → payout submitted to a mock bank → settled, or released on rejection. Write a driver that resumes stalled flows with `FOR UPDATE SKIP LOCKED`. Then kill the process between every pair of steps in a test and prove each flow still reaches exactly one terminal state, with no double payout and no stuck reservation. Compare a hand-rolled state machine with a durable-execution engine such as Temporal."* (Principles: no lost data, no invented data.)

---

### Project 6: The External World: APIs, Webhooks & Outbox

* **Sub-project Folder:** `packages/06-external-world`
* **Handbook reading:** Consuming APIs; Handling webhooks; Notifying reliably (Outbox and CDC).
* **Core Fintech Primitives:**
  * Consuming APIs: validate only the fields you use, fail loudly on surprises, use timeouts and retries, watch rate limits, and store every request and response in a queryable form.
  * Webhooks: verify the HMAC over the *raw bytes*, store the raw payload, acknowledge fast with a 2xx, and process asynchronously.
  * A webhook is a hint, not a fact. Do not assume ordering, validity, delivery, or single delivery. Query the provider API for the authoritative state, and expect it to lag behind the webhook.
  * Outbox: the event row is written in the same transaction as the state change. A relay publishes it with `FOR UPDATE SKIP LOCKED` and retries until it succeeds.
  * Delivery is at-least-once, so consumers dedupe on a stable event id. CDC (Debezium) and listen-to-yourself are alternatives.

* **AI Agent Prompt / Exercise:**
> *"Teach me why a webhook should be treated as a hint and not a source of truth. Build a mock PSP (HTTP server) that sends signed 'payment captured' webhooks out of order, twice, with stale payloads, or not at all. Build the receiver: verify the HMAC over raw bytes, store the raw event, return 2xx, then have a worker query the mock PSP API for the real state and post to the ledger idempotently. Log every outbound API request and response to a table. Finally, add a transactional outbox so that each ledger posting emits a domain event, with a relay that crashes after publishing and before marking the row sent, and a consumer that dedupes."* (Principle: no trust.)

---

### Project 7: Reconciliation & Settlement

* **Sub-project Folder:** `packages/07-reconciliation`
* **Handbook reading:** Reconciliation; Value time vs booking time vs settlement time; Appendix B, Flow 2. Appendix A, Transactions, timing & settlement.
* **Core Fintech Primitives:**
  * Settlement time (T+X) as the third time axis, next to value and booking time.
  * Clearing / suspense accounts: money that is captured but not settled sits in a PSP receivable, not in cash.
  * Matching: an exact external ID first (store provider IDs when you post), then heuristics (amount in minor units plus a time window).
  * One-to-many: one settlement batch covers many transactions, net of fees and reserves.
  * Missing vs different: a missing record is the easy case, a mismatched amount is the hard one. T+X tolerance keeps the job from alerting on items that are simply not settled yet.
  * Breaks are fixed through first-class corrections (reversal entries, webhook reprocessing), never by overwriting data to make the match pass.

* **AI Agent Prompt / Exercise:**
> *"Simulate a real settlement. Generate (1) ledger deposits posted through a PSP clearing account with fees, (2) a PSP daily settlement CSV with batched payouts, fees, and a chargeback, and (3) a bank statement (CAMT.053-style or CSV). Teach me three-way matching: internal ID ↔ PSP charge ID ↔ bank deposit, exact ID first and then amount plus time window, with one-to-many batch matching. Add a T+X tolerance, write unresolved items to `reconciliation_breaks`, and resolve each kind of break with a correction posting in the ledger."* (Principles: no trust, no lost data.)

---

### Project 8: Controls & Audit Trail

* **Sub-project Folder:** `packages/08-controls-and-audit`
* **Handbook reading:** Audits and audit trails; Event sourcing; Immutability vs GDPR; Segregation of duties and four-eyes; Access control; The change trail (SDLC).
* **Core Fintech Primitives:**
  * The audit trail records what, when, who or what triggered it, and why, for money movements and also for configuration changes (fee schedules, limits) and permission changes.
  * Decisions as data: store which rules fired on which inputs, not only "blocked".
  * Maker-checker (four-eyes): a sensitive action (a manual ledger correction, a large withdrawal, a fee change) takes effect only after a different person approves it. The rule "approver ≠ requester" is enforced in the database.
  * Break-glass: an explicit override path with heavy auditing, so people don't build backdoors.
  * Access control: least privilege, RBAC, grants and revokes with their own trail, periodic review.
  * GDPR: the ledger refers to users only by opaque IDs, PII lives in a separate mutable store, and crypto-shredding handles PII embedded in immutable records.

* **AI Agent Prompt / Exercise:**
> *"Teach me why controls matter to an auditor as much as balanced books. Build a maker-checker workflow for manual ledger corrections: a request row, an approval row from a different actor (enforced by a constraint or trigger, not only by app code), and a posting that happens only on approval. Every request, approval, rejection, and break-glass override goes to an append-only audit log with actor and reason. Add a role-grant table with its own trail. Then demonstrate crypto-shredding: encrypt a user's PII in an event payload with a per-user key, delete the key, and show that the ledger still balances."* (Principle: no trust.)

---

### Project 9: Adversarial Testing & Chaos Harness

* **Sub-project Folder:** `packages/09-adversarial-testing`
* **Handbook reading:** Testing; Invariants.
* **Core Fintech Primitives:**
  * Property-based testing with `fast-check`: the invariant is the test oracle.
  * Invariant checks after *every* step of a generated sequence, not only at the end.
  * Generative idempotency testing: automatically repeat every operation and assert that the repeat had no effect.
  * Crash and resume injection at every step of the module 05 flow.
  * Race injection: many parallel transfers across the same accounts.
  * Round-trip, golden, and backward-compatibility tests for money types and stored events.

* **AI Agent Prompt / Exercise:**
> *"Act as an adversarial financial auditor trying to break modules 01–05. Write a `fast-check` model-based suite that generates random sequences of transfers, reservations, settlements, reversals, retries, and injected DB connection drops, run concurrently against real Postgres. After every step, assert that `assets + expenses = liabilities + equity + revenue`, that every transaction balances per currency, that no reservation is double-spent, and that a repeated request changed nothing. Add crash injection at every state transition of the withdrawal flow, and a golden test pinning one fee breakdown."* (Principles: no trust, no invented data, no lost data.)

---

### Project 10: End-to-End Flows (Capstone)

* **Sub-project Folder:** `packages/10-end-to-end-flows`
* **Handbook reading:** Appendix B (all three flows); Principles.
* **Core Fintech Primitives:**
  * Money **out**: a bank withdrawal (a fiat version of Flow 1). Idempotent request → reservation → compliance gate with a daily limit → payout → settle the actual fee → nightly reconciliation.
  * Money **in**: a card deposit (Flow 2). Authorization hold → signed webhook treated as a hint → credit through a PSP clearing account → batch settlement reconciliation → chargeback as a linked reversal, possibly an overdraft.
  * Money **within**: a conversion with cashback (Flow 3), EUR → USD. Directional quote → full-precision math, rounded once → spread as revenue → cashback funded from a promo expense account → outbox notification.

* **AI Agent Prompt / Exercise:**
> *"Walk me through the handbook's three end-to-end flows one at a time, mapping each step to the module that built it. Compose modules 01–08 into all three flows, fiat-only. For each flow, show the full set of ledger postings, the points where it can crash and how it resumes, and the 'where it gets interesting' case: a fee above the estimate, a chargeback after the funds were spent, and cashback and spread pulling in opposite directions on one posting. Run module 09's harness against all three flows."* (All three principles.)

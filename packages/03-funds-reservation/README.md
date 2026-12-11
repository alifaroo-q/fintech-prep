# 03 — Funds reservation and cards

Read the handbook's **Funds reservation**, **Handling overdrafts**, **Invariants**, and Appendix A **Payments, rails & cards** first. Its principle of *no invented data* means not letting the same funds back two authorizations, and not hiding a real overdraft.

## The lifecycle, with ISO 8583 as background

In a typical card flow a merchant's acquirer sends an authorization request through the network to the issuer; an ISO 8583 profile may use an `0100` request and `0110` response. The issuer approves only after placing a hold, or declines if available funds are insufficient. A later capture/clearing message represents the actual charge: it may arrive through a network-specific financial message or a separate clearing feed. Reversal messages (often `0400`/`0420` families, with corresponding responses) can cancel or adjust an authorization. MTIs, field meanings, capture, reversals and timing depend on the network and its ISO version/profile; these examples are not a universal protocol specification. Expiry is an internal safety net, not necessarily an ISO message. This package does not parse ISO messages, authenticate them, or implement a network.

- **Authorize:** reserve the estimate; ledger total stays the same. `available = total − active holds`.
- **Capture:** settle once at the actual amount. The whole hold is resolved, so any difference below the estimate becomes available again. This simple model treats the first capture as final, not an incremental/partial capture sequence.
- **Void:** release the active hold, without ledger postings.
- **Expiry:** explicitly release a due hold. A timestamp alone does not release it: an external worker must find due reservations and call `release(..., 'expiry')`. Monitor orphaned holds; expiry is not a substitute for completing the flow.

Expiry or void does not prove no charge can arrive later. This exercise books a subsequent capture even after either state; production needs network-specific rules, authenticated external facts and reconciliation. The reservation row tracks its latest state, not an immutable history of void/expiry; a durable event/audit trail is needed for production.

## Accounting example (integer minor units, single currency)

Start with 1,000 customer funds: debit cash 1,000, credit customer liability 1,000. Authorize 800: total 1,000, reserved 800, available 200. Suppose the network actually captures 1,200. Debit customer liability 1,200; credit card payable 1,200. Customer total is now **−200** and the hold is resolved. The real obligation was 1,200, not the authorized estimate.

If the business decides to write off the 200, debit loss expense 200 and credit customer liability 200. Customer total becomes zero, card payable remains 1,200, and the expense records the loss. Write-off is an explicit business decision, not an automatic reaction to all overdrafts; repayment or netting future deposits are alternatives. Both postings balance and remain in the append-only module 01 ledger.

A `CHECK (balance >= 0)` would reject the real external capture, or tempt a system to clamp it, thereby concealing an obligation or inventing money. Instead, check available funds at authorization and allow negative balances for externally forced events; monitor, investigate and reconcile them afterward.

## Correctness boundary

`reserve` takes `SELECT ... FOR UPDATE` on the customer account in a **READ COMMITTED** transaction, then reads the ledger total and active holds and inserts the hold before committing. A narrowly scoped `SECURITY DEFINER` function takes the lock so module 01's restricted `ledger_app` role need not have account UPDATE privileges. Competing operations serialize on that row; each post-lock statement sees prior commits. `settle`, `release`, and `writeOff` take the same lock, with capture posting and resolution in one transaction. The tests force 50 simultaneous requests to wait behind a real PostgreSQL row lock: 10 × 100 succeed against 1,000 and 40 fail. The lock is a hot-account bottleneck by design.

This is an **application protocol**, not an unconditional database invariant: *every* writer that changes a customer's ledger balance or reservation must acquire the same account lock first. Module 01's general `postTransaction` and direct SQL can bypass it. Restrict database access and route deposits, corrections and other writers through the same protocol in a real deployment. The sample uses module 01's single-currency ledger, liability-normal customer accounts, one final capture per hold, and a single card payable account; it does not integrate module 02's currency model.

Rejecting a second capture on the same hold prevents a second posting here but is not a full idempotency policy: reserve retries can create another hold, and capture retries cannot replay the original response or distinguish a conflicting request. Module 04 addresses explicit request keys. Account lock order, authenticated provider identifiers, raw message retention, immutable audit events, multi-capture, expiry scheduling, recovery and reconciliation are also production work, not implemented here.

Run `pnpm db:up`, then `pnpm --filter @fintech/03-funds-reservation test` and `pnpm --filter @fintech/03-funds-reservation typecheck`. **Tests drop and recreate the public and drizzle schemas** of `DATABASE_URL`; never use a database you want to keep. The test setup applies module 01's migrations then `drizzle/0000_reservations.sql`.

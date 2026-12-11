import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { Db } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { reserve, release, settle, ReservationError } from '../../03-funds-reservation/src/reservation.ts';

export type State = 'requested' | 'reserved' | 'manual_review' | 'approved' | 'payout_submitted' | 'settled' | 'released';
type Row = { id: string; account_id: string; clearing_account_id: string; amount: string; destination: string; state: State; reservation_id: string | null; compliance_mock: 'approve' | 'reject' | 'manual'; bank_mock: 'settled' | 'rejected' };

// Caller owns a stable ID across request retries. Never silently accept a different request.
export async function requestWithdrawal(db: Db, input: { id: string; accountId: string; clearingAccountId: string; amount: bigint; destination: string; compliance: Row['compliance_mock']; bank: Row['bank_mock'] }) {
  if (input.amount <= 0n) throw new Error('amount must be positive');
  if (!input.destination.trim()) throw new Error('destination is required');
  return db.transaction(async tx => {
    const accountCheck = await tx.execute<{ id: string; type: string }>(sql`select id, type from accounts where id in (${input.accountId}::uuid, ${input.clearingAccountId}::uuid)`);
    if (input.accountId === input.clearingAccountId || accountCheck.rows.length !== 2 || accountCheck.rows.some(a => a.type !== 'liability')) throw new Error('customer and clearing must be distinct liability accounts');
    await tx.execute(sql`insert into withdrawals (id, account_id, clearing_account_id, amount, destination, compliance_mock, bank_mock)
      values (${input.id}::uuid, ${input.accountId}::uuid, ${input.clearingAccountId}::uuid, ${input.amount.toString()}::bigint, ${input.destination}, ${input.compliance}, ${input.bank}) on conflict do nothing`);
    const [r] = (await tx.execute<Row>(sql`select * from withdrawals where id = ${input.id}::uuid`)).rows;
    if (r.account_id !== input.accountId || r.clearing_account_id !== input.clearingAccountId || BigInt(r.amount) !== input.amount || r.destination !== input.destination || r.compliance_mock !== input.compliance || r.bank_mock !== input.bank) throw new Error('withdrawal ID reused with different request');
    return r;
  });
}

async function transition(tx: Db, row: Row, state: State, reservationId = row.reservation_id) {
  await tx.execute(sql`update withdrawals set state = ${state}, reservation_id = ${reservationId}::uuid, updated_at = now() where id = ${row.id}::uuid`);
  await tx.execute(sql`insert into withdrawal_transitions (withdrawal_id, from_state, to_state) values (${row.id}::uuid, ${row.state}, ${state})`);
}

// The mock's authoritative record is committed outside the local DB transaction.
// The unique withdrawal ID is the bank's idempotency key, including on races.
async function bankResult(bank: Pool, r: Row): Promise<{ outcome: 'settled' | 'rejected'; valueAt: Date }> {
  let result = await bank.query('select * from mock_bank_payouts where withdrawal_id = $1', [r.id]);
  if (!result.rowCount && r.state === 'payout_submitted') throw new Error('bank payout missing; reconcile before proceeding');
  if (!result.rowCount) {
    await bank.query('insert into mock_bank_payouts (withdrawal_id, account_id, amount, destination, outcome) values ($1,$2,$3,$4,$5) on conflict do nothing', [r.id, r.account_id, r.amount, r.destination, r.bank_mock]);
    result = await bank.query('select * from mock_bank_payouts where withdrawal_id = $1', [r.id]);
  }
  const p = result.rows[0];
  if (p.account_id !== r.account_id || BigInt(p.amount) !== BigInt(r.amount) || p.destination !== r.destination) throw new Error('bank payout mismatch');
  return { outcome: p.outcome, valueAt: p.created_at };
}

/** Execute at most one transition. Independent workers can safely call concurrently. */
export async function driveOne(db: Db, bank: Pool, hooks: { afterBank?: () => Promise<void>; beforeCommit?: () => Promise<void> } = {}): Promise<{ id: string; state: State } | null> {
  return db.transaction(async tx => {
    const [r] = (await tx.execute<Row>(sql`select * from withdrawals where state not in ('manual_review','settled','released') order by updated_at, id for update skip locked limit 1`)).rows;
    if (!r) return null;
    let next: State;
    switch (r.state) {
      case 'requested': {
        try {
          const hold = await reserve(tx, { accountId: r.account_id, amount: BigInt(r.amount) });
          next = 'reserved';
          await transition(tx, r, next, hold.id);
        } catch (error) {
          if (!(error instanceof ReservationError) || error.message !== 'insufficient available funds') throw error;
          next = 'released';
          await transition(tx, r, next);
        }
        break;
      }
      case 'reserved': {
        if (r.compliance_mock === 'manual') next = 'manual_review';
        else if (r.compliance_mock === 'reject') {
          await release(tx, r.reservation_id!);
          next = 'released';
        } else next = 'approved';
        await transition(tx, r, next);
        break;
      }
      case 'approved': {
        await bankResult(bank, r);
        await hooks.afterBank?.();
        next = 'payout_submitted';
        await transition(tx, r, next);
        break;
      }
      case 'payout_submitted': {
        // Query the bank again: only a final, authoritative rejection permits release.
        const result = await bankResult(bank, r);
        if (result.outcome === 'rejected') {
          await release(tx, r.reservation_id!);
          next = 'released';
        } else {
          await settle(tx, { reservationId: r.reservation_id!, amount: BigInt(r.amount), clearingAccountId: r.clearing_account_id, valueAt: result.valueAt });
          next = 'settled';
        }
        await transition(tx, r, next);
        break;
      }
      default: throw new Error(`unexpected state ${r.state}`);
    }
    await hooks.beforeCommit?.();
    return { id: r.id, state: next };
  }, { isolationLevel: 'read committed' });
}

// Run independently from request handlers. Aborting stops after the current step;
// process death instead releases the PostgreSQL lock and rolls back uncommitted work.
export async function runDriver(db: Db, bank: Pool, options: { signal: AbortSignal; idleMs?: number; onError: (error: unknown) => void }) {
  while (!options.signal.aborted) {
    let worked = false;
    try { worked = (await driveOne(db, bank)) !== null; }
    catch (error) { options.onError(error); }
    if (!worked && !options.signal.aborted) {
      try { await sleep(options.idleMs ?? 1000, undefined, { signal: options.signal }); }
      catch (error) { if (!options.signal.aborted) throw error; }
    }
  }
}

// Review is a separate human decision. No automatic timeout releases the hold.
export async function decideReview(db: Db, id: string, decision: 'approve' | 'reject') {
  return db.transaction(async tx => {
    const [r] = (await tx.execute<Row>(sql`select * from withdrawals where id = ${id}::uuid for update`)).rows;
    if (!r || r.state !== 'manual_review') throw new Error('withdrawal not awaiting review');
    if (decision === 'reject') await release(tx, r.reservation_id!);
    await transition(tx, r, decision === 'approve' ? 'approved' : 'released');
  }, { isolationLevel: 'read committed' });
}

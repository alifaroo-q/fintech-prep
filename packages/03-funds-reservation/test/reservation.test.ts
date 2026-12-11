import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, expect, test } from 'vitest';
import { accounts, entries } from '../../01-immutable-double-entry-core/src/schema.ts';
import { balanceOf, postTransaction } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { balances, release, reserve, settle, writeOff } from '../src/reservation.ts';
import { reservations } from '../src/schema.ts';
import { appDatabaseUrl, DATABASE_URL } from './db.ts';

const pool = new Pool({ connectionString: DATABASE_URL, max: 55 });
const db = drizzle({ client: pool });
afterAll(() => pool.end());
const now = () => new Date();
async function fixture(funds = 1000n) {
  const suffix = randomUUID();
  const [cash, customer, clearing, expense] = await db.insert(accounts).values([
    { code: `cash-${suffix}`, name: 'Cash', type: 'asset' },
    { code: `customer-${suffix}`, name: 'Customer', type: 'liability' },
    { code: `clearing-${suffix}`, name: 'Card payable', type: 'liability' },
    { code: `expense-${suffix}`, name: 'Loss', type: 'expense' },
  ]).returning();
  await postTransaction(db, { description: 'deposit', valueAt: now(), legs: [
    { accountId: cash.id, direction: 'debit', amount: funds },
    { accountId: customer.id, direction: 'credit', amount: funds },
  ] });
  return { cash: cash.id, customer: customer.id, clearing: clearing.id, expense: expense.id };
}

test('50 concurrent reservations serialize on the account and never oversubscribe', async () => {
  const a = await fixture();
  // Hold the row while all 50 requests start, forcing real lock contention.
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select id from accounts where id = $1 for update', [a.customer]);
    const requests = Promise.allSettled(Array.from({ length: 50 }, () => reserve(db, { accountId: a.customer, amount: 100n })));
    // Observe the actual blocked PostgreSQL sessions before releasing the lock.
    const deadline = Date.now() + 10000;
    let waiting = 0;
    do {
      await client.query('select pg_stat_clear_snapshot()');
      const r = await client.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%lock_reservation_customer%'");
      waiting = r.rows[0].n;
      if (waiting < 50) await new Promise(r => setTimeout(r, 20));
    } while (waiting < 50 && Date.now() < deadline);
    expect(waiting).toBeGreaterThanOrEqual(50);
    await client.query('commit');
    const results = await requests;
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(10);
    const failures = results.filter(x => x.status === 'rejected');
    expect(failures).toHaveLength(40);
    for (const f of failures) if (f.status === 'rejected') expect(f.reason.message).toBe('insufficient available funds');
    expect(await balances(db, a.customer)).toEqual({ total: 1000n, reserved: 1000n, available: 0n });
    expect(await db.select().from(reservations).where(eq(reservations.accountId, a.customer))).toHaveLength(10);
  } finally { await client.query('rollback'); client.release(); }
}, 20000);

test('partial capture releases remainder, void releases without posting, and expiry is explicit', async () => {
  const a = await fixture();
  const h = await reserve(db, { accountId: a.customer, amount: 600n });
  expect(await balances(db, a.customer)).toEqual({ total: 1000n, reserved: 600n, available: 400n });
  await settle(db, { reservationId: h.id, amount: 450n, clearingAccountId: a.clearing, valueAt: now() });
  expect(await balances(db, a.customer)).toEqual({ total: 550n, reserved: 0n, available: 550n });
  await expect(settle(db, { reservationId: h.id, amount: 450n, clearingAccountId: a.clearing, valueAt: now() })).rejects.toThrow('already settled');
  const voided = await reserve(db, { accountId: a.customer, amount: 100n });
  await release(db, voided.id);
  await expect(release(db, voided.id)).rejects.toThrow('not active');
  const expiry = await reserve(db, { accountId: a.customer, amount: 100n, expiresAt: new Date(Date.now() + 250) });
  await expect(release(db, expiry.id, 'expiry')).rejects.toThrow('not due');
  await new Promise(r => setTimeout(r, 300));
  // A past timestamp alone does not silently drop the hold.
  expect((await balances(db, a.customer)).reserved).toBe(100n);
  await release(db, expiry.id, 'expiry');
  expect((await balances(db, a.customer)).available).toBe(550n);
  // Network capture after expiry is still a fact, not discarded.
  await settle(db, { reservationId: expiry.id, amount: 100n, clearingAccountId: a.clearing, valueAt: now() });
  expect((await balances(db, a.customer)).total).toBe(450n);
});

test('over-capture books the overdraft and a separate expense write-off', async () => {
  const a = await fixture(1000n);
  const h = await reserve(db, { accountId: a.customer, amount: 800n });
  const capture = await settle(db, { reservationId: h.id, amount: 1200n, clearingAccountId: a.clearing, valueAt: now() });
  expect(await balances(db, a.customer)).toEqual({ total: -200n, reserved: 0n, available: -200n });
  expect(await balanceOf(db, a.clearing)).toBe(-1200n);
  await expect(reserve(db, { accountId: a.customer, amount: 1n })).rejects.toThrow('insufficient');
  await expect(writeOff(db, { accountId: a.customer, expenseAccountId: a.expense, amount: 201n, valueAt: now() })).rejects.toThrow('exceeds');
  const writeoff = await writeOff(db, { accountId: a.customer, expenseAccountId: a.expense, amount: 200n, valueAt: now() });
  expect((await balances(db, a.customer)).total).toBe(0n);
  expect(await balanceOf(db, a.expense)).toBe(200n);
  for (const id of [capture, writeoff]) {
    const result = await db.select({ sum: sql<string>`sum(case when ${entries.direction} = 'debit' then ${entries.amount} else -${entries.amount} end)` }).from(entries).where(eq(entries.transactionId, id));
    expect(BigInt(result[0].sum)).toBe(0n);
  }
});

test('restricted ledger_app can lock, reserve and capture without account UPDATE rights', async () => {
  const a = await fixture();
  const appPool = new Pool({ connectionString: appDatabaseUrl() });
  const app = drizzle({ client: appPool });
  try {
    const h = await reserve(app, { accountId: a.customer, amount: 300n });
    await settle(app, { reservationId: h.id, amount: 250n, clearingAccountId: a.clearing, valueAt: now() });
    expect((await balances(app, a.customer)).available).toBe(750n);
    await expect(appPool.query('update accounts set name = $1 where id = $2', ['forbidden', a.customer])).rejects.toMatchObject({ code: '42501' });
  } finally { await appPool.end(); }
});

test('racing capture and void cannot both resolve an active hold; late capture remains bookable', async () => {
  const a = await fixture();
  const h = await reserve(db, { accountId: a.customer, amount: 400n });
  const result = await Promise.allSettled([
    release(db, h.id),
    settle(db, { reservationId: h.id, amount: 400n, clearingAccountId: a.clearing, valueAt: now() }),
  ]);
  // If void wins, capture is a late fact and succeeds too; otherwise void fails.
  expect(result[1].status).toBe('fulfilled');
  expect((await balances(db, a.customer))).toEqual({ total: 600n, reserved: 0n, available: 600n });
  const [row] = await db.select().from(reservations).where(eq(reservations.id, h.id));
  expect(row.status).toBe('settled');
});

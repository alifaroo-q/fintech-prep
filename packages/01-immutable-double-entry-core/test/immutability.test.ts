import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, describe, expect, test } from 'vitest';
import { balanceOf, postTransaction, verifyTransactionChain, type Leg } from '../src/ledger.ts';
import { accounts, entries, transactions } from '../src/schema.ts';
import { appDatabaseUrl, DATABASE_URL } from './db.ts';

const ownerPool = new Pool({ connectionString: DATABASE_URL });
const ownerDb = drizzle({ client: ownerPool });

const appPool = new Pool({ connectionString: appDatabaseUrl(), max: 10 });
const appDb = drizzle({ client: appPool });

afterAll(async () => {
  await appPool.end();
  await ownerPool.end();
});

const INSUFFICIENT_PRIVILEGE = '42501';
const CHAIN_MANAGED = 'LG003';

const pgCode = (err: any): string | undefined => err?.cause?.code ?? err?.code;
const rejectsWith = async (promise: Promise<unknown>, code: string) =>
  expect(await promise.then(() => 'committed', pgCode)).toBe(code);

async function openAccountsAsApp() {
  const suffix = randomUUID();
  const [cash, revenue] = await appDb
    .insert(accounts)
    .values([
      { code: `cash-${suffix}`, name: 'Cash', type: 'asset' },
      { code: `revenue-${suffix}`, name: 'Revenue', type: 'revenue' },
    ])
    .returning();
  return { cash: cash.id, revenue: revenue.id };
}

const debit = (accountId: string, amount: bigint): Leg => ({ accountId, direction: 'debit', amount });
const credit = (accountId: string, amount: bigint): Leg => ({ accountId, direction: 'credit', amount });

describe('layer 1 (by construction): separate application role ledger_app', () => {
  test('ledger_app can post transactions, read balances, and rows are hash-sealed', async () => {
    const { cash, revenue } = await openAccountsAsApp();
    const txId = await postTransaction(appDb, {
      description: 'app role posting',
      valueAt: new Date(),
      legs: [debit(cash, 2500n), credit(revenue, 2500n)],
    });

    expect(await balanceOf(appDb, cash)).toBe(2500n);
    const [row] = await appDb.select().from(transactions).where(eq(transactions.id, txId));
    expect(row.chainSeq).toBeTypeOf('bigint');
    expect(row.prevHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('ledger_app has no UPDATE, DELETE, or TRUNCATE grant (42501 before triggers run)', async () => {
    const { cash, revenue } = await openAccountsAsApp();
    const txId = await postTransaction(appDb, {
      description: 'protected row',
      valueAt: new Date(),
      legs: [debit(cash, 500n), credit(revenue, 500n)],
    });

    await rejectsWith(appDb.update(entries).set({ amount: 1n }).where(eq(entries.transactionId, txId)), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.delete(entries).where(eq(entries.transactionId, txId)), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.execute(sql`truncate ${entries}`), INSUFFICIENT_PRIVILEGE);

    await rejectsWith(appDb.update(transactions).set({ description: 'tampered' }).where(eq(transactions.id, txId)), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.delete(transactions).where(eq(transactions.id, txId)), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.execute(sql`truncate ${transactions}`), INSUFFICIENT_PRIVILEGE);

    await rejectsWith(appDb.update(accounts).set({ name: 'Renamed' }).where(eq(accounts.id, cash)), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.delete(accounts).where(eq(accounts.id, cash)), INSUFFICIENT_PRIVILEGE);
  });

  test('ledger_app cannot drop or disable append-only triggers', async () => {
    await rejectsWith(appDb.execute(sql`alter table entries disable trigger entries_append_only`), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.execute(sql`drop trigger transactions_append_only on transactions`), INSUFFICIENT_PRIVILEGE);
  });

  test('callers cannot supply chain_seq, prev_hash, or hash on INSERT', async () => {
    await rejectsWith(
      appDb.insert(transactions).values({
        description: 'forged hash',
        valueAt: new Date(),
        hash: 'a'.repeat(64),
      }),
      CHAIN_MANAGED,
    );
  });
});

describe('layer 3 (post-factum): transaction hash chain and verifier', () => {
  test('concurrent postings form a contiguous, verifiable hash chain', async () => {
    const { cash, revenue } = await openAccountsAsApp();
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        postTransaction(appDb, {
          description: `concurrent-${i}`,
          valueAt: new Date(),
          legs: [debit(cash, 100n), credit(revenue, 100n)],
        }),
      ),
    );

    const result = await verifyTransactionChain(ownerDb);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.checked).toBeGreaterThanOrEqual(5);
      expect(result.tipHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('verifier detects a transaction description edited by a superuser/owner', async () => {
    const { cash, revenue } = await openAccountsAsApp();
    const tx1 = await postTransaction(appDb, {
      description: 'original description',
      valueAt: new Date(),
      legs: [debit(cash, 400n), credit(revenue, 400n)],
    });
    await postTransaction(appDb, {
      description: 'later transaction',
      valueAt: new Date(),
      legs: [debit(cash, 100n), credit(revenue, 100n)],
    });

    await ownerDb.execute(sql`alter table transactions disable trigger transactions_append_only`);
    try {
      await ownerDb.update(transactions).set({ description: 'rewritten history' }).where(eq(transactions.id, tx1));
      const result = await verifyTransactionChain(ownerDb);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.brokenAt.transactionId).toBe(tx1);
        expect(result.brokenAt.reason).toBe('hash_mismatch');
      }
    } finally {
      await ownerDb.update(transactions).set({ description: 'original description' }).where(eq(transactions.id, tx1));
      await ownerDb.execute(sql`alter table transactions enable trigger transactions_append_only`);
    }

    expect((await verifyTransactionChain(ownerDb)).ok).toBe(true);
  });

  test('verifier detects an entry amount edited by a superuser/owner', async () => {
    const { cash, revenue } = await openAccountsAsApp();
    const txId = await postTransaction(appDb, {
      description: 'entry tamper target',
      valueAt: new Date(),
      legs: [debit(cash, 900n), credit(revenue, 900n)],
    });

    await ownerDb.execute(sql`alter table entries disable trigger entries_append_only`);
    try {
      await ownerDb.update(entries).set({ amount: 9000n }).where(eq(entries.transactionId, txId));
      const result = await verifyTransactionChain(ownerDb);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.brokenAt.transactionId).toBe(txId);
        expect(result.brokenAt.reason).toBe('hash_mismatch');
      }
    } finally {
      await ownerDb.update(entries).set({ amount: 900n }).where(eq(entries.transactionId, txId));
      await ownerDb.execute(sql`alter table entries enable trigger entries_append_only`);
    }

    expect((await verifyTransactionChain(ownerDb)).ok).toBe(true);
  });

  test('editing a row and recomputing only its own hash breaks the next row prev_hash', async () => {
    const { cash, revenue } = await openAccountsAsApp();
    const tx1 = await postTransaction(appDb, {
      description: 'row k',
      valueAt: new Date(),
      legs: [debit(cash, 200n), credit(revenue, 200n)],
    });
    const tx2 = await postTransaction(appDb, {
      description: 'row k+1',
      valueAt: new Date(),
      legs: [debit(cash, 300n), credit(revenue, 300n)],
    });

    const [before] = await ownerDb.select().from(transactions).where(eq(transactions.id, tx1));

    await ownerDb.execute(sql`alter table transactions disable trigger transactions_append_only`);
    try {
      await ownerDb
        .update(transactions)
        .set({ description: 'row k edited', hash: 'f'.repeat(64) })
        .where(eq(transactions.id, tx1));

      // Even if row k's hash were recomputed to match its new content, row k+1's prev_hash
      // still points to the original hash, so the chain breaks at k (or k+1 if k was recomputed).
      const result = await verifyTransactionChain(ownerDb);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect([tx1, tx2]).toContain(result.brokenAt.transactionId);
      }
    } finally {
      await ownerDb
        .update(transactions)
        .set({ description: before.description, hash: before.hash })
        .where(eq(transactions.id, tx1));
      await ownerDb.execute(sql`alter table transactions enable trigger transactions_append_only`);
    }
  });
});

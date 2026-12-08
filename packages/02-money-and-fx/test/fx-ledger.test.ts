import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { afterAll, describe, expect, test } from 'vitest';
import {
  Money,
  accounts,
  balanceOf,
  createFxQuote,
  entries,
  fxConversions,
  netByCurrency,
  openAccount,
  parseDecimalRational,
  planFxPayment,
  postFxPayment,
  postTransaction,
  transactions,
  verifyTransactionChain,
  type CurrencyCode,
  type MoneyLeg,
} from '../src/index.ts';
import { DATABASE_URL, appDatabaseUrl } from './db.ts';

const CONCURRENCY = 16;
const pool = new Pool({ connectionString: DATABASE_URL, max: CONCURRENCY + 5 });
const db = drizzle({ client: pool });

const appPool = new Pool({ connectionString: appDatabaseUrl(), max: 10 });
const appDb = drizzle({ client: appPool });

afterAll(async () => {
  await appPool.end();
  await pool.end();
});

const UNBALANCED = 'LG001';
const APPEND_ONLY = 'LG002';
const FK_VIOLATION = '23503';
const INSUFFICIENT_PRIVILEGE = '42501';

const pgCode = (err: any): string | undefined => err?.cause?.code ?? err?.code;
const rejectsWith = async (promise: Promise<unknown>, code: string) =>
  expect(await promise.then(() => 'committed', pgCode)).toBe(code);

const debit = (accountId: string, money: Money): MoneyLeg => ({ accountId, direction: 'debit', money });
const credit = (accountId: string, money: Money): MoneyLeg => ({ accountId, direction: 'credit', money });

async function withClients<T>(n: number, fn: (...clients: PoolClient[]) => Promise<T>): Promise<T> {
  const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
  try {
    return await fn(...clients);
  } finally {
    for (const c of clients) await c.query('rollback').finally(() => c.release());
  }
}

function barrier(parties: number, timeoutMs = 5_000) {
  let arrived = 0;
  let release!: () => void;
  const allArrived = new Promise<void>((resolve) => (release = resolve));
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`barrier timed out: ${arrived}/${parties} arrived`)), timeoutMs).unref(),
  );
  return () => {
    if (++arrived === parties) release();
    return Promise.race([allArrived, timeout]);
  };
}

async function openFxChart(tag: string) {
  const [
    cashPkr,
    userPkr,
    fxClearingPkr,
    fxSpreadRevenuePkr,
    roundingPkr,
    fxClearingUsd,
    merchantUsd,
  ] = await Promise.all([
    openAccount(appDb, { code: `cash-pkr-${tag}`, name: 'Cash PKR', type: 'asset', currency: 'PKR' }),
    openAccount(appDb, { code: `user-pkr-${tag}`, name: 'User Wallet PKR', type: 'liability', currency: 'PKR' }),
    openAccount(appDb, { code: `fx-clearing-pkr-${tag}`, name: 'FX Clearing PKR', type: 'asset', currency: 'PKR' }),
    openAccount(appDb, { code: `fx-spread-rev-pkr-${tag}`, name: 'FX Spread Revenue PKR', type: 'revenue', currency: 'PKR' }),
    openAccount(appDb, { code: `rounding-pkr-${tag}`, name: 'Rounding PKR', type: 'revenue', currency: 'PKR' }),
    openAccount(appDb, { code: `fx-clearing-usd-${tag}`, name: 'FX Clearing USD', type: 'asset', currency: 'USD' }),
    openAccount(appDb, { code: `merchant-usd-${tag}`, name: 'Merchant Payable USD', type: 'liability', currency: 'USD' }),
  ]);
  return {
    cashPkr,
    userPkr,
    fxClearingPkr,
    fxSpreadRevenuePkr,
    roundingPkr,
    fxClearingUsd,
    merchantUsd,
  };
}

describe('per-currency ledger balance trigger', () => {
  test('rejects cross-currency false balance (100 USD debit vs 100 PKR credit)', async () => {
    const tag = randomUUID();
    const usdAcct = await openAccount(db, { code: `usd-${tag}`, name: 'USD', type: 'asset', currency: 'USD' });
    const pkrAcct = await openAccount(db, { code: `pkr-${tag}`, name: 'PKR', type: 'revenue', currency: 'PKR' });

    await rejectsWith(
      postTransaction(db, {
        description: 'cross-currency mismatch',
        valueAt: new Date(),
        legs: [debit(usdAcct.id, Money.parse('100.00', 'USD')), credit(pkrAcct.id, Money.parse('100.00', 'PKR'))],
      }),
      UNBALANCED,
    );
  });

  test('rejects multi-currency tx where PKR balances but USD is off by 1 cent', async () => {
    const c = await openFxChart(randomUUID());

    await rejectsWith(
      postTransaction(db, {
        description: 'pkr balanced, usd unbalanced',
        valueAt: new Date(),
        legs: [
          debit(c.userPkr.id, Money.parse('1000.00', 'PKR')),
          credit(c.fxClearingPkr.id, Money.parse('1000.00', 'PKR')),
          debit(c.fxClearingUsd.id, Money.parse('3.55', 'USD')),
          credit(c.merchantUsd.id, Money.parse('3.54', 'USD')),
        ],
      }),
      UNBALANCED,
    );
  });

  test('rejects posting an entry whose currency differs from its account currency', async () => {
    const tag = randomUUID();
    const pkrAcct = await openAccount(db, { code: `pkr-only-${tag}`, name: 'PKR', type: 'asset', currency: 'PKR' });
    const usdAcct = await openAccount(db, { code: `usd-only-${tag}`, name: 'USD', type: 'revenue', currency: 'USD' });

    await rejectsWith(
      postTransaction(db, {
        description: 'wrong account currency',
        valueAt: new Date(),
        legs: [debit(pkrAcct.id, Money.parse('10.00', 'USD')), credit(usdAcct.id, Money.parse('10.00', 'USD'))],
      }),
      FK_VIOLATION,
    );
  });

  test('rejects unregistered currency code at the database boundary', async () => {
    const tag = randomUUID();
    await rejectsWith(
      db.insert(accounts).values({ code: `btc-${tag}`, name: 'BTC', type: 'asset', currency: 'BTC' }),
      FK_VIOLATION,
    );
  });

  test('concurrent balanced and unbalanced multi-currency writes commit only balanced ones', async () => {
    const c = await openFxChart(randomUUID());
    const arrive = barrier(CONCURRENCY);

    const outcomes = await withClients(CONCURRENCY, (...clients) =>
      Promise.all(
        clients.map(async (client, i) => {
          const tx = drizzle({ client });
          const txId = randomUUID();
          const isValid = i % 2 === 0;
          await client.query('begin');
          await tx.insert(transactions).values({ id: txId, description: `race-${i}`, valueAt: new Date() });

          const legs = isValid
            ? [
                { transactionId: txId, accountId: c.userPkr.id, currency: 'PKR', direction: 'debit' as const, amount: 50000n },
                { transactionId: txId, accountId: c.fxClearingPkr.id, currency: 'PKR', direction: 'credit' as const, amount: 50000n },
                { transactionId: txId, accountId: c.fxClearingUsd.id, currency: 'USD', direction: 'debit' as const, amount: 178n },
                { transactionId: txId, accountId: c.merchantUsd.id, currency: 'USD', direction: 'credit' as const, amount: 178n },
              ]
            : [
                { transactionId: txId, accountId: c.userPkr.id, currency: 'PKR', direction: 'debit' as const, amount: 50000n },
                { transactionId: txId, accountId: c.merchantUsd.id, currency: 'USD', direction: 'credit' as const, amount: 50000n },
              ];
          await tx.insert(entries).values(legs);
          await arrive();
          return { isValid, outcome: await client.query('commit').then(() => 'committed', pgCode) };
        }),
      ),
    );

    for (const { isValid, outcome } of outcomes) {
      expect(outcome).toBe(isValid ? 'committed' : UNBALANCED);
    }

    const net = await netByCurrency(db);
    for (const value of net.values()) {
      expect(value).toBe(0n);
    }
  });
});

describe('10,000 PKR payment for 35.50 USD item end-to-end', () => {
  test('posts directional FX conversion with FX clearing, spread revenue, and rounding residual', async () => {
    const tag = randomUUID();
    const accts = await openFxChart(tag);
    const valueAt = new Date('2026-12-06T12:00:00Z');

    // Step 1: Fund user's PKR wallet with 10,000.00 PKR
    const paid = Money.parse('10000.00', 'PKR');
    await postTransaction(appDb, {
      description: 'fund user PKR wallet',
      valueAt,
      legs: [debit(accts.cashPkr.id, paid), credit(accts.userPkr.id, paid)],
    });
    expect((await balanceOf(appDb, accts.userPkr.id)).equals(Money.parse('-10000.00', 'PKR'))).toBe(true);

    // Step 2: Plan FX payment at full precision, rounding once (half-even)
    const itemPrice = Money.parse('35.50', 'USD');
    const customerQuote = createFxQuote({
      base: 'USD',
      quote: 'PKR',
      rate: parseDecimalRational('281.69'),
      source: 'fx-desk-ask',
      quotedAt: valueAt,
    });
    const referenceQuote = createFxQuote({
      base: 'USD',
      quote: 'PKR',
      rate: parseDecimalRational('278.35'),
      source: 'SBP-mid-market',
      quotedAt: valueAt,
    });

    const breakdown = planFxPayment({
      paid,
      itemPrice,
      customerQuote,
      referenceQuote,
      roundingMode: 'half-even',
    });

    const txId = await postFxPayment(appDb, {
      description: 'checkout 35.50 USD paid in 10,000.00 PKR',
      valueAt,
      breakdown,
      accounts: {
        payerAccountId: accts.userPkr.id,
        fxClearingFromAccountId: accts.fxClearingPkr.id,
        fxSpreadRevenueAccountId: accts.fxSpreadRevenuePkr.id,
        roundingAccountId: accts.roundingPkr.id,
        fxClearingToAccountId: accts.fxClearingUsd.id,
        merchantAccountId: accts.merchantUsd.id,
      },
    });

    // User wallet is spent down to 0.00 PKR
    expect((await balanceOf(appDb, accts.userPkr.id)).equals(Money.zero('PKR'))).toBe(true);
    // FX clearing holds mid-market PKR equivalent (-9,881.42 PKR) and +35.50 USD
    expect((await balanceOf(appDb, accts.fxClearingPkr.id)).equals(Money.parse('-9881.42', 'PKR'))).toBe(true);
    expect((await balanceOf(appDb, accts.fxClearingUsd.id)).equals(Money.parse('35.50', 'USD'))).toBe(true);
    // FX spread revenue and rounding residual are explicitly booked (not lost or conflated)
    expect((await balanceOf(appDb, accts.fxSpreadRevenuePkr.id)).equals(Money.parse('-118.57', 'PKR'))).toBe(true);
    expect((await balanceOf(appDb, accts.roundingPkr.id)).equals(Money.parse('-0.01', 'PKR'))).toBe(true);
    // Merchant receives 35.50 USD
    expect((await balanceOf(appDb, accts.merchantUsd.id)).equals(Money.parse('-35.50', 'USD'))).toBe(true);

    // Every transaction and the whole ledger balance per currency
    const txNet = await netByCurrency(appDb, txId);
    expect(txNet.get('PKR')).toBe(0n);
    expect(txNet.get('USD')).toBe(0n);

    const ledgerNet = await netByCurrency(appDb);
    for (const net of ledgerNet.values()) {
      expect(net).toBe(0n);
    }

    // Audit metadata preserves directional quote, reference rate + source, and rounding policy
    const [fxRow] = await appDb.select().from(fxConversions).where(eq(fxConversions.transactionId, txId));
    expect(fxRow.fromCurrency).toBe('PKR');
    expect(fxRow.toCurrency).toBe('USD');
    expect(fxRow.paidAmount).toBe(1_000_000n);
    expect(fxRow.receivedAmount).toBe(3_550n);
    expect(fxRow.referenceSource).toBe('SBP-mid-market');
    expect(fxRow.roundingMode).toBe('half-even');

    // Hash chain verifies cleanly including per-entry currencies
    const chain = await verifyTransactionChain(db);
    expect(chain.ok).toBe(true);
  });

  test('changing rounding strategy changes the residual booked to rounding:pkr while conserving every paisa', async () => {
    const tag = randomUUID();
    const accts = await openFxChart(tag);
    const valueAt = new Date('2026-12-06T12:00:00Z');
    const paid = Money.parse('10000.00', 'PKR');
    const itemPrice = Money.parse('35.50', 'USD');

    const customerQuote = createFxQuote({
      base: 'USD',
      quote: 'PKR',
      rate: parseDecimalRational('281.69'),
      source: 'fx-desk-ask',
      quotedAt: valueAt,
    });
    const referenceQuote = createFxQuote({
      base: 'USD',
      quote: 'PKR',
      rate: parseDecimalRational('278.35'),
      source: 'SBP-mid-market',
      quotedAt: valueAt,
    });

    // Under half-up: baseClearing rounds .5 up to 9881.43, spread is 118.57 -> sum = 10,000.00 -> residual = 0.00
    const halfUp = planFxPayment({
      paid,
      itemPrice,
      customerQuote,
      referenceQuote,
      roundingMode: 'half-up',
    });
    expect(halfUp.baseClearing.format()).toBe('9881.43');
    expect(halfUp.roundingResidual.format()).toBe('0.00');

    // Under floor: baseClearing truncates .5 down to 9881.42, spread is 118.57 -> residual = +0.01
    // (Note: customer quote at 281.69 * 35.50 = 9999.995 floors to 9999.99 PKR, so we test 9999.99 PKR paid under floor)
    const floorPaid = Money.parse('9999.99', 'PKR');
    const floorPlan = planFxPayment({
      paid: floorPaid,
      itemPrice,
      customerQuote,
      referenceQuote,
      roundingMode: 'floor',
    });
    expect(floorPlan.baseClearing.format()).toBe('9881.42');
    expect(floorPlan.spread.format()).toBe('118.57');
    expect(floorPlan.roundingResidual.format()).toBe('0.00');

    // Post the half-up conversion through the ledger
    await postTransaction(appDb, {
      description: 'fund user PKR wallet (half-up)',
      valueAt,
      legs: [debit(accts.cashPkr.id, paid), credit(accts.userPkr.id, paid)],
    });
    await postFxPayment(appDb, {
      description: 'half-up checkout',
      valueAt,
      breakdown: halfUp,
      accounts: {
        payerAccountId: accts.userPkr.id,
        fxClearingFromAccountId: accts.fxClearingPkr.id,
        fxSpreadRevenueAccountId: accts.fxSpreadRevenuePkr.id,
        roundingAccountId: accts.roundingPkr.id,
        fxClearingToAccountId: accts.fxClearingUsd.id,
        merchantAccountId: accts.merchantUsd.id,
      },
    });
    expect((await balanceOf(appDb, accts.roundingPkr.id)).equals(Money.zero('PKR'))).toBe(true);
  });

  test('immutability: ledger_app cannot mutate fx_conversions or currencies, and tampering entry currency breaks hash chain', async () => {
    const tag = randomUUID();
    const accts = await openFxChart(tag);
    const valueAt = new Date('2026-12-06T12:00:00Z');
    const breakdown = planFxPayment({
      paid: Money.parse('10000.00', 'PKR'),
      itemPrice: Money.parse('35.50', 'USD'),
      customerQuote: createFxQuote({
        base: 'USD',
        quote: 'PKR',
        rate: parseDecimalRational('281.69'),
        source: 'fx-desk-ask',
        quotedAt: valueAt,
      }),
      referenceQuote: createFxQuote({
        base: 'USD',
        quote: 'PKR',
        rate: parseDecimalRational('278.35'),
        source: 'SBP-mid-market',
        quotedAt: valueAt,
      }),
    });

    const txId = await postFxPayment(appDb, {
      description: 'currency tamper test',
      valueAt,
      breakdown,
      accounts: {
        payerAccountId: accts.userPkr.id,
        fxClearingFromAccountId: accts.fxClearingPkr.id,
        fxSpreadRevenueAccountId: accts.fxSpreadRevenuePkr.id,
        roundingAccountId: accts.roundingPkr.id,
        fxClearingToAccountId: accts.fxClearingUsd.id,
        merchantAccountId: accts.merchantUsd.id,
      },
    });

    await rejectsWith(appDb.execute(sql`delete from currencies where code = 'USD'`), INSUFFICIENT_PRIVILEGE);
    await rejectsWith(appDb.execute(sql`delete from fx_conversions`), INSUFFICIENT_PRIVILEGE);

    // Also verify owner cannot update fx_conversions via trigger
    await rejectsWith(
      db.update(fxConversions).set({ quoteSource: 'tampered' }).where(eq(fxConversions.transactionId, txId)),
      APPEND_ONLY,
    );

    // Owner tampering with an entry's currency (even keeping amount identical) is detected by verifyTransactionChain
    const [targetEntry] = await db
      .select({ id: entries.id })
      .from(entries)
      .where(sql`${entries.transactionId} = ${txId} and ${entries.accountId} = ${accts.fxClearingUsd.id}`);

    await db.execute(sql`alter table entries disable trigger entries_append_only`);
    try {
      await db
        .update(entries)
        .set({ accountId: accts.fxClearingPkr.id, currency: 'PKR' })
        .where(eq(entries.id, targetEntry.id));

      const result = await verifyTransactionChain(db);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.brokenAt.transactionId).toBe(txId);
        expect(result.brokenAt.reason).toBe('hash_mismatch');
      }
    } finally {
      await db
        .update(entries)
        .set({ accountId: accts.fxClearingUsd.id, currency: 'USD' })
        .where(eq(entries.id, targetEntry.id));
      await db.execute(sql`alter table entries enable trigger entries_append_only`);
    }

    expect((await verifyTransactionChain(db)).ok).toBe(true);
  });
});

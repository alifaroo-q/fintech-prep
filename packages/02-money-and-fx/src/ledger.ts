import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { assertCurrency, type CurrencyCode } from './currency.ts';
import type { FxPaymentBreakdown } from './fx.ts';
import { Money } from './money.ts';
import { accounts, entries, fxConversions, transactions } from './schema.ts';

export type Db = NodePgDatabase;

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export type MoneyLeg = {
  accountId: string;
  direction: 'debit' | 'credit';
  money: Money;
};

export async function openAccount(
  db: Db,
  input: { code: string; name: string; type: AccountType; currency: CurrencyCode },
) {
  const currency = assertCurrency(input.currency);
  const [account] = await db
    .insert(accounts)
    .values({ code: input.code, name: input.name, type: input.type, currency })
    .returning();
  return account;
}

// Deliberately no balance check here: PostgreSQL's deferred per-currency constraint
// trigger (`assert_transaction_balanced`) is the single enforcer.
export async function postTransaction(
  db: Db,
  input: { description: string; valueAt: Date; legs: MoneyLeg[]; reversesTransactionId?: string },
): Promise<string> {
  return db.transaction(async (tx) => {
    const [header] = await tx
      .insert(transactions)
      .values({
        description: input.description,
        valueAt: input.valueAt,
        reversesTransactionId: input.reversesTransactionId,
      })
      .returning({ id: transactions.id });

    if (input.legs.length > 0) {
      await tx.insert(entries).values(
        input.legs.map((leg) => ({
          transactionId: header.id,
          accountId: leg.accountId,
          currency: leg.money.currency,
          direction: leg.direction,
          amount: leg.money.amount,
        })),
      );
    }

    return header.id;
  });
}

export interface FxPaymentAccounts {
  /** User's source-currency account (e.g. PKR liability/wallet debited for the payment). */
  payerAccountId: string;
  /** FX clearing account in the paid currency (e.g. PKR). */
  fxClearingFromAccountId: string;
  /** Revenue account in the paid currency (e.g. PKR) capturing the FX spread. */
  fxSpreadRevenueAccountId: string;
  /** Rounding account in the paid currency (e.g. PKR) capturing any sub-minor-unit residual. */
  roundingAccountId: string;
  /** FX clearing account in the target currency (e.g. USD). */
  fxClearingToAccountId: string;
  /** Merchant / item settlement account in the target currency (e.g. USD). */
  merchantAccountId: string;
}

/**
 * Posts a complete cross-currency FX payment atomically:
 * - Balances the paid currency across payer, FX clearing, spread revenue, and rounding account.
 * - Balances the item currency across FX clearing and merchant account.
 * - Records directional quote + reference rate metadata in `fx_conversions`.
 */
export async function postFxPayment(
  db: Db,
  input: {
    description: string;
    valueAt: Date;
    breakdown: FxPaymentBreakdown;
    accounts: FxPaymentAccounts;
  },
): Promise<string> {
  const { breakdown: b, accounts: accts } = input;

  const legs: MoneyLeg[] = [
    // Paid currency legs (e.g. PKR)
    { accountId: accts.payerAccountId, direction: 'debit', money: b.paid },
    { accountId: accts.fxClearingFromAccountId, direction: 'credit', money: b.baseClearing },
  ];

  if (b.spread.isPositive()) {
    legs.push({ accountId: accts.fxSpreadRevenueAccountId, direction: 'credit', money: b.spread });
  }

  if (b.roundingResidual.isPositive()) {
    legs.push({ accountId: accts.roundingAccountId, direction: 'credit', money: b.roundingResidual });
  } else if (b.roundingResidual.isNegative()) {
    legs.push({ accountId: accts.roundingAccountId, direction: 'debit', money: b.roundingResidual.abs() });
  }

  // Target currency legs (e.g. USD)
  legs.push(
    { accountId: accts.fxClearingToAccountId, direction: 'debit', money: b.itemPrice },
    { accountId: accts.merchantAccountId, direction: 'credit', money: b.itemPrice },
  );

  return db.transaction(async (tx) => {
    const [header] = await tx
      .insert(transactions)
      .values({ description: input.description, valueAt: input.valueAt })
      .returning({ id: transactions.id });

    await tx.insert(entries).values(
      legs.map((leg) => ({
        transactionId: header.id,
        accountId: leg.accountId,
        currency: leg.money.currency,
        direction: leg.direction,
        amount: leg.money.amount,
      })),
    );

    await tx.insert(fxConversions).values({
      transactionId: header.id,
      fromCurrency: b.paid.currency,
      toCurrency: b.itemPrice.currency,
      paidAmount: b.paid.amount,
      receivedAmount: b.itemPrice.amount,
      quotedRateNum: b.customerQuote.rate.num,
      quotedRateDen: b.customerQuote.rate.den,
      quoteDirection: `${b.customerQuote.base}->${b.customerQuote.quote}`,
      quoteSource: b.customerQuote.source,
      quotedAt: b.customerQuote.quotedAt,
      referenceRateNum: b.referenceQuote.rate.num,
      referenceRateDen: b.referenceQuote.rate.den,
      referenceSource: b.referenceQuote.source,
      referenceQuotedAt: b.referenceQuote.quotedAt,
      roundingMode: b.roundingMode,
    });

    return header.id;
  });
}

/**
 * Derives an account's balance (`debits - credits`) in its own `Money` currency.
 * Positive is the normal side for asset/expense; negative for liability/equity/revenue.
 */
export async function balanceOf(db: Db, accountId: string, asOf?: Date): Promise<Money> {
  const [account] = await db
    .select({ currency: accounts.currency })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account) {
    throw new Error(`Account not found: ${accountId}`);
  }
  const currency = assertCurrency(account.currency);
  const asOfFilter = asOf ? sql`and ${transactions.valueAt} <= ${asOf}` : sql``;
  const [row] = await db
    .execute<{ balance: string }>(sql`
      select coalesce(sum(case ${entries.direction} when 'debit' then ${entries.amount} else -${entries.amount} end), 0) as balance
        from ${entries} join ${transactions} on ${eq(transactions.id, entries.transactionId)}
       where ${eq(entries.accountId, accountId)} ${asOfFilter}`)
    .then((r) => r.rows);
  return Money.fromMinor(BigInt(row.balance), currency);
}

/**
 * Returns `SUM(debits - credits)` grouped by currency across the entire ledger (or one transaction).
 * In a valid double-entry multi-currency ledger, every currency maps to `0n`.
 */
export async function netByCurrency(db: Db, transactionId?: string): Promise<Map<CurrencyCode, bigint>> {
  const filter = transactionId ? sql`where ${entries.transactionId} = ${transactionId}` : sql``;
  const rows = await db
    .execute<{ currency: string; net: string }>(sql`
      select ${entries.currency} as currency,
             coalesce(sum(case ${entries.direction} when 'debit' then ${entries.amount} else -${entries.amount} end), 0) as net
        from ${entries}
        ${filter}
       group by ${entries.currency}`)
    .then((r) => r.rows);

  const result = new Map<CurrencyCode, bigint>();
  for (const row of rows) {
    result.set(assertCurrency(row.currency), BigInt(row.net));
  }
  return result;
}

const GENESIS_HASH = '0'.repeat(64);
const sha256Hex = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex');

export type ChainBreakReason = 'missing_seal' | 'sequence_gap' | 'prev_hash_mismatch' | 'hash_mismatch';

export type ChainVerificationResult =
  | { ok: true; checked: number; tipHash: string | null }
  | {
      ok: false;
      checked: number;
      brokenAt: {
        transactionId: string;
        chainSeq: bigint | null;
        reason: ChainBreakReason;
        expectedHash?: string;
        actualHash?: string | null;
      };
    };

export async function verifyTransactionChain(db: Db): Promise<ChainVerificationResult> {
  const txRows = await db
    .execute<{
      id: string;
      description: string;
      value_at_iso: string;
      booked_at_iso: string;
      reverses_transaction_id: string | null;
      chain_seq: string | null;
      prev_hash: string | null;
      hash: string | null;
    }>(sql`
      select id,
             description,
             to_char(value_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as value_at_iso,
             to_char(booked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as booked_at_iso,
             reverses_transaction_id,
             chain_seq,
             prev_hash,
             hash
        from transactions
       order by chain_seq asc nulls last, booked_at asc, id asc`)
    .then((r) => r.rows);

  const entryRows = await db
    .execute<{ transaction_id: string; account_id: string; currency: string; direction: string; amount: string }>(sql`
      select transaction_id, account_id, currency, direction, amount
        from entries
       order by id asc`)
    .then((r) => r.rows);

  const entriesByTx = new Map<string, string[]>();
  for (const e of entryRows) {
    let list = entriesByTx.get(e.transaction_id);
    if (!list) {
      list = [];
      entriesByTx.set(e.transaction_id, list);
    }
    list.push(`${e.account_id}:${e.currency}:${e.direction}:${e.amount}`);
  }

  let expectedSeq = 1n;
  let expectedPrevHash = GENESIS_HASH;
  let checked = 0;

  for (const row of txRows) {
    if (row.chain_seq === null || row.prev_hash === null || row.hash === null) {
      return {
        ok: false,
        checked,
        brokenAt: {
          transactionId: row.id,
          chainSeq: row.chain_seq !== null ? BigInt(row.chain_seq) : null,
          reason: 'missing_seal',
          actualHash: row.hash,
        },
      };
    }

    const seq = BigInt(row.chain_seq);
    if (seq !== expectedSeq) {
      return { ok: false, checked, brokenAt: { transactionId: row.id, chainSeq: seq, reason: 'sequence_gap' } };
    }

    if (row.prev_hash !== expectedPrevHash) {
      return {
        ok: false,
        checked,
        brokenAt: {
          transactionId: row.id,
          chainSeq: seq,
          reason: 'prev_hash_mismatch',
          expectedHash: expectedPrevHash,
          actualHash: row.prev_hash,
        },
      };
    }

    const descHash = sha256Hex(row.description);
    const entriesStr = (entriesByTx.get(row.id) ?? []).join(',');
    const payload = [
      expectedPrevHash,
      seq.toString(),
      row.id,
      descHash,
      row.value_at_iso,
      row.booked_at_iso,
      row.reverses_transaction_id ?? '',
      entriesStr,
    ].join('|');

    const expectedHash = sha256Hex(payload);
    if (row.hash !== expectedHash) {
      return {
        ok: false,
        checked,
        brokenAt: {
          transactionId: row.id,
          chainSeq: seq,
          reason: 'hash_mismatch',
          expectedHash,
          actualHash: row.hash,
        },
      };
    }

    expectedSeq = seq + 1n;
    expectedPrevHash = expectedHash;
    checked++;
  }

  return { ok: true, checked, tipHash: checked === 0 ? null : expectedPrevHash };
}

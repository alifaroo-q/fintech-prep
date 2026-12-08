import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const accountType = pgEnum('account_type', ['asset', 'liability', 'equity', 'revenue', 'expense']);
export const direction = pgEnum('direction', ['debit', 'credit']);

// Controlled currency registry inside PostgreSQL: arbitrary currency codes are rejected at the FK boundary.
export const currencies = pgTable(
  'currencies',
  {
    code: text().primaryKey(),
    name: text().notNull(),
    exponent: smallint().notNull(),
  },
  (t) => [check('currencies_exponent_range', sql`${t.exponent} >= 0 AND ${t.exponent} <= 6`)],
);

// Each account is denominated in a single immutable ISO 4217 currency.
// No balance column: balance is always derived from SUM(entries).
export const accounts = pgTable(
  'accounts',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    code: text().notNull().unique(),
    name: text().notNull(),
    type: accountType().notNull(),
    currency: text()
      .notNull()
      .references(() => currencies.code),
  },
  (t) => [unique('accounts_id_currency_unique').on(t.id, t.currency)],
);

// Both time axes live on the header: every entry of a transaction shares them.
export const transactions = pgTable('transactions', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  description: text().notNull(),
  valueAt: timestamp('value_at', { withTimezone: true }).notNull(),
  bookedAt: timestamp('booked_at', { withTimezone: true }).notNull().defaultNow(),
  reversesTransactionId: uuid('reverses_transaction_id').unique().references((): any => transactions.id),
  chainSeq: bigint('chain_seq', { mode: 'bigint' }).unique(),
  prevHash: text('prev_hash'),
  hash: text('hash'),
});

export const entries = pgTable(
  'entries',
  {
    id: bigint({ mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => transactions.id),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    currency: text()
      .notNull()
      .references(() => currencies.code),
    direction: direction().notNull(),
    // Integer minor units in `currency`; sign lives in `direction`, so amount is always positive.
    amount: bigint({ mode: 'bigint' }).notNull(),
  },
  (t) => [
    check('entries_amount_positive', sql`${t.amount} > 0`),
    foreignKey({
      columns: [t.accountId, t.currency],
      foreignColumns: [accounts.id, accounts.currency],
      name: 'entries_account_currency_fk',
    }),
    index('entries_transaction_id_idx').on(t.transactionId),
    index('entries_account_id_idx').on(t.accountId),
    index('entries_transaction_currency_idx').on(t.transactionId, t.currency),
  ],
);

// Audit metadata for cross-currency conversions: stores the directional customer quote,
// the reference rate + source + timestamp, and the rounding strategy chosen for the flow.
// The transactional rate is NOT stored here; it falls out of the booked ledger amounts.
export const fxConversions = pgTable(
  'fx_conversions',
  {
    transactionId: uuid('transaction_id')
      .primaryKey()
      .references(() => transactions.id),
    fromCurrency: text('from_currency')
      .notNull()
      .references(() => currencies.code),
    toCurrency: text('to_currency')
      .notNull()
      .references(() => currencies.code),
    paidAmount: bigint('paid_amount', { mode: 'bigint' }).notNull(),
    receivedAmount: bigint('received_amount', { mode: 'bigint' }).notNull(),
    quotedRateNum: bigint('quoted_rate_num', { mode: 'bigint' }).notNull(),
    quotedRateDen: bigint('quoted_rate_den', { mode: 'bigint' }).notNull(),
    quoteDirection: text('quote_direction').notNull(),
    quoteSource: text('quote_source').notNull(),
    quotedAt: timestamp('quoted_at', { withTimezone: true }).notNull(),
    referenceRateNum: bigint('reference_rate_num', { mode: 'bigint' }).notNull(),
    referenceRateDen: bigint('reference_rate_den', { mode: 'bigint' }).notNull(),
    referenceSource: text('reference_source').notNull(),
    referenceQuotedAt: timestamp('reference_quoted_at', { withTimezone: true }).notNull(),
    roundingMode: text('rounding_mode').notNull(),
  },
  (t) => [
    check('fx_conversions_positive_amounts', sql`${t.paidAmount} > 0 AND ${t.receivedAmount} > 0`),
    check(
      'fx_conversions_positive_rates',
      sql`${t.quotedRateNum} > 0 AND ${t.quotedRateDen} > 0 AND ${t.referenceRateNum} > 0 AND ${t.referenceRateDen} > 0`,
    ),
    check('fx_conversions_distinct_currencies', sql`${t.fromCurrency} <> ${t.toCurrency}`),
  ],
);

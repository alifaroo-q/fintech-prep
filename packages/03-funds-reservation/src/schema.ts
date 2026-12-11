import { sql } from 'drizzle-orm';
import { bigint, check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { accounts, transactions } from '../../01-immutable-double-entry-core/src/schema.ts';

export const reservations = pgTable('reservations', {
  id: uuid().primaryKey().default(sql`uuidv7()`),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  amount: bigint({ mode: 'bigint' }).notNull(),
  status: text({ enum: ['active', 'released', 'expired', 'settled'] }).notNull().default('active'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  captureTransactionId: uuid('capture_transaction_id').references(() => transactions.id),
}, (t) => [
  check('reservations_amount_positive', sql`${t.amount} > 0`),
  index('reservations_active_account').on(t.accountId).where(sql`${t.status} = 'active'`),
]);

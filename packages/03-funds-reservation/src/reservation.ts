import { eq, sql } from 'drizzle-orm';
import { accounts } from '../../01-immutable-double-entry-core/src/schema.ts';
import { balanceOf, postTransaction, type Db } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { reservations } from './schema.ts';

export class ReservationError extends Error {}

// All operations that can change a customer's ledger total or holds MUST take
// this same lock first, and use READ COMMITTED. Direct module 01 postings bypass
// this protocol; they must not be used for customer accounts in a live system.
async function lockCustomer(tx: Db, accountId: string) {
  // Validate known domain errors before the definer function; it still checks
  // the type while taking the lock and remains the authoritative guard.
  const [customer] = await tx.select({ type: accounts.type }).from(accounts).where(eq(accounts.id, accountId));
  if (!customer || customer.type !== 'liability') throw new ReservationError('customer must be a liability account');
  // SECURITY DEFINER takes the row lock without granting UPDATE on accounts.
  await tx.execute(sql`select lock_reservation_customer(${accountId}::uuid)`);
}
async function requireType(tx: Db, id: string, type: 'liability' | 'expense', customerId: string) {
  const [account] = await tx.select().from(accounts).where(eq(accounts.id, id));
  if (!account || account.type !== type || id === customerId) throw new ReservationError(`invalid ${type} counter-account`);
}
function positive(amount: bigint) {
  if (amount <= 0n) throw new ReservationError('amount must be positive');
}
async function reserved(tx: Db, accountId: string): Promise<bigint> {
  const result = await tx.execute<{ amount: string }>(sql`select coalesce(sum(amount), 0) as amount from reservations where account_id = ${accountId} and status = 'active'`);
  return BigInt(result.rows[0].amount);
}
// Liability balances are the inverse of module 01's debit-minus-credit convention.
async function snapshot(tx: Db, id: string) {
  const total = -(await balanceOf(tx, id));
  const held = await reserved(tx, id);
  return { total, reserved: held, available: total - held };
}
export async function balances(db: Db, accountId: string) {
  return db.transaction(async tx => {
    await lockCustomer(tx, accountId);
    return snapshot(tx, accountId);
  }, { isolationLevel: 'read committed' });
}
export async function reserve(db: Db, input: { accountId: string; amount: bigint; expiresAt?: Date }) {
  positive(input.amount);
  return db.transaction(async tx => {
    await lockCustomer(tx, input.accountId);
    if (input.expiresAt && input.expiresAt <= new Date()) throw new ReservationError('expiry must be in the future');
    const { available } = await snapshot(tx, input.accountId);
    if (available < input.amount) throw new ReservationError('insufficient available funds');
    const [hold] = await tx.insert(reservations).values(input).returning();
    return hold;
  }, { isolationLevel: 'read committed' });
}
// Find the account, then acquire the account lock before rereading the hold.
// account_id is immutable by application convention. No reservation-first locks.
async function lockedHold(tx: Db, id: string) {
  const [initial] = await tx.select().from(reservations).where(eq(reservations.id, id));
  if (!initial) throw new ReservationError('reservation not found');
  await lockCustomer(tx, initial.accountId);
  const [hold] = await tx.select().from(reservations).where(eq(reservations.id, id));
  if (!hold || hold.accountId !== initial.accountId) throw new Error('reservation account changed');
  return hold;
}
export async function release(db: Db, id: string, reason: 'void' | 'expiry' = 'void') {
  return db.transaction(async tx => {
    const hold = await lockedHold(tx, id);
    if (hold.status !== 'active') throw new Error('reservation is not active');
    if (reason === 'expiry' && (!hold.expiresAt || hold.expiresAt > new Date())) throw new Error('reservation not due');
    const [updated] = await tx.update(reservations).set({ status: reason === 'void' ? 'released' : 'expired', resolvedAt: new Date() }).where(eq(reservations.id, id)).returning();
    return updated;
  }, { isolationLevel: 'read committed' });
}
// One final capture, including a late capture after void/expiry, is booked as
// received. It may consume money backing other holds or create an overdraft.
export async function settle(db: Db, input: { reservationId: string; amount: bigint; clearingAccountId: string; valueAt: Date }) {
  positive(input.amount);
  return db.transaction(async tx => {
    const hold = await lockedHold(tx, input.reservationId);
    if (hold.status === 'settled') throw new ReservationError('reservation already settled');
    await requireType(tx, input.clearingAccountId, 'liability', hold.accountId);
    const transactionId = await postTransaction(tx, {
      description: `card capture for reservation ${hold.id}`, valueAt: input.valueAt,
      legs: [
        { accountId: hold.accountId, direction: 'debit', amount: input.amount },
        { accountId: input.clearingAccountId, direction: 'credit', amount: input.amount },
      ],
    });
    await tx.update(reservations).set({ status: 'settled', resolvedAt: new Date(), captureTransactionId: transactionId }).where(eq(reservations.id, hold.id));
    return transactionId;
  }, { isolationLevel: 'read committed' });
}
export async function writeOff(db: Db, input: { accountId: string; expenseAccountId: string; amount: bigint; valueAt: Date }) {
  positive(input.amount);
  return db.transaction(async tx => {
    await lockCustomer(tx, input.accountId);
    await requireType(tx, input.expenseAccountId, 'expense', input.accountId);
    const total = -(await balanceOf(tx, input.accountId));
    if (total >= 0n || input.amount > -total) throw new Error('write-off exceeds overdraft');
    return postTransaction(tx, { description: 'overdraft write-off', valueAt: input.valueAt, legs: [
      { accountId: input.expenseAccountId, direction: 'debit', amount: input.amount },
      { accountId: input.accountId, direction: 'credit', amount: input.amount },
    ] });
  }, { isolationLevel: 'read committed' });
}

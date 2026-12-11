import { sql } from 'drizzle-orm';
import type { Db } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { reserve, settle, ReservationError } from '../../03-funds-reservation/src/reservation.ts';

export type Operation = 'reserve' | 'settle';
export type Response = { status: number; body: Record<string, unknown> };
class ValidationError extends Error {}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function id(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new ValidationError('expected UUID');
  return value;
}
function amount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || value.length > 19 || BigInt(value) > 9223372036854775807n) throw new ValidationError('amount must be a positive bigint decimal string');
  return BigInt(value);
}
function date(value: unknown): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) throw new ValidationError('expected UTC timestamp');
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw new ValidationError('invalid timestamp');
  return d;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('expected JSON object');
  return value as Record<string, unknown>;
}

// callerId must come from authentication, never an untrusted request header.
export async function endpoint(db: Db, callerId: string, operation: Operation, key: string, payload: unknown): Promise<Response> {
  if (!callerId || !key || key.length > 255) return { status: 400, body: { error: 'caller and idempotency key required' } };
  return db.transaction(async tx => {
    const claim = await tx.execute(sql`insert into idempotency_results (caller_id, operation, idempotency_key)
      values (${callerId}, ${operation}, ${key}) on conflict do nothing returning caller_id`);
    if (!claim.rows.length) {
      // READ COMMITTED gives this statement a fresh snapshot after the conflicting
      // transaction finishes. A rollback lets this request acquire the claim instead.
      const result = await tx.execute<{ status: number; body: Record<string, unknown> }>(sql`select status, body from idempotency_results where caller_id = ${callerId} and operation = ${operation} and idempotency_key = ${key}`);
      if (!result.rows[0]) throw new Error('idempotency result missing');
      return result.rows[0];
    }
    let response: Response;
    try {
      const p = object(payload);
      if (operation === 'reserve') {
        const hold = await reserve(tx, { accountId: id(p.accountId), amount: amount(p.amount), expiresAt: p.expiresAt == null ? undefined : date(p.expiresAt) });
        response = { status: 201, body: { reservationId: hold.id, amount: hold.amount.toString(), status: hold.status } };
      } else {
        const transactionId = await settle(tx, { reservationId: id(p.reservationId), amount: amount(p.amount), clearingAccountId: id(p.clearingAccountId), valueAt: date(p.valueAt) });
        response = { status: 201, body: { transactionId } };
      }
    } catch (err) {
      // Module 03 rolls back its savepoint before propagating domain errors.
      // Unexpected DB/network errors abort the entire outer transaction instead.
      if (!(err instanceof ValidationError || err instanceof ReservationError)) throw err;
      response = { status: 422, body: { error: err.message } };
    }
    await tx.execute(sql`update idempotency_results set status = ${response.status}, body = ${JSON.stringify(response.body)}::jsonb where caller_id = ${callerId} and operation = ${operation} and idempotency_key = ${key}`);
    return response;
  }, { isolationLevel: 'read committed' });
}

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { accounts } from '../../01-immutable-double-entry-core/src/schema.ts';
import { postTransaction } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { release } from '../../03-funds-reservation/src/reservation.ts';
import { createApi } from '../src/http.ts';
import { endpoint } from '../src/endpoints.ts';
import { appDatabaseUrl, DATABASE_URL } from './db.ts';

const pool = new Pool({ connectionString: DATABASE_URL, max: 15 });
const db = drizzle({ client: pool });
// Test authentication only; production must verify credentials.
const server = createApi(db, async req => typeof req.headers.authorization === 'string' ? req.headers.authorization : null);
let base: string;
beforeAll(async () => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); const a = server.address(); if (!a || typeof a === 'string') throw new Error('no address'); base = `http://127.0.0.1:${a.port}`; });
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); await pool.end(); });
async function fixture() {
  const suffix = randomUUID();
  const [cash, customer, clearing] = await db.insert(accounts).values([
    { code: `cash-${suffix}`, name: 'Cash', type: 'asset' },
    { code: `customer-${suffix}`, name: 'Customer', type: 'liability' },
    { code: `clearing-${suffix}`, name: 'Clearing', type: 'liability' },
  ]).returning();
  await postTransaction(db, { description: 'deposit', valueAt: new Date(), legs: [
    { accountId: cash.id, direction: 'debit', amount: 1000n }, { accountId: customer.id, direction: 'credit', amount: 1000n },
  ] });
  return { customer: customer.id, clearing: clearing.id };
}
async function send(op: 'reserve' | 'settle', key: string, body: unknown, caller = 'alice') {
  const res = await fetch(`${base}/${op}`, { method: 'POST', headers: { authorization: caller, 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, string> };
}
// Snapshot all relevant durable effects, not just the response. Use serial tests.
async function effects() {
  const result = await pool.query(`select
    (select jsonb_agg(to_jsonb(r) order by id) from reservations r) reservations,
    (select jsonb_agg(to_jsonb(t) order by id) from transactions t) transactions,
    (select jsonb_agg(to_jsonb(e) order by id) from entries e) entries,
    (select jsonb_agg(to_jsonb(i) order by caller_id, operation, idempotency_key) from idempotency_results i) requests`);
  return result.rows[0];
}
async function twice(op: 'reserve' | 'settle', key: string, body: unknown, caller = 'alice') {
  const first = await send(op, key, body, caller);
  const before = await effects();
  expect(await send(op, key, body, caller)).toEqual(first);
  expect(await effects()).toEqual(before);
  return first;
}

test('repeat each reserve and settle; retry after release returns original result, not a new hold', async () => {
  const a = await fixture();
  const request = { accountId: a.customer, amount: '300' };
  const h = await twice('reserve', randomUUID(), request);
  expect(h.status).toBe(201);
  const capture = await twice('settle', randomUUID(), { reservationId: h.body.reservationId, clearingAccountId: a.clearing, amount: '200', valueAt: new Date().toISOString() });
  expect(capture.status).toBe(201);
  const key = randomUUID();
  const voided = await twice('reserve', key, request);
  await release(db, voided.body.reservationId);
  const snapshot = await effects();
  expect(await send('reserve', key, request)).toEqual(voided);
  expect(await effects()).toEqual(snapshot);
});

test('simultaneous duplicates wait for the winner and create one hold and capture', async () => {
  const a = await fixture();
  const key = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select id from accounts where id = $1 for update', [a.customer]);
    const calls = Promise.all([send('reserve', key, { accountId: a.customer, amount: '100' }), send('reserve', key, { accountId: a.customer, amount: '100' })]);
    const deadline = Date.now() + 5000;
    let waiting = 0;
    do {
      const r = await pool.query("select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and (query ilike '%idempotency_results%' or query ilike '%lock_reservation_customer%')");
      waiting = r.rows[0].n;
      if (waiting < 2) await new Promise(r => setTimeout(r, 20));
    } while (waiting < 2 && Date.now() < deadline);
    expect(waiting).toBeGreaterThanOrEqual(2);
    await client.query('commit');
    const [one, two] = await calls;
    expect(one.status).toBe(201); expect(two).toEqual(one);
    const holds = await pool.query('select * from reservations where account_id = $1', [a.customer]);
    expect(holds.rowCount).toBe(1);
    const body = { reservationId: one.body.reservationId, amount: '90', clearingAccountId: a.clearing, valueAt: new Date().toISOString() };
    const settleKey = randomUUID();
    const [s1, s2] = await Promise.all([send('settle', settleKey, body), send('settle', settleKey, body)]);
    expect(s1.status).toBe(201); expect(s2).toEqual(s1);
    const postings = await pool.query('select count(*)::int n from entries where transaction_id = $1', [s1.body.transactionId]);
    expect(postings.rows[0].n).toBe(2);
  } finally { await client.query('rollback'); client.release(); }
}, 15000);

test('validation is replayed; a different payload needs a new key; caller and operation scope keys', async () => {
  const a = await fixture(); const key = randomUUID();
  const bad = await twice('reserve', key, { accountId: a.customer, amount: '0' });
  expect(bad.status).toBe(422);
  expect(await send('reserve', key, { accountId: a.customer, amount: '20' })).toEqual(bad);
  expect((await twice('reserve', randomUUID(), { accountId: a.customer, amount: '20' })).status).toBe(201);
  expect((await twice('reserve', key, { accountId: a.customer, amount: '20' }, 'bob')).status).toBe(201);
  expect((await twice('settle', key, {})).status).toBe(422);
  const insufficient = await twice('reserve', randomUUID(), { accountId: a.customer, amount: '999999' });
  expect(insufficient).toEqual({ status: 422, body: { error: 'insufficient available funds' } });
});

test('a lost response after commit is recovered; an aborted claim can be retried', async () => {
  const a = await fixture(); const key = randomUUID(); const request = { accountId: a.customer, amount: '150' };
  // Simulate a transport timeout after the server committed: discard its response.
  await send('reserve', key, request);
  const snapshot = await effects();
  expect((await send('reserve', key, request)).status).toBe(201);
  expect(await effects()).toEqual(snapshot);
  const abortedKey = randomUUID();
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('insert into idempotency_results(caller_id, operation, idempotency_key) values ($1,$2,$3)', ['alice', 'reserve', abortedKey]);
    const retry = send('reserve', abortedKey, request);
    await c.query('rollback');
    expect((await retry).status).toBe(201);
  } finally { c.release(); }
});

test('unexpected database failure rolls back the claim and hold, allowing the same key to retry', async () => {
  const a = await fixture(); const key = randomUUID();
  const request = { accountId: a.customer, amount: '75' };
  await pool.query(`create function test_fail_reservation() returns trigger language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
  await pool.query(`create trigger test_fail after insert on reservations for each row execute function test_fail_reservation()`);
  try {
    expect((await send('reserve', key, request)).status).toBe(503);
    expect((await pool.query('select * from reservations where account_id = $1', [a.customer])).rowCount).toBe(0);
    expect((await pool.query('select * from idempotency_results where idempotency_key = $1', [key])).rowCount).toBe(0);
  } finally {
    await pool.query('drop trigger test_fail on reservations; drop function test_fail_reservation()');
  }
  expect((await twice('reserve', key, request)).status).toBe(201);
});

test('failure storing the response rolls back an already-written capture and its claim', async () => {
  const a = await fixture();
  const hold = await send('reserve', randomUUID(), { accountId: a.customer, amount: '100' });
  const key = randomUUID();
  const request = { reservationId: hold.body.reservationId, clearingAccountId: a.clearing, amount: '90', valueAt: new Date().toISOString() };
  const before = await effects();
  await pool.query(`create function test_fail_response() returns trigger language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
  await pool.query('create trigger test_fail_response before update on idempotency_results for each row execute function test_fail_response()');
  try {
    expect((await send('settle', key, request)).status).toBe(503);
    expect(await effects()).toEqual(before);
  } finally {
    await pool.query('drop trigger test_fail_response on idempotency_results; drop function test_fail_response()');
  }
  expect((await twice('settle', key, request)).status).toBe(201);
});

test('restricted application role can claim and store a result; incomplete claims cannot commit', async () => {
  const a = await fixture();
  const appPool = new Pool({ connectionString: appDatabaseUrl() });
  try {
    const response = await endpoint(drizzle({ client: appPool }), 'app', 'reserve', randomUUID(), { accountId: a.customer, amount: '10' });
    expect(response.status).toBe(201);
    await expect(appPool.query("insert into idempotency_results(caller_id, operation, idempotency_key) values ('app', 'reserve', 'incomplete')")).rejects.toMatchObject({ code: 'P0001' });
  } finally { await appPool.end(); }
});

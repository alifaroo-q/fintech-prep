import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, expect, test } from 'vitest';
import { accounts } from '../../01-immutable-double-entry-core/src/schema.ts';
import { postTransaction } from '../../01-immutable-double-entry-core/src/ledger.ts';
import { balances } from '../../03-funds-reservation/src/reservation.ts';
import { decideReview, driveOne, requestWithdrawal, runDriver } from '../src/withdrawal.ts';
import { DATABASE_URL } from './db.ts';

const pool = new Pool({ connectionString: DATABASE_URL });
const bank = new Pool({ connectionString: DATABASE_URL });
const db = drizzle({ client: pool });
afterAll(async () => { await pool.end(); await bank.end(); });
async function fixture(compliance: 'approve' | 'reject' | 'manual' = 'approve', outcome: 'settled' | 'rejected' = 'settled', amount = 400n) {
  const id = randomUUID();
  const [cash, customer, clearing] = await db.insert(accounts).values([
    { code: `cash-${id}`, name: 'Cash', type: 'asset' },
    { code: `customer-${id}`, name: 'Customer', type: 'liability' },
    { code: `clearing-${id}`, name: 'Bank payable', type: 'liability' },
  ]).returning();
  await postTransaction(db, { description: 'deposit', valueAt: new Date(), legs: [
    { accountId: cash.id, direction: 'debit', amount: 1000n }, { accountId: customer.id, direction: 'credit', amount: 1000n },
  ] });
  const input = { id, accountId: customer.id, clearingAccountId: clearing.id, amount, destination: `bank-destination-${id}`, compliance, bank: outcome };
  await requestWithdrawal(db, input);
  return input;
}
async function state(id: string) { return (await pool.query('select * from withdrawals where id=$1', [id])).rows[0]; }
async function drain() { while (await driveOne(db, bank)) { /* one committed transition per iteration */ } }
async function assertTerminal(input: Awaited<ReturnType<typeof fixture>>, terminal: 'settled' | 'released', payouts: number) {
  const r = await state(input.id);
  expect(r.state).toBe(terminal);
  expect((await pool.query("select * from withdrawal_transitions where withdrawal_id=$1 and to_state in ('settled','released')", [input.id])).rowCount).toBe(1);
  const p = await bank.query('select * from mock_bank_payouts where withdrawal_id=$1', [input.id]);
  expect(p.rowCount).toBe(payouts);
  if (payouts) expect(p.rows[0].destination).toBe(input.destination);
  const hold = (await pool.query('select * from reservations where id=$1', [r.reservation_id])).rows[0];
  expect(hold.status).toBe(terminal);
  expect(Boolean(hold.capture_transaction_id)).toBe(terminal === 'settled');
  expect(await balances(db, input.accountId)).toEqual({ total: terminal === 'settled' ? 600n : 1000n, reserved: 0n, available: terminal === 'settled' ? 600n : 1000n });
}
async function killWorker(point = 'commit', ...args: string[]) {
  const child = spawn(process.execPath, ['test/crash-worker.ts', point, ...args], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`worker timeout: ${stderr}`)); }, 10000);
    child.stdout.on('data', data => { if (String(data).includes('READY')) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`worker exited ${code}/${signal}: ${stderr}`)); });
  });
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  const [, signal] = await exited;
  expect(signal).toBe('SIGKILL');
}

test('kill and restart after every committed step and after bank accepts before local commit', async () => {
  const input = await fixture();
  await killWorker('before'); // reservation and transition are both uncommitted
  expect((await state(input.id)).state).toBe('requested');
  expect((await balances(db, input.accountId)).reserved).toBe(0n);
  await killWorker(); expect((await state(input.id)).state).toBe('reserved');
  await killWorker(); expect((await state(input.id)).state).toBe('approved');
  await killWorker('bank'); // bank committed, local transaction rolled back on process death
  expect((await state(input.id)).state).toBe('approved');
  expect((await bank.query('select * from mock_bank_payouts where withdrawal_id=$1', [input.id])).rowCount).toBe(1);
  await killWorker(); expect((await state(input.id)).state).toBe('payout_submitted');
  await killWorker(); expect((await state(input.id)).state).toBe('settled');
  await drain();
  await assertTerminal(input, 'settled', 1);
}, 60000);

test.each(['approve', 'reject'] as const)('manual review holds funds until %s decision and resumes after crashes', async decision => {
  const input = await fixture('manual');
  await killWorker(); await killWorker();
  expect((await state(input.id)).state).toBe('manual_review');
  expect((await balances(db, input.accountId)).reserved).toBe(400n);
  expect(await driveOne(db, bank)).toBeNull();
  await killWorker('review', input.id, decision);
  await expect(decideReview(db, input.id, decision)).rejects.toThrow('not awaiting review');
  while (!['released', 'settled'].includes((await state(input.id)).state)) await killWorker();
  await drain();
  await assertTerminal(input, decision === 'approve' ? 'settled' : 'released', decision === 'approve' ? 1 : 0);
}, 60000);

test.each([['reject', 'settled', 0], ['approve', 'rejected', 1]] as const)('rejection at compliance or bank compensates the hold', async (compliance, outcome, count) => {
  const input = await fixture(compliance, outcome);
  // Restart after each transition, including the terminal one.
  if (outcome === 'rejected') {
    await killWorker(); await killWorker(); await killWorker('bank');
    expect((await state(input.id)).state).toBe('approved');
  }
  while (!['released', 'settled'].includes((await state(input.id)).state)) await killWorker();
  await drain();
  await assertTerminal(input, 'released', count);
}, 60000);

test('insufficient funds terminate without creating a reservation or bank payout', async () => {
  const input = await fixture('approve', 'settled', 2000n);
  await killWorker();
  const r = await state(input.id);
  expect(r.state).toBe('released'); expect(r.reservation_id).toBeNull();
  expect((await balances(db, input.accountId)).reserved).toBe(0n);
  expect((await bank.query('select * from mock_bank_payouts where withdrawal_id=$1', [input.id])).rowCount).toBe(0);
});

test('independent poller picks up a flow created after it starts', async () => {
  const controller = new AbortController();
  const errors: unknown[] = [];
  const worker = runDriver(db, bank, { signal: controller.signal, idleMs: 10, onError: error => errors.push(error) });
  try {
    const input = await fixture();
    const deadline = Date.now() + 10000;
    while ((await state(input.id)).state !== 'settled' && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    await assertTerminal(input, 'settled', 1);
    expect(errors).toEqual([]);
  } finally { controller.abort(); await worker; }
});

test('concurrent workers skip a locked flow and retrying request is stable', async () => {
  const a = await fixture(); const b = await fixture();
  await requestWithdrawal(db, a);
  await expect(requestWithdrawal(db, { ...a, amount: 401n })).rejects.toThrow('different request');
  const client = await pool.connect();
  try {
    await client.query('begin'); await client.query('select id from withdrawals where id=$1 for update', [a.id]);
    expect((await driveOne(db, bank))?.id).toBe(b.id);
    expect((await state(a.id)).state).toBe('requested');
    await client.query('commit');
  } finally { client.release(); }
  await Promise.all(Array.from({ length: 8 }, () => drain()));
  await assertTerminal(a, 'settled', 1); await assertTerminal(b, 'settled', 1);
}, 60000);

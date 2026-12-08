import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { entries, transactions } from './schema.ts';

export type Db = NodePgDatabase;

export type Leg = { accountId: string; direction: 'debit' | 'credit'; amount: bigint };

// Deliberately no balance check here: the database is the single enforcer, and the
// tests prove it by sending unbalanced postings straight through this function.
export async function postTransaction(
  db: Db,
  input: { description: string; valueAt: Date; legs: Leg[] },
): Promise<string> {
  return db.transaction(async (tx) => {
    const [header] = await tx
      .insert(transactions)
      .values({ description: input.description, valueAt: input.valueAt })
      .returning({ id: transactions.id });
    await tx.insert(entries).values(input.legs.map((leg) => ({ ...leg, transactionId: header.id })));
    return header.id;
  });
}

// Debits minus credits. Positive is the normal side for asset/expense accounts;
// liability/equity/revenue accounts normally read negative.
export async function balanceOf(db: Db, accountId: string, asOf?: Date): Promise<bigint> {
  const asOfFilter = asOf ? sql`and ${transactions.valueAt} <= ${asOf}` : sql``;
  const [row] = await db.execute<{ balance: string }>(sql`
    select coalesce(sum(case ${entries.direction} when 'debit' then ${entries.amount} else -${entries.amount} end), 0) as balance
      from ${entries} join ${transactions} on ${eq(transactions.id, entries.transactionId)}
     where ${eq(entries.accountId, accountId)} ${asOfFilter}`).then((r) => r.rows);
  return BigInt(row.balance);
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

// Post-factum verifier: walks the hash chain in sequence order and recomputes each
// transaction's SHA-256 over its header + entries + previous hash.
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
    .execute<{ transaction_id: string; account_id: string; direction: string; amount: string }>(sql`
      select transaction_id, account_id, direction, amount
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
    list.push(`${e.account_id}:${e.direction}:${e.amount}`);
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

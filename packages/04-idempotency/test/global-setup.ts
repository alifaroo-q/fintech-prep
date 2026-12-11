import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { DATABASE_URL } from './db.ts';

export default async function setup() {
  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    await pool.query('drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public');
    await migrate(drizzle({ client: pool }), { migrationsFolder: '../01-immutable-double-entry-core/drizzle' });
    await pool.query(await readFile('../03-funds-reservation/drizzle/0000_reservations.sql', 'utf8'));
    await pool.query(await readFile('./drizzle/0000_idempotency.sql', 'utf8'));
  } finally { await pool.end(); }
}

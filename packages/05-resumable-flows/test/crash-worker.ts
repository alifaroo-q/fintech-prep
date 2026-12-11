import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { decideReview, driveOne } from '../src/withdrawal.ts';
import { DATABASE_URL } from './db.ts';

const pool = new Pool({ connectionString: DATABASE_URL });
const bank = new Pool({ connectionString: DATABASE_URL });
const waitForKill = async () => {
  process.stdout.write('READY\n');
  await new Promise(() => {});
};
try {
  if (process.argv[2] === 'review') {
    await decideReview(drizzle({ client: pool }), process.argv[3], process.argv[4] as 'approve' | 'reject');
  } else {
    const hooks = process.argv[2] === 'bank' ? { afterBank: waitForKill } : process.argv[2] === 'before' ? { beforeCommit: waitForKill } : {};
    const result = await driveOne(drizzle({ client: pool }), bank, hooks);
    if (!result) throw new Error('no runnable flow');
  }
  await waitForKill(); // after the transaction has committed
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await pool.end();
  await bank.end();
}

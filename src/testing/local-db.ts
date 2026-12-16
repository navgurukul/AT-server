/**
 * A real Postgres for the tests that need one. They are skipped unless TEST_DATABASE_URL is set:
 *
 *   TEST_DATABASE_URL=postgres://postgres:local@127.0.0.1:55471/stub_test npm test
 *
 * The tests delete everything in it, so only a database on this computer is accepted.
 */
import { Pool } from 'pg';

import { createDrizzleClient } from '../database/drizzle.provider';

const url = process.env.TEST_DATABASE_URL;

if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) {
  throw new Error('TEST_DATABASE_URL must be a database on this computer');
}

export const skip = url ? false : 'TEST_DATABASE_URL is not set';

export function localDatabase() {
  const pool = new Pool({ connectionString: url });
  return {
    db: createDrizzleClient(pool),
    reset: async () => {
      await pool.query('TRUNCATE orgs, users, leave_types RESTART IDENTITY CASCADE');
    },
    close: () => pool.end(),
  };
}

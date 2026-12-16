// Applies the SQL files in drizzle/ that a database does not have yet, in name order.
//
//   npm run db:apply              apply them
//   npm run db:apply -- --list    only show which ones are waiting
//
// It reads DATABASE_URL, and records each file it has applied in public.applied_sql_files.
// Files up to 0036 were applied by hand before this script existed and are never run. From 0037
// on, each file runs once, in its own transaction: if one fails, it is undone and nothing after
// it runs. Dev deploys run this before they start the new version.
import 'dotenv/config';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const LAST_FILE_APPLIED_BY_HAND = 36;
const folder = join(dirname(fileURLToPath(import.meta.url)), '..', 'drizzle');
const listOnly = process.argv.includes('--list');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set.');
  process.exit(2);
}

const files = readdirSync(folder)
  .filter((name) => /^\d{4}_.+\.sql$/.test(name))
  .filter((name) => Number(name.slice(0, 4)) > LAST_FILE_APPLIED_BY_HAND)
  .sort();

const url = new URL(process.env.DATABASE_URL);
url.searchParams.delete('sslmode');
const client = new pg.Client({
  connectionString: url.toString(),
  ssl: { rejectUnauthorized: false },
});

await client.connect();
try {
  // Two deploys at once must not apply the same file twice.
  await client.query("SELECT pg_advisory_lock(hashtext('stub.apply-sql'))");
  const { rows: found } = await client.query(
    "SELECT to_regclass('public.applied_sql_files') IS NOT NULL AS exists",
  );
  const applied = new Set();
  if (found[0].exists) {
    const { rows } = await client.query('SELECT name FROM public.applied_sql_files');
    rows.forEach((row) => applied.add(row.name));
  } else if (!listOnly) {
    await client.query(`CREATE TABLE public.applied_sql_files (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  }

  const waiting = files.filter((name) => !applied.has(name));
  if (waiting.length === 0) {
    console.log('The database is up to date.');
  }
  for (const name of waiting) {
    if (listOnly) {
      console.log(`waiting: ${name}`);
      continue;
    }
    await client.query('BEGIN');
    try {
      await client.query(readFileSync(join(folder, name), 'utf8'));
      await client.query('INSERT INTO public.applied_sql_files (name) VALUES ($1)', [name]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`${name} failed and was undone: ${error.message}`);
    }
    console.log(`applied: ${name}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}

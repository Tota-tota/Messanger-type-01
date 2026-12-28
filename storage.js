import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const directory = new URL('./migrations/', import.meta.url);
const migrationFiles = async () => (await readdir(directory)).filter((name) => /^\d+-.+\.sql$/.test(name)).sort();

export async function migrate(pool) {
  const migrations = await migrationFiles();
  await transaction(pool, async (db) => {
    await db.query("SET LOCAL lock_timeout = '8s'");
    await db.query('SELECT pg_advisory_xact_lock(20261228, 7301)');
    await db.query(`
      CREATE TABLE IF NOT EXISTS pulse_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await db.query('SELECT name FROM pulse_migrations');
    const applied = new Set(rows.map(({ name }) => name));
    for (const name of migrations) {
      if (applied.has(name)) continue;
      await db.query(await readFile(new URL(name, directory), 'utf8'));
      await db.query('INSERT INTO pulse_migrations (name) VALUES ($1)', [name]);
    }
  });
}

export async function transaction(pool, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function openStorage(connectionString, { runMigrations = true } = {}) {
  if (!connectionString) throw new Error('DATABASE_URL must point to a persistent PostgreSQL database');
  const pool = new pg.Pool({
    connectionString, max: 8, connectionTimeoutMillis: 10000, statement_timeout: 8000,
  });
  pool.on('error', (error) => console.error('PostgreSQL connection error:', error.code));
  try {
    if (runMigrations) await migrate(pool);
    else {
      const { rows } = await pool.query('SELECT name FROM pulse_migrations');
      const applied = new Set(rows.map(({ name }) => name));
      if ((await migrationFiles()).some((name) => !applied.has(name))) {
        throw new Error('Run the pending Pulse migrations before starting the application');
      }
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  return pool;
}

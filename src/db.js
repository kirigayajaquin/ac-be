import { readFile } from 'node:fs/promises';
import pg from 'pg';

export function cloudDatabase() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL wajib diisi.');
  const url = new URL(process.env.DATABASE_URL);
  for (const option of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert']) {
    url.searchParams.delete(option);
  }
  return new pg.Pool({
    connectionString: url.toString(),
    ssl: {
      rejectUnauthorized: true,
      ...(process.env.DATABASE_CA ? { ca: process.env.DATABASE_CA.replaceAll('\\n', '\n') } : {}),
    },
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
}

export async function initialize(db) {
  const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  if (db.exec) return db.exec(schema);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(schema);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

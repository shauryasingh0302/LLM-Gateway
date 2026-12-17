import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Config } from '../config';

export function makeDb(config: Config) {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  const db = drizzle(pool);
  return { pool, db };
}

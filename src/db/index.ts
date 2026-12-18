import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
  var _drizzleDb: NodePgDatabase<typeof schema> | undefined;
  var _resolvedDataDir: string | undefined;
}

export function isPostgresConfigured(): boolean {
  const explicitMode = (process.env.MICROEMU_STORAGE ?? '').trim().toLowerCase();
  if (explicitMode === 'local' || explicitMode === 'file') {
    return false;
  }
  if (explicitMode === 'postgres' || explicitMode === 'pg') {
    return Boolean(process.env.SQL_HOST && process.env.SQL_DB_NAME);
  }
  return Boolean(process.env.SQL_HOST && process.env.SQL_DB_NAME);
}

export function resolveWritableDataDir(): string {
  if (global._resolvedDataDir) {
    return global._resolvedDataDir;
  }

  const explicitDir = process.env.MICROEMU_DATA_DIR?.trim();
  const candidates = [
    explicitDir,
    isPostgresConfigured() ? '/var/lib/microemu-web' : path.join(process.cwd(), 'data'),
    '/var/lib/microemu-web',
    path.join(os.tmpdir(), 'microemu-web'),
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      global._resolvedDataDir = dir;
      return dir;
    } catch {
      // Directory not writable under current user; try next fallback
    }
  }

  const fallback = path.join(os.tmpdir(), 'microemu-web');
  global._resolvedDataDir = fallback;
  return fallback;
}

export const createPool = (): Pool => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export function getDb(): NodePgDatabase<typeof schema> {
  if (!global._drizzleDb) {
    global._drizzleDb = drizzle(createPool(), { schema });
  }
  return global._drizzleDb;
}

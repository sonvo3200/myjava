import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getDb, isPostgresConfigured, resolveWritableDataDir } from './index.ts';
import { users } from './schema.ts';

interface LocalUserRecord {
  id: number;
  uid: string;
  email: string;
  createdAt: string;
}

let usersLock: Promise<void> = Promise.resolve();

function withUsersLock<T>(task: () => Promise<T>): Promise<T> {
  const next = usersLock.then(task, task);
  usersLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export async function getOrCreateUser(uid: string, email: string) {
  if (!isPostgresConfigured()) {
    return withUsersLock(async () => {
      const storeDir = path.join(resolveWritableDataDir(), 'store');
      const usersFile = path.join(storeDir, 'users.json');
      await fsp.mkdir(storeDir, { recursive: true });

      let map: Record<string, LocalUserRecord> = {};
      try {
        const raw = await fsp.readFile(usersFile, 'utf-8');
        const parsed = JSON.parse(raw) as Record<string, LocalUserRecord>;
        if (parsed && typeof parsed === 'object') {
          map = parsed;
        }
      } catch {
        map = {};
      }

      const existing = map[uid];
      const nextRecord: LocalUserRecord = existing
        ? { ...existing, email }
        : {
            id: Object.keys(map).length + 1,
            uid,
            email,
            createdAt: new Date().toISOString(),
          };
      map[uid] = nextRecord;

      const tmpFile = `${usersFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmpFile, JSON.stringify(map, null, 2), 'utf-8');
      await fsp.rename(tmpFile, usersFile);

      return {
        id: nextRecord.id,
        uid: nextRecord.uid,
        email: nextRecord.email,
        createdAt: new Date(nextRecord.createdAt),
      };
    });
  }

  try {
    const db = getDb();
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Không thể đồng bộ thông tin người dùng.', { cause: error });
  }
}

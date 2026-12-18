import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { getDb, isPostgresConfigured, resolveWritableDataDir } from './index.ts';
import { emulatorSessions, games, rmsFiles } from './schema.ts';

export interface DbMidletDescriptor {
  name: string;
  icon: string;
  className: string;
}

export interface DbStoredGameMeta {
  id: string;
  userUid: string;
  name: string;
  vendor: string;
  version: string;
  mainClass: string;
  fileName: string;
  fileSize: number;
  iconDataUrl: string | null;
  uploadedAt: number;
  classCount: number;
  midlets: DbMidletDescriptor[];
}

export interface DbSessionMeta {
  sessionId: string;
  userUid: string;
  gameId: string;
  gameName: string;
  sessionName: string | null;
  startedAt: number;
  accumulatedRunMs: number;
  activeRunStartedAt: number | null;
  status: 'running' | 'stopped' | 'error';
  lastErrorLog: string | null;
  ownerInstanceId: string | null;
  stoppedAlertSentAt: number | null;
  updatedAtMs: number;
}

export interface DbRmsFileRecord {
  relativePath: string;
  content: Buffer;
  updatedAt: number;
}

export const ALERT_STATE_CLEAN_STOP = 0;
export const ALERT_STATE_PENDING = -2;
export const ALERT_STATE_CLAIMED = -3;

const storeLocks = new Map<string, Promise<void>>();

function withStoreLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = storeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  storeLocks.set(key, tail);
  void tail.finally(() => {
    if (storeLocks.get(key) === tail) {
      storeLocks.delete(key);
    }
  });
  return next;
}

function getLocalStorePaths() {
  const root = path.join(resolveWritableDataDir(), 'store');
  return {
    root,
    gamesDir: path.join(root, 'games'),
    sessionsDir: path.join(root, 'sessions'),
    rmsDir: path.join(root, 'rms'),
  };
}

function safeFileSegment(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Empty identifier');
  }
  if (/^[A-Za-z0-9._-]+$/.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return trimmed;
  }
  return encodeURIComponent(trimmed);
}

function resolveContainedPath(baseDir: string, relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error(`Invalid relative path: ${relativePath}`);
  }
  const baseAbs = path.resolve(baseDir);
  const targetAbs = path.resolve(baseAbs, normalized);
  if (targetAbs !== baseAbs && !targetAbs.startsWith(baseAbs + path.sep)) {
    throw new Error(`Unsafe relative path: ${relativePath}`);
  }
  return targetAbs;
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmpPath, data);
  await fsp.rename(tmpPath, filePath);
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function ensureLocalStoreDirs(): Promise<ReturnType<typeof getLocalStorePaths>> {
  const dirs = getLocalStorePaths();
  await Promise.all([
    fsp.mkdir(dirs.gamesDir, { recursive: true }),
    fsp.mkdir(dirs.sessionsDir, { recursive: true }),
    fsp.mkdir(dirs.rmsDir, { recursive: true }),
  ]);
  return dirs;
}

function normalizeLocalSession(raw: DbSessionMeta): DbSessionMeta {
  return {
    sessionId: raw.sessionId,
    userUid: raw.userUid,
    gameId: raw.gameId,
    gameName: raw.gameName,
    sessionName: raw.sessionName ?? null,
    startedAt: Number(raw.startedAt),
    accumulatedRunMs: Number(raw.accumulatedRunMs ?? 0),
    activeRunStartedAt:
      raw.activeRunStartedAt !== null && raw.activeRunStartedAt !== undefined
        ? Number(raw.activeRunStartedAt)
        : null,
    status: raw.status === 'running' || raw.status === 'error' ? raw.status : 'stopped',
    lastErrorLog: raw.lastErrorLog ?? null,
    ownerInstanceId: raw.ownerInstanceId ?? null,
    stoppedAlertSentAt:
      raw.stoppedAlertSentAt !== null && raw.stoppedAlertSentAt !== undefined
        ? Number(raw.stoppedAlertSentAt)
        : null,
    updatedAtMs: Number(raw.updatedAtMs ?? Date.now()),
  };
}

function parseMidletsJson(raw: string): DbMidletDescriptor[] {
  try {
    const parsed = JSON.parse(raw) as DbMidletDescriptor[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function listUserGames(userUid: string): Promise<DbStoredGameMeta[]> {
  if (!isPostgresConfigured()) {
    const { gamesDir } = await ensureLocalStoreDirs();
    const entries = await fsp.readdir(gamesDir, { withFileTypes: true }).catch(() => []);
    const list: DbStoredGameMeta[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const meta = await readJsonFile<DbStoredGameMeta>(path.join(gamesDir, entry.name));
      if (meta && meta.userUid === userUid) {
        list.push({
          ...meta,
          iconDataUrl: meta.iconDataUrl ?? null,
          uploadedAt: Number(meta.uploadedAt),
          midlets: Array.isArray(meta.midlets) ? meta.midlets : [],
        });
      }
    }
    list.sort((a, b) => b.uploadedAt - a.uploadedAt);
    return list;
  }

  try {
    const db = getDb();
    const rows = await db
      .select({
        id: games.id,
        userUid: games.userUid,
        name: games.name,
        vendor: games.vendor,
        version: games.version,
        mainClass: games.mainClass,
        fileName: games.fileName,
        fileSize: games.fileSize,
        iconDataUrl: games.iconDataUrl,
        uploadedAt: games.uploadedAt,
        classCount: games.classCount,
        midletsJson: games.midletsJson,
      })
      .from(games)
      .where(eq(games.userUid, userUid))
      .orderBy(desc(games.uploadedAt));

    return rows.map((row) => ({
      id: row.id,
      userUid: row.userUid,
      name: row.name,
      vendor: row.vendor,
      version: row.version,
      mainClass: row.mainClass,
      fileName: row.fileName,
      fileSize: row.fileSize,
      iconDataUrl: row.iconDataUrl ?? null,
      uploadedAt: Number(row.uploadedAt),
      classCount: row.classCount,
      midlets: parseMidletsJson(row.midletsJson),
    }));
  } catch (error) {
    console.error('Database listUserGames failed:', error);
    throw new Error('Không thể tải danh sách game từ cơ sở dữ liệu.', { cause: error });
  }
}

export async function getUserGameWithJar(
  userUid: string,
  gameId: string
): Promise<{ game: DbStoredGameMeta; jarData: Buffer } | null> {
  if (!isPostgresConfigured()) {
    const { gamesDir } = await ensureLocalStoreDirs();
    const key = safeFileSegment(gameId);
    const meta = await readJsonFile<DbStoredGameMeta>(path.join(gamesDir, `${key}.json`));
    if (!meta || meta.userUid !== userUid) return null;
    try {
      const jarData = await fsp.readFile(path.join(gamesDir, `${key}.jar`));
      return {
        game: {
          ...meta,
          iconDataUrl: meta.iconDataUrl ?? null,
          uploadedAt: Number(meta.uploadedAt),
          midlets: Array.isArray(meta.midlets) ? meta.midlets : [],
        },
        jarData,
      };
    } catch {
      return null;
    }
  }

  try {
    const db = getDb();
    const rows = await db
      .select()
      .from(games)
      .where(and(eq(games.id, gameId), eq(games.userUid, userUid)))
      .limit(1);

    const row = rows[0];
    if (!row) return null;

    return {
      game: {
        id: row.id,
        userUid: row.userUid,
        name: row.name,
        vendor: row.vendor,
        version: row.version,
        mainClass: row.mainClass,
        fileName: row.fileName,
        fileSize: row.fileSize,
        iconDataUrl: row.iconDataUrl ?? null,
        uploadedAt: Number(row.uploadedAt),
        classCount: row.classCount,
        midlets: parseMidletsJson(row.midletsJson),
      },
      jarData: Buffer.isBuffer(row.jarData) ? row.jarData : Buffer.from(row.jarData),
    };
  } catch (error) {
    console.error('Database getUserGameWithJar failed:', error);
    throw new Error('Không thể đọc dữ liệu game từ cơ sở dữ liệu.', { cause: error });
  }
}

export async function insertUserGame(
  input: DbStoredGameMeta & { jarData: Buffer }
): Promise<DbStoredGameMeta> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(input.id);
    return withStoreLock(`game:${key}`, async () => {
      const { gamesDir } = await ensureLocalStoreDirs();
      const meta: DbStoredGameMeta = {
        id: input.id,
        userUid: input.userUid,
        name: input.name,
        vendor: input.vendor,
        version: input.version,
        mainClass: input.mainClass,
        fileName: input.fileName,
        fileSize: input.fileSize,
        iconDataUrl: input.iconDataUrl,
        uploadedAt: input.uploadedAt,
        classCount: input.classCount,
        midlets: input.midlets,
      };
      await writeFileAtomic(path.join(gamesDir, `${key}.jar`), input.jarData);
      await writeFileAtomic(path.join(gamesDir, `${key}.json`), JSON.stringify(meta, null, 2));
      return meta;
    });
  }

  try {
    const db = getDb();
    await db.insert(games).values({
      id: input.id,
      userUid: input.userUid,
      name: input.name,
      vendor: input.vendor,
      version: input.version,
      mainClass: input.mainClass,
      fileName: input.fileName,
      fileSize: input.fileSize,
      iconDataUrl: input.iconDataUrl,
      uploadedAt: input.uploadedAt,
      classCount: input.classCount,
      midletsJson: JSON.stringify(input.midlets),
      jarData: input.jarData,
    });
    return {
      id: input.id,
      userUid: input.userUid,
      name: input.name,
      vendor: input.vendor,
      version: input.version,
      mainClass: input.mainClass,
      fileName: input.fileName,
      fileSize: input.fileSize,
      iconDataUrl: input.iconDataUrl,
      uploadedAt: input.uploadedAt,
      classCount: input.classCount,
      midlets: input.midlets,
    };
  } catch (error) {
    console.error('Database insertUserGame failed:', error);
    throw new Error('Không thể lưu tệp game vào cơ sở dữ liệu.', { cause: error });
  }
}

export async function deleteUserGame(userUid: string, gameId: string): Promise<boolean> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(gameId);
    return withStoreLock(`game:${key}`, async () => {
      const { gamesDir } = await ensureLocalStoreDirs();
      const jsonPath = path.join(gamesDir, `${key}.json`);
      const meta = await readJsonFile<DbStoredGameMeta>(jsonPath);
      if (!meta || meta.userUid !== userUid) return false;
      await Promise.all([
        fsp.rm(jsonPath, { force: true }),
        fsp.rm(path.join(gamesDir, `${key}.jar`), { force: true }),
      ]);
      return true;
    });
  }

  try {
    const db = getDb();
    const deleted = await db
      .delete(games)
      .where(and(eq(games.id, gameId), eq(games.userUid, userUid)))
      .returning({ id: games.id });
    return deleted.length > 0;
  } catch (error) {
    console.error('Database deleteUserGame failed:', error);
    throw new Error('Không thể xóa game khỏi cơ sở dữ liệu.', { cause: error });
  }
}

export async function listUserSessions(userUid: string): Promise<DbSessionMeta[]> {
  if (!isPostgresConfigured()) {
    const { sessionsDir } = await ensureLocalStoreDirs();
    const entries = await fsp.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    const list: DbSessionMeta[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const meta = await readJsonFile<DbSessionMeta>(path.join(sessionsDir, entry.name));
      if (meta && meta.userUid === userUid) {
        list.push(normalizeLocalSession(meta));
      }
    }
    list.sort((a, b) => b.startedAt - a.startedAt);
    return list;
  }

  try {
    const db = getDb();
    const rows = await db
      .select({
        sessionId: emulatorSessions.sessionId,
        userUid: emulatorSessions.userUid,
        gameId: emulatorSessions.gameId,
        gameName: emulatorSessions.gameName,
        sessionName: emulatorSessions.sessionName,
        startedAt: emulatorSessions.startedAt,
        accumulatedRunMs: emulatorSessions.accumulatedRunMs,
        activeRunStartedAt: emulatorSessions.activeRunStartedAt,
        status: emulatorSessions.status,
        lastErrorLog: emulatorSessions.lastErrorLog,
        ownerInstanceId: emulatorSessions.ownerInstanceId,
        stoppedAlertSentAt: emulatorSessions.stoppedAlertSentAt,
        updatedAt: emulatorSessions.updatedAt,
      })
      .from(emulatorSessions)
      .where(eq(emulatorSessions.userUid, userUid))
      .orderBy(desc(emulatorSessions.startedAt));

    return rows.map((row) => ({
      sessionId: row.sessionId,
      userUid: row.userUid,
      gameId: row.gameId,
      gameName: row.gameName,
      sessionName: row.sessionName ?? null,
      startedAt: Number(row.startedAt),
      accumulatedRunMs: Number(row.accumulatedRunMs ?? 0),
      activeRunStartedAt:
        row.activeRunStartedAt !== null && row.activeRunStartedAt !== undefined
          ? Number(row.activeRunStartedAt)
          : null,
      status:
        row.status === 'running' || row.status === 'error' ? row.status : 'stopped',
      lastErrorLog: row.lastErrorLog ?? null,
      ownerInstanceId: row.ownerInstanceId ?? null,
      stoppedAlertSentAt:
        row.stoppedAlertSentAt !== null && row.stoppedAlertSentAt !== undefined
          ? Number(row.stoppedAlertSentAt)
          : null,
      updatedAtMs: row.updatedAt ? row.updatedAt.getTime() : Date.now(),
    }));
  } catch (error) {
    console.error('Database listUserSessions failed:', error);
    throw new Error('Không thể tải danh sách phiên giả lập.', { cause: error });
  }
}

export async function getUserSessionWithJar(
  userUid: string,
  sessionId: string
): Promise<{ session: DbSessionMeta; jarData: Buffer } | null> {
  if (!isPostgresConfigured()) {
    const { sessionsDir } = await ensureLocalStoreDirs();
    const key = safeFileSegment(sessionId);
    const meta = await readJsonFile<DbSessionMeta>(path.join(sessionsDir, `${key}.json`));
    if (!meta || meta.userUid !== userUid) return null;
    try {
      const jarData = await fsp.readFile(path.join(sessionsDir, `${key}.jar`));
      return {
        session: normalizeLocalSession(meta),
        jarData,
      };
    } catch {
      return null;
    }
  }

  try {
    const db = getDb();
    const rows = await db
      .select()
      .from(emulatorSessions)
      .where(
        and(
          eq(emulatorSessions.sessionId, sessionId),
          eq(emulatorSessions.userUid, userUid)
        )
      )
      .limit(1);

    const row = rows[0];
    if (!row) return null;

    return {
      session: {
        sessionId: row.sessionId,
        userUid: row.userUid,
        gameId: row.gameId,
        gameName: row.gameName,
        sessionName: row.sessionName ?? null,
        startedAt: Number(row.startedAt),
        accumulatedRunMs: Number(row.accumulatedRunMs ?? 0),
        activeRunStartedAt:
          row.activeRunStartedAt !== null && row.activeRunStartedAt !== undefined
            ? Number(row.activeRunStartedAt)
            : null,
        status:
          row.status === 'running' || row.status === 'error' ? row.status : 'stopped',
        lastErrorLog: row.lastErrorLog ?? null,
        ownerInstanceId: row.ownerInstanceId ?? null,
        stoppedAlertSentAt:
          row.stoppedAlertSentAt !== null && row.stoppedAlertSentAt !== undefined
            ? Number(row.stoppedAlertSentAt)
            : null,
        updatedAtMs: row.updatedAt ? row.updatedAt.getTime() : Date.now(),
      },
      jarData: Buffer.isBuffer(row.jarData) ? row.jarData : Buffer.from(row.jarData),
    };
  } catch (error) {
    console.error('Database getUserSessionWithJar failed:', error);
    throw new Error('Không thể tải dữ liệu phiên giả lập.', { cause: error });
  }
}

export async function createSessionRecord(
  input: Omit<DbSessionMeta, 'updatedAtMs'> & { jarData: Buffer }
): Promise<DbSessionMeta> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(input.sessionId);
    return withStoreLock(`session:${key}`, async () => {
      const { sessionsDir } = await ensureLocalStoreDirs();
      const meta: DbSessionMeta = normalizeLocalSession({
        sessionId: input.sessionId,
        userUid: input.userUid,
        gameId: input.gameId,
        gameName: input.gameName,
        sessionName: input.sessionName,
        startedAt: input.startedAt,
        accumulatedRunMs: input.accumulatedRunMs,
        activeRunStartedAt: input.activeRunStartedAt,
        status: input.status,
        lastErrorLog: input.lastErrorLog,
        ownerInstanceId: input.ownerInstanceId,
        stoppedAlertSentAt: input.stoppedAlertSentAt,
        updatedAtMs: Date.now(),
      });
      await writeFileAtomic(path.join(sessionsDir, `${key}.jar`), input.jarData);
      await writeFileAtomic(path.join(sessionsDir, `${key}.json`), JSON.stringify(meta, null, 2));
      return meta;
    });
  }

  try {
    const db = getDb();
    await db.insert(emulatorSessions).values({
      sessionId: input.sessionId,
      userUid: input.userUid,
      gameId: input.gameId,
      gameName: input.gameName,
      sessionName: input.sessionName,
      jarData: input.jarData,
      startedAt: input.startedAt,
      accumulatedRunMs: input.accumulatedRunMs,
      activeRunStartedAt: input.activeRunStartedAt,
      status: input.status,
      lastErrorLog: input.lastErrorLog,
      ownerInstanceId: input.ownerInstanceId,
      stoppedAlertSentAt: input.stoppedAlertSentAt,
      updatedAt: new Date(),
    });
    return {
      ...input,
      updatedAtMs: Date.now(),
    };
  } catch (error) {
    console.error('Database createSessionRecord failed:', error);
    throw new Error('Không thể tạo phiên giả lập trong cơ sở dữ liệu.', { cause: error });
  }
}

export async function updateSessionRecord(
  sessionId: string,
  patch: {
    sessionName?: string | null;
    startedAt?: number;
    accumulatedRunMs?: number;
    activeRunStartedAt?: number | null;
    status?: 'running' | 'stopped' | 'error';
    lastErrorLog?: string | null;
    ownerInstanceId?: string | null;
    stoppedAlertSentAt?: number | null;
  }
): Promise<void> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(sessionId);
    await withStoreLock(`session:${key}`, async () => {
      const { sessionsDir } = await ensureLocalStoreDirs();
      const jsonPath = path.join(sessionsDir, `${key}.json`);
      const existing = await readJsonFile<DbSessionMeta>(jsonPath);
      if (!existing) return;
      const updated = normalizeLocalSession({
        ...existing,
        ...patch,
        updatedAtMs: Date.now(),
      });
      await writeFileAtomic(jsonPath, JSON.stringify(updated, null, 2));
    });
    return;
  }

  try {
    const db = getDb();
    await db
      .update(emulatorSessions)
      .set({
        ...patch,
        updatedAt: new Date(),
      })
      .where(eq(emulatorSessions.sessionId, sessionId));
  } catch (error) {
    console.error('Database updateSessionRecord failed:', error);
    throw new Error('Không thể cập nhật trạng thái phiên giả lập.', { cause: error });
  }
}

export async function claimSessionStopAlert(sessionId: string): Promise<boolean> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(sessionId);
    return withStoreLock(`session:${key}`, async () => {
      const { sessionsDir } = await ensureLocalStoreDirs();
      const jsonPath = path.join(sessionsDir, `${key}.json`);
      const existing = await readJsonFile<DbSessionMeta>(jsonPath);
      if (!existing) return false;
      const normalized = normalizeLocalSession(existing);
      if (
        normalized.stoppedAlertSentAt !== null &&
        normalized.stoppedAlertSentAt !== ALERT_STATE_PENDING
      ) {
        return false;
      }
      normalized.stoppedAlertSentAt = ALERT_STATE_CLAIMED;
      normalized.updatedAtMs = Date.now();
      await writeFileAtomic(jsonPath, JSON.stringify(normalized, null, 2));
      return true;
    });
  }

  try {
    const db = getDb();
    const claimed = await db
      .update(emulatorSessions)
      .set({
        stoppedAlertSentAt: ALERT_STATE_CLAIMED,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(emulatorSessions.sessionId, sessionId),
          or(
            isNull(emulatorSessions.stoppedAlertSentAt),
            eq(emulatorSessions.stoppedAlertSentAt, ALERT_STATE_PENDING)
          )
        )
      )
      .returning({ sessionId: emulatorSessions.sessionId });
    return claimed.length > 0;
  } catch (error) {
    console.error('Database claimSessionStopAlert failed:', error);
    return false;
  }
}

export async function markSessionsAlertDelivered(
  sessionIds: string[],
  deliveredAt: number
): Promise<void> {
  if (sessionIds.length === 0) return;

  if (!isPostgresConfigured()) {
    const { sessionsDir } = await ensureLocalStoreDirs();
    for (const sessionId of sessionIds) {
      const key = safeFileSegment(sessionId);
      await withStoreLock(`session:${key}`, async () => {
        const jsonPath = path.join(sessionsDir, `${key}.json`);
        const existing = await readJsonFile<DbSessionMeta>(jsonPath);
        if (!existing) return;
        const normalized = normalizeLocalSession(existing);
        normalized.stoppedAlertSentAt = deliveredAt;
        normalized.updatedAtMs = Date.now();
        await writeFileAtomic(jsonPath, JSON.stringify(normalized, null, 2));
      });
    }
    return;
  }

  try {
    const db = getDb();
    for (const sessionId of sessionIds) {
      await db
        .update(emulatorSessions)
        .set({
          stoppedAlertSentAt: deliveredAt,
          updatedAt: new Date(),
        })
        .where(eq(emulatorSessions.sessionId, sessionId));
    }
  } catch (error) {
    console.error('Database markSessionsAlertDelivered failed:', error);
  }
}

export async function revertSessionsAlertPending(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;

  if (!isPostgresConfigured()) {
    const { sessionsDir } = await ensureLocalStoreDirs();
    for (const sessionId of sessionIds) {
      const key = safeFileSegment(sessionId);
      await withStoreLock(`session:${key}`, async () => {
        const jsonPath = path.join(sessionsDir, `${key}.json`);
        const existing = await readJsonFile<DbSessionMeta>(jsonPath);
        if (!existing) return;
        const normalized = normalizeLocalSession(existing);
        if (normalized.stoppedAlertSentAt !== ALERT_STATE_CLAIMED) return;
        normalized.stoppedAlertSentAt = ALERT_STATE_PENDING;
        normalized.updatedAtMs = Date.now();
        await writeFileAtomic(jsonPath, JSON.stringify(normalized, null, 2));
      });
    }
    return;
  }

  try {
    const db = getDb();
    for (const sessionId of sessionIds) {
      await db
        .update(emulatorSessions)
        .set({
          stoppedAlertSentAt: ALERT_STATE_PENDING,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emulatorSessions.sessionId, sessionId),
            eq(emulatorSessions.stoppedAlertSentAt, ALERT_STATE_CLAIMED)
          )
        );
    }
  } catch (error) {
    console.error('Database revertSessionsAlertPending failed:', error);
  }
}

export async function claimOrphanedOrPendingSessions(
  currentInstanceId: string,
  nowMs: number,
  staleUpdatedBeforeMs?: number
): Promise<DbSessionMeta[]> {
  if (!isPostgresConfigured()) {
    const { sessionsDir } = await ensureLocalStoreDirs();
    const entries = await fsp.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    const staleClaimExpiryMs = nowMs - 8_000;
    const claimed: DbSessionMeta[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const jsonPath = path.join(sessionsDir, entry.name);
      const raw = await readJsonFile<DbSessionMeta>(jsonPath);
      if (!raw) continue;
      const key = safeFileSegment(raw.sessionId);

      const updated = await withStoreLock(`session:${key}`, async (): Promise<DbSessionMeta | null> => {
        const current = await readJsonFile<DbSessionMeta>(jsonPath);
        if (!current) return null;
        const s = normalizeLocalSession(current);

        if (typeof staleUpdatedBeforeMs === 'number' && s.updatedAtMs > staleUpdatedBeforeMs) {
          return null;
        }

        const isOrphanRunning =
          s.status === 'running' &&
          s.stoppedAlertSentAt === null &&
          (s.ownerInstanceId === null || s.ownerInstanceId !== currentInstanceId);
        const isPendingAlert = s.stoppedAlertSentAt === ALERT_STATE_PENDING;
        const isStaleClaim =
          s.stoppedAlertSentAt === ALERT_STATE_CLAIMED && s.updatedAtMs <= staleClaimExpiryMs;

        if (!isOrphanRunning && !isPendingAlert && !isStaleClaim) {
          return null;
        }

        const nextAccumulatedRunMs =
          s.activeRunStartedAt !== null
            ? s.accumulatedRunMs + Math.max(0, (s.updatedAtMs || nowMs) - s.activeRunStartedAt)
            : s.accumulatedRunMs;

        const nextMeta: DbSessionMeta = {
          ...s,
          status: 'stopped',
          activeRunStartedAt: null,
          stoppedAlertSentAt: ALERT_STATE_CLAIMED,
          accumulatedRunMs: nextAccumulatedRunMs,
          updatedAtMs: Date.now(),
        };
        await writeFileAtomic(jsonPath, JSON.stringify(nextMeta, null, 2));
        return nextMeta;
      });

      if (updated) {
        claimed.push(updated);
      }
    }

    return claimed;
  }

  try {
    const db = getDb();
    const staleClaimExpiry = new Date(nowMs - 8_000);
    const matchCondition = or(
      // Interrupted running session from another/dead instance
      and(
        eq(emulatorSessions.status, 'running'),
        isNull(emulatorSessions.stoppedAlertSentAt),
        or(
          isNull(emulatorSessions.ownerInstanceId),
          ne(emulatorSessions.ownerInstanceId, currentInstanceId)
        )
      ),
      // Shutdown/crash marked pending alert that did not finish sending before process died
      eq(emulatorSessions.stoppedAlertSentAt, ALERT_STATE_PENDING),
      // Stale in-flight claim (>8s old) from a crashed attempt
      and(
        eq(emulatorSessions.stoppedAlertSentAt, ALERT_STATE_CLAIMED),
        lte(emulatorSessions.updatedAt, staleClaimExpiry)
      )
    );
    const whereClause =
      typeof staleUpdatedBeforeMs === 'number'
        ? and(matchCondition, lte(emulatorSessions.updatedAt, new Date(staleUpdatedBeforeMs)))
        : matchCondition;

    const rows = await db
      .update(emulatorSessions)
      .set({
        status: 'stopped',
        activeRunStartedAt: null,
        stoppedAlertSentAt: ALERT_STATE_CLAIMED,
        accumulatedRunMs: sql`CASE WHEN ${emulatorSessions.activeRunStartedAt} IS NOT NULL THEN ${emulatorSessions.accumulatedRunMs} + GREATEST(0, COALESCE((EXTRACT(EPOCH FROM ${emulatorSessions.updatedAt}) * 1000)::bigint, ${nowMs}) - ${emulatorSessions.activeRunStartedAt}) ELSE ${emulatorSessions.accumulatedRunMs} END`,
        updatedAt: new Date(),
      })
      .where(whereClause)
      .returning({
        sessionId: emulatorSessions.sessionId,
        userUid: emulatorSessions.userUid,
        gameId: emulatorSessions.gameId,
        gameName: emulatorSessions.gameName,
        sessionName: emulatorSessions.sessionName,
        startedAt: emulatorSessions.startedAt,
        accumulatedRunMs: emulatorSessions.accumulatedRunMs,
        activeRunStartedAt: emulatorSessions.activeRunStartedAt,
        status: emulatorSessions.status,
        lastErrorLog: emulatorSessions.lastErrorLog,
        ownerInstanceId: emulatorSessions.ownerInstanceId,
        stoppedAlertSentAt: emulatorSessions.stoppedAlertSentAt,
        updatedAt: emulatorSessions.updatedAt,
      });

    return rows.map((row) => ({
      sessionId: row.sessionId,
      userUid: row.userUid,
      gameId: row.gameId,
      gameName: row.gameName,
      sessionName: row.sessionName ?? null,
      startedAt: Number(row.startedAt),
      accumulatedRunMs: Number(row.accumulatedRunMs ?? 0),
      activeRunStartedAt: null,
      status: 'stopped',
      lastErrorLog: row.lastErrorLog ?? null,
      ownerInstanceId: row.ownerInstanceId ?? null,
      stoppedAlertSentAt:
        row.stoppedAlertSentAt !== null && row.stoppedAlertSentAt !== undefined
          ? Number(row.stoppedAlertSentAt)
          : ALERT_STATE_CLAIMED,
      updatedAtMs: row.updatedAt ? row.updatedAt.getTime() : nowMs,
    }));
  } catch (error) {
    console.error('Database claimOrphanedOrPendingSessions failed:', error);
    return [];
  }
}

export async function deleteUserSession(userUid: string, sessionId: string): Promise<boolean> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(sessionId);
    return withStoreLock(`session:${key}`, async () => {
      const { sessionsDir, rmsDir } = await ensureLocalStoreDirs();
      const jsonPath = path.join(sessionsDir, `${key}.json`);
      const existing = await readJsonFile<DbSessionMeta>(jsonPath);
      if (!existing || existing.userUid !== userUid) return false;
      await Promise.all([
        fsp.rm(jsonPath, { force: true }),
        fsp.rm(path.join(sessionsDir, `${key}.jar`), { force: true }),
        fsp.rm(path.join(rmsDir, key), { recursive: true, force: true }),
      ]);
      return true;
    });
  }

  try {
    const db = getDb();
    const deleted = await db
      .delete(emulatorSessions)
      .where(
        and(
          eq(emulatorSessions.sessionId, sessionId),
          eq(emulatorSessions.userUid, userUid)
        )
      )
      .returning({ sessionId: emulatorSessions.sessionId });
    return deleted.length > 0;
  } catch (error) {
    console.error('Database deleteUserSession failed:', error);
    throw new Error('Không thể xóa phiên giả lập khỏi cơ sở dữ liệu.', { cause: error });
  }
}

async function collectRmsFilesRecursive(
  baseDir: string,
  currentDir: string,
  metaMap: Record<string, number>,
  out: DbRmsFileRecord[]
): Promise<void> {
  const entries = await fsp.readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectRmsFilesRecursive(baseDir, fullPath, metaMap, out);
    } else if (entry.isFile()) {
      const relativePath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
      const content = await fsp.readFile(fullPath);
      const stat = await fsp.stat(fullPath);
      const updatedAt =
        typeof metaMap[relativePath] === 'number'
          ? metaMap[relativePath]
          : Math.round(stat.mtimeMs);
      out.push({ relativePath, content, updatedAt });
    }
  }
}

export async function loadSessionRmsFiles(sessionId: string): Promise<DbRmsFileRecord[]> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(sessionId);
    return withStoreLock(`rms:${key}`, async () => {
      const { rmsDir } = await ensureLocalStoreDirs();
      const sessionRmsDir = path.join(rmsDir, key);
      const filesDir = path.join(sessionRmsDir, 'files');
      const metaFile = path.join(sessionRmsDir, '_meta.json');
      const metaMap = (await readJsonFile<Record<string, number>>(metaFile)) ?? {};
      const results: DbRmsFileRecord[] = [];
      await collectRmsFilesRecursive(filesDir, filesDir, metaMap, results);
      return results;
    });
  }

  try {
    const db = getDb();
    const rows = await db
      .select({
        relativePath: rmsFiles.relativePath,
        content: rmsFiles.content,
        updatedAt: rmsFiles.updatedAt,
      })
      .from(rmsFiles)
      .where(eq(rmsFiles.sessionId, sessionId));

    return rows.map((row) => ({
      relativePath: row.relativePath,
      content: Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content),
      updatedAt: Number(row.updatedAt),
    }));
  } catch (error) {
    console.error('Database loadSessionRmsFiles failed:', error);
    throw new Error('Không thể đọc dữ liệu lưu game RMS.', { cause: error });
  }
}

export async function syncSessionRmsFiles(
  sessionId: string,
  files: DbRmsFileRecord[]
): Promise<void> {
  if (!isPostgresConfigured()) {
    const key = safeFileSegment(sessionId);
    await withStoreLock(`rms:${key}`, async () => {
      const { rmsDir } = await ensureLocalStoreDirs();
      const sessionRmsDir = path.join(rmsDir, key);
      const filesDir = path.join(sessionRmsDir, 'files');
      const metaFile = path.join(sessionRmsDir, '_meta.json');

      if (files.length === 0) {
        await fsp.rm(sessionRmsDir, { recursive: true, force: true });
        return;
      }

      const keepSet = new Set<string>();
      const metaMap: Record<string, number> = {};

      await fsp.mkdir(filesDir, { recursive: true });
      for (const file of files) {
        const normalizedRel = file.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
        const dest = resolveContainedPath(filesDir, normalizedRel);
        keepSet.add(normalizedRel);
        metaMap[normalizedRel] = Number(file.updatedAt);
        await writeFileAtomic(dest, file.content);
      }

      // Remove stale files no longer present in active RMS state
      const existing: DbRmsFileRecord[] = [];
      await collectRmsFilesRecursive(filesDir, filesDir, {}, existing);
      for (const oldFile of existing) {
        if (!keepSet.has(oldFile.relativePath)) {
          await fsp.rm(resolveContainedPath(filesDir, oldFile.relativePath), { force: true });
        }
      }

      await writeFileAtomic(metaFile, JSON.stringify(metaMap, null, 2));
    });
    return;
  }

  try {
    const db = getDb();
    const keepPaths = files.map((f) => f.relativePath);
    if (keepPaths.length === 0) {
      await db.delete(rmsFiles).where(eq(rmsFiles.sessionId, sessionId));
      return;
    }

    await db
      .delete(rmsFiles)
      .where(
        and(
          eq(rmsFiles.sessionId, sessionId),
          notInArray(rmsFiles.relativePath, keepPaths)
        )
      );

    for (const file of files) {
      await db
        .insert(rmsFiles)
        .values({
          sessionId,
          relativePath: file.relativePath,
          content: file.content,
          updatedAt: file.updatedAt,
        })
        .onConflictDoUpdate({
          target: [rmsFiles.sessionId, rmsFiles.relativePath],
          set: {
            content: file.content,
            updatedAt: file.updatedAt,
          },
        });
    }
  } catch (error) {
    console.error('Database syncSessionRmsFiles failed:', error);
    throw new Error('Không thể lưu dữ liệu RMS vào cơ sở dữ liệu.', { cause: error });
  }
}

import 'dotenv/config';
process.env.TZ = 'Asia/Ho_Chi_Minh';
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import express from 'express';
import { unzipSync } from 'fflate';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ALERT_STATE_CLAIMED,
  ALERT_STATE_CLEAN_STOP,
  ALERT_STATE_PENDING,
  claimOrphanedOrPendingSessions,
  claimSessionStopAlert,
  createSessionRecord,
  deleteUserGame,
  deleteUserSession,
  getUserGameWithJar,
  getUserSessionWithJar,
  insertUserGame,
  listUserGames,
  listUserSessions,
  loadSessionRmsFiles,
  markSessionsAlertDelivered,
  revertSessionsAlertPending,
  syncSessionRmsFiles,
  updateSessionRecord,
  type DbMidletDescriptor,
  type DbRmsFileRecord,
  type DbSessionMeta,
  type DbStoredGameMeta,
} from './src/db/store.ts';
import { isPostgresConfigured, resolveWritableDataDir } from './src/db/index.ts';
import { getOrCreateUser } from './src/db/users.ts';
import {
  isEmailAlertConfigured,
  sendStoppedSessionsAlertEmail,
  verifyEmailAlertTransport,
  type StoppedSessionAlertItem,
} from './src/lib/alerts.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_USER_UID = 'default-workspace-user';
const DEFAULT_USER_EMAIL = 'default@microemu.local';
let defaultUserReadyPromise: Promise<void> | null = null;

function ensureDefaultWorkspaceUser(): Promise<void> {
  if (!defaultUserReadyPromise) {
    defaultUserReadyPromise = getOrCreateUser(DEFAULT_USER_UID, DEFAULT_USER_EMAIL)
      .then(() => undefined)
      .catch((err) => {
        defaultUserReadyPromise = null;
        throw err;
      });
  }
  return defaultUserReadyPromise;
}

interface EmulatorSessionRecord {
  sessionId: string;
  userUid: string;
  gameId: string;
  gameName: string;
  sessionName: string | null;
  jarPath: string;
  rmsDir: string;
  startedAt: number;
  accumulatedRunMs: number;
  activeRunStartedAt: number | null;
  status: 'running' | 'stopped' | 'error';
  lastErrorLog: string | null;
  latestFrame: Buffer | null;
  child: ChildProcessWithoutNullStreams | null;
  subscribers: Set<WebSocket>;
  activeViewers: Set<WebSocket>;
  skippedFrameViewers: Set<WebSocket>;
  streamingEnabled: boolean;
  encodeHeld: boolean;
  compactMode: boolean;
  lastCongestedAt: number;
  explicitStop: boolean;
  rmsSyncTimer: ReturnType<typeof setInterval> | null;
  lastRmsSignature: string;
  screenWidth: number;
  screenHeight: number;
}

function clampScreenDimension(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(120, Math.min(1280, Math.round(n)));
}

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();
const DATA_DIR = resolveWritableDataDir();
const UPLOADS_DIR = path.join(DATA_DIR, 'games');
const SESSION_JARS_DIR = path.join(DATA_DIR, 'session-jars');
const RMS_ROOT_DIR = path.join(DATA_DIR, 'rms');
const SHARE_CLASSES_DIR = path.join(DATA_DIR, 'shareclasses');
const VENDOR_MICROEMU_DIR = path.join(ROOT_DIR, 'vendor', 'microemulator-2.0.4');
const VENDOR_FONTS_DIR = path.join(ROOT_DIR, 'vendor', 'fonts');
const BRIDGE_BUILD_DIR = path.join(ROOT_DIR, 'java-bridge', 'build');
const BRIDGE_JAR_PATH = path.join(ROOT_DIR, 'vendor', 'microemu-web-bridge.jar');

const MICROEMU_CLASSPATH = [
  ...(fs.existsSync(path.join(BRIDGE_BUILD_DIR, 'MicroEmuWebBridge.class')) ? [BRIDGE_BUILD_DIR] : []),
  BRIDGE_JAR_PATH,
  path.join(VENDOR_MICROEMU_DIR, 'microemulator.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'devices', 'microemu-device-large.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'lib', 'microemu-nokiaui.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'lib', 'microemu-siemensapi.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'lib', 'microemu-jsr-75.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'lib', 'microemu-jsr-120.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'lib', 'microemu-jsr-135.jar'),
  path.join(VENDOR_MICROEMU_DIR, 'lib', 'microemu-jsr-82.jar'),
].join(path.delimiter);

const SERVER_INSTANCE_ID = crypto.randomUUID();
const sessions = new Map<string, EmulatorSessionRecord>();
const pendingStopAlerts = new Map<string, StoppedSessionAlertItem>();
let pendingAlertTimer: ReturnType<typeof setTimeout> | null = null;
let reconcileInFlight: Promise<Map<string, DbSessionMeta>> | null = null;

async function flushPendingStopAlerts(): Promise<boolean> {
  if (pendingAlertTimer) {
    clearTimeout(pendingAlertTimer);
    pendingAlertTimer = null;
  }
  if (pendingStopAlerts.size === 0) return true;
  const batch = Array.from(pendingStopAlerts.values());
  const sessionIds = batch.map((item) => item.sessionId);
  pendingStopAlerts.clear();
  const sent = await sendStoppedSessionsAlertEmail(batch);
  if (sent) {
    await markSessionsAlertDelivered(sessionIds, Date.now());
  } else {
    await revertSessionsAlertPending(sessionIds);
  }
  return sent;
}

function queueUnexpectedStopAlert(item: StoppedSessionAlertItem): void {
  pendingStopAlerts.set(item.sessionId, item);
  if (!pendingAlertTimer) {
    pendingAlertTimer = setTimeout(() => {
      pendingAlertTimer = null;
      void flushPendingStopAlerts();
    }, 600);
    pendingAlertTimer.unref?.();
  }
}

async function reconcileInterruptedSessions(
  staleOnlyBeforeMs?: number
): Promise<Map<string, DbSessionMeta>> {
  if (reconcileInFlight) {
    return reconcileInFlight;
  }
  reconcileInFlight = (async () => {
    const now = Date.now();
    const claimed = await claimOrphanedOrPendingSessions(
      SERVER_INSTANCE_ID,
      now,
      staleOnlyBeforeMs
    );
    const map = new Map<string, DbSessionMeta>();
    if (claimed.length > 0) {
      const alertItems: StoppedSessionAlertItem[] = [];
      const claimedIds: string[] = [];
      for (const row of claimed) {
        map.set(row.sessionId, row);
        claimedIds.push(row.sessionId);
        const live = sessions.get(row.sessionId);
        if (live && !live.child) {
          live.status = 'stopped';
          live.activeRunStartedAt = null;
          live.accumulatedRunMs = row.accumulatedRunMs;
        }
        alertItems.push({
          sessionId: row.sessionId,
          title: row.sessionName?.trim() || row.gameName,
          gameName: row.gameName,
          reason:
            row.stoppedAlertSentAt === ALERT_STATE_PENDING
              ? 'Hệ thống tắt máy chủ hoặc Republish'
              : 'Container máy chủ trước đó bị ngắt đột ngột hoặc tái triển khai (Republish)',
          stoppedAt: now,
          elapsedMs: row.accumulatedRunMs,
          errorDetail: row.lastErrorLog,
        });
      }
      const sent = await sendStoppedSessionsAlertEmail(alertItems).catch(() => false);
      if (sent) {
        await markSessionsAlertDelivered(claimedIds, Date.now());
      } else {
        await revertSessionsAlertPending(claimedIds);
      }
    }
    return map;
  })().finally(() => {
    reconcileInFlight = null;
  });
  return reconcileInFlight;
}

let resolvedJavaBin: string | null = null;
let resolvedJavaVersion: string | null = null;
let resolvedJavaIsOpenJ9 = false;
let javaBootstrapPromise: Promise<string> | null = null;

function shouldPreferSystemJava(): boolean {
  const explicitSystem = (process.env.USE_SYSTEM_JAVA ?? '').trim().toLowerCase();
  if (explicitSystem === '1' || explicitSystem === 'true' || explicitSystem === 'yes') {
    return true;
  }
  if (Boolean(process.env.JAVA_BIN?.trim())) {
    return true;
  }
  const explicitOpenJ9 = (process.env.USE_OPENJ9 ?? '').trim().toLowerCase();
  if (explicitOpenJ9 === '1' || explicitOpenJ9 === 'true' || explicitOpenJ9 === 'yes') {
    return false;
  }
  return !isPostgresConfigured();
}

function parseJavaVersionOutput(text: string): {
  ok: boolean;
  version: string | null;
  isOpenJ9: boolean;
} {
  const match = text.match(/version\s+"(\d+)(?:\.(\d+))?[^"]*"/i);
  if (!match) return { ok: false, version: null, isOpenJ9: false };
  const major = Number(match[1]);
  const full = text.match(/version\s+"([^"]+)"/i)?.[1] ?? match[1];
  const isOpenJ9 = /openj9|semeru/i.test(text);
  return { ok: Number.isFinite(major) && major >= 17, version: full, isOpenJ9 };
}

function checkJava21(binPath: string): {
  ok: boolean;
  version: string | null;
  isOpenJ9: boolean;
} {
  try {
    if (binPath !== 'java' && !fs.existsSync(binPath)) {
      return { ok: false, version: null, isOpenJ9: false };
    }
    const res = spawnSync(binPath, ['-version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    if (res.error) {
      return { ok: false, version: null, isOpenJ9: false };
    }
    return parseJavaVersionOutput(`${res.stdout || ''}\n${res.stderr || ''}`);
  } catch {
    return { ok: false, version: null, isOpenJ9: false };
  }
}

async function checkJava21Async(binPath: string): Promise<{
  ok: boolean;
  version: string | null;
  isOpenJ9: boolean;
}> {
  try {
    if (binPath !== 'java' && !fs.existsSync(binPath)) {
      return { ok: false, version: null, isOpenJ9: false };
    }
    const { stdout, stderr } = await execFileAsync(binPath, ['-version'], {
      encoding: 'utf-8',
      timeout: 5000,
    });
    return parseJavaVersionOutput(`${stdout}\n${stderr}`);
  } catch {
    return { ok: false, version: null, isOpenJ9: false };
  }
}

function findExistingJava21(requireOpenJ9 = false): string | null {
  const systemCandidates = [
    process.env.JAVA_BIN,
    'java',
    '/usr/bin/java',
  ].filter((c): c is string => Boolean(c && c.trim()));

  const openJ9Candidates = [
    path.join(ROOT_DIR, 'vendor', 'jre21-openj9', 'bin', 'java'),
    path.join(DATA_DIR, 'jre21-openj9', 'bin', 'java'),
    '/tmp/jre21-openj9/bin/java',
  ];

  const fallbackCandidates = [
    path.join(ROOT_DIR, 'vendor', 'jre21', 'bin', 'java'),
    '/opt/jdk21/bin/java',
    path.join(DATA_DIR, 'jre21', 'bin', 'java'),
    '/tmp/jre21/bin/java',
  ];

  const orderedCandidates = requireOpenJ9
    ? [...(process.env.JAVA_BIN?.trim() ? [process.env.JAVA_BIN.trim()] : []), ...openJ9Candidates]
    : shouldPreferSystemJava()
      ? [...systemCandidates, ...fallbackCandidates, ...openJ9Candidates]
      : [...(process.env.JAVA_BIN?.trim() ? [process.env.JAVA_BIN.trim()] : []), ...openJ9Candidates, ...fallbackCandidates, 'java'];

  for (const candidate of orderedCandidates) {
    const res = checkJava21(candidate);
    if (res.ok && (!requireOpenJ9 || res.isOpenJ9)) {
      resolvedJavaBin = candidate;
      resolvedJavaVersion = res.version;
      resolvedJavaIsOpenJ9 = res.isOpenJ9;
      return candidate;
    }
  }
  return null;
}

async function downloadAndExtractJre21(
  url: string,
  targetDir: string,
  label: string
): Promise<string> {
  const parentDir = path.dirname(targetDir);
  await fsp.mkdir(parentDir, { recursive: true });
  const tarPath = path.join(parentDir, `jre21-${Date.now()}.tar.gz`);
  const extractDir = path.join(parentDir, `jre21-extract-${Date.now()}`);

  try {
    console.log(`[Java21] Downloading ${label}...`);
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status} khi tải ${label}`);
    }
    const bodyStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(bodyStream, fs.createWriteStream(tarPath));

    await fsp.mkdir(extractDir, { recursive: true });
    await execFileAsync('tar', ['-xzf', tarPath, '-C', extractDir, '--strip-components=1'], {
      timeout: 120000,
    });

    await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rename(extractDir, targetDir);

    const javaBin = path.join(targetDir, 'bin', 'java');
    const check = await checkJava21Async(javaBin);
    if (!check.ok) {
      throw new Error(`Không thể xác minh ${label} sau khi giải nén.`);
    }
    resolvedJavaBin = javaBin;
    resolvedJavaVersion = check.version;
    resolvedJavaIsOpenJ9 = check.isOpenJ9;
    console.log(`[Java21] Ready at ${javaBin} (${check.isOpenJ9 ? 'OpenJ9' : 'HotSpot'} ${check.version})`);
    return javaBin;
  } finally {
    await fsp.rm(tarPath, { force: true }).catch(() => {});
    await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function resolveSemeruOpenJ9Url(arch: 'x64' | 'aarch64'): Promise<string> {
  const fallbackUrl = `https://github.com/ibmruntimes/semeru21-binaries/releases/download/jdk-21.0.13.0/ibm-semeru-open-jre_${arch}_linux_21.0.13.0.tar.gz`;
  try {
    const res = await fetch('https://api.github.com/repos/ibmruntimes/semeru21-binaries/releases?per_page=5', {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return fallbackUrl;
    const releases = (await res.json()) as Array<{
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    }>;
    const pattern = new RegExp(`^ibm-semeru-open-jre_${arch}_linux_.*\\.tar\\.gz$`, 'i');
    for (const rel of releases) {
      const match = rel.assets?.find((a) => a.name && pattern.test(a.name) && a.browser_download_url);
      if (match?.browser_download_url) {
        return match.browser_download_url;
      }
    }
  } catch {
    // Fallback to pinned LTS release
  }
  return fallbackUrl;
}

async function installOpenJ9Jre21(targetDir: string): Promise<string> {
  const arch: 'x64' | 'aarch64' = process.arch === 'arm64' ? 'aarch64' : 'x64';
  const url = await resolveSemeruOpenJ9Url(arch);
  return downloadAndExtractJre21(url, targetDir, `IBM Semeru OpenJ9 JRE 21 (${arch})`);
}

async function installTemurinJre21(targetDir: string): Promise<string> {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
  const url = `https://api.adoptium.net/v3/binary/latest/21/ga/linux/${arch}/jre/hotspot/normal/eclipse`;
  return downloadAndExtractJre21(url, targetDir, `OpenJDK 21 HotSpot JRE (${arch})`);
}

function ensureJava21Binary(): Promise<string> {
  if (resolvedJavaBin && (resolvedJavaBin === 'java' || fs.existsSync(resolvedJavaBin))) {
    return Promise.resolve(resolvedJavaBin);
  }
  const preferSystem = shouldPreferSystemJava();
  const existing = findExistingJava21(!preferSystem);
  if (existing) {
    console.log(
      `[Java] Using ${existing} (${resolvedJavaIsOpenJ9 ? 'OpenJ9' : 'OpenJDK'} ${resolvedJavaVersion ?? 'unknown'})`
    );
    return Promise.resolve(existing);
  }
  if (!javaBootstrapPromise) {
    javaBootstrapPromise = (async () => {
      if (preferSystem) {
        try {
          return await installTemurinJre21(path.join(DATA_DIR, 'jre21'));
        } catch (err) {
          console.warn('[Java] Temurin JRE install failed in DATA_DIR, trying /tmp:', err instanceof Error ? err.message : err);
          return await installTemurinJre21('/tmp/jre21');
        }
      }
      try {
        return await installOpenJ9Jre21(path.join(DATA_DIR, 'jre21-openj9'));
      } catch (err) {
        console.warn('[Java21] OpenJ9 install failed in DATA_DIR, trying /tmp:', err instanceof Error ? err.message : err);
        try {
          return await installOpenJ9Jre21('/tmp/jre21-openj9');
        } catch {
          const fallbackExisting = findExistingJava21(false);
          if (fallbackExisting) return fallbackExisting;
          try {
            return await installTemurinJre21(path.join(DATA_DIR, 'jre21'));
          } catch {
            return await installTemurinJre21('/tmp/jre21');
          }
        }
      }
    })().catch((err) => {
      javaBootstrapPromise = null;
      throw err;
    });
  }
  return javaBootstrapPromise;
}

async function ensureLocalRuntimeDirs(): Promise<void> {
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });
  await fsp.mkdir(SESSION_JARS_DIR, { recursive: true });
  await fsp.mkdir(RMS_ROOT_DIR, { recursive: true });
  await fsp.mkdir(SHARE_CLASSES_DIR, { recursive: true }).catch(() => {});
  ensureFontConfigFile();
  ensureJavaFontPropertiesFile();
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function ensureFontConfigFile(): string {
  const fontConfigDir = path.join(DATA_DIR, 'fontconfig');
  const fontCacheDir = path.join(fontConfigDir, 'cache');
  const fontConfigFile = path.join(fontConfigDir, 'fonts.conf');
  fs.mkdirSync(fontCacheDir, { recursive: true });

  const dirs = [
    ...(fs.existsSync(VENDOR_FONTS_DIR) ? [VENDOR_FONTS_DIR] : []),
    ...(fs.existsSync('/usr/share/fonts') ? ['/usr/share/fonts'] : []),
  ];

  const xml = `<?xml version="1.0"?>
<fontconfig>
${dirs.map((d) => `  <dir>${escapeXml(d)}</dir>`).join('\n')}
  <cachedir>${escapeXml(fontCacheDir)}</cachedir>
  <alias>
    <family>sans-serif</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>SansSerif</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Dialog</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>serif</family>
    <prefer><family>DejaVu Serif</family></prefer>
  </alias>
  <alias>
    <family>Serif</family>
    <prefer><family>DejaVu Serif</family></prefer>
  </alias>
  <alias>
    <family>monospace</family>
    <prefer><family>DejaVu Sans Mono</family></prefer>
  </alias>
  <alias>
    <family>Monospaced</family>
    <prefer><family>DejaVu Sans Mono</family></prefer>
  </alias>
  <alias>
    <family>DialogInput</family>
    <prefer><family>DejaVu Sans Mono</family></prefer>
  </alias>
</fontconfig>
`;
  fs.writeFileSync(fontConfigFile, xml, 'utf-8');
  return fontConfigFile;
}

function ensureJavaFontPropertiesFile(): string {
  const fontConfigDir = path.join(DATA_DIR, 'fontconfig');
  const fontPropsFile = path.join(fontConfigDir, 'fontconfig.properties');
  fs.mkdirSync(fontConfigDir, { recursive: true });

  const sans = path.join(VENDOR_FONTS_DIR, 'DejaVuSans.ttf');
  const sansBold = path.join(VENDOR_FONTS_DIR, 'DejaVuSans-Bold.ttf');
  const serif = path.join(VENDOR_FONTS_DIR, 'DejaVuSerif.ttf');
  const serifBold = path.join(VENDOR_FONTS_DIR, 'DejaVuSerif-Bold.ttf');
  const mono = path.join(VENDOR_FONTS_DIR, 'DejaVuSansMono.ttf');
  const monoBold = path.join(VENDOR_FONTS_DIR, 'DejaVuSansMono-Bold.ttf');

  const esc = (p: string) => p.replace(/\\/g, '\\\\').replace(/:/g, '\\:');

  const props = `version=1
sequence.allfonts=alphabetic
sequence.allfonts.UTF-8=alphabetic
sequence.allfonts.ISO-8859-1=alphabetic
sequence.allfonts.US-ASCII=alphabetic
sequence.allfonts.ANSI_X3.4-1968=alphabetic
sequence.fallback=alphabetic

allfonts.alphabetic=-misc-dejavu sans-medium-r-normal--0-0-0-0-p-0-iso10646-1

serif.plain.alphabetic=-misc-dejavu serif-medium-r-normal--0-0-0-0-p-0-iso10646-1
serif.bold.alphabetic=-misc-dejavu serif-bold-r-normal--0-0-0-0-p-0-iso10646-1
serif.italic.alphabetic=-misc-dejavu serif-medium-r-normal--0-0-0-0-p-0-iso10646-1
serif.bolditalic.alphabetic=-misc-dejavu serif-bold-r-normal--0-0-0-0-p-0-iso10646-1

sansserif.plain.alphabetic=-misc-dejavu sans-medium-r-normal--0-0-0-0-p-0-iso10646-1
sansserif.bold.alphabetic=-misc-dejavu sans-bold-r-normal--0-0-0-0-p-0-iso10646-1
sansserif.italic.alphabetic=-misc-dejavu sans-medium-r-normal--0-0-0-0-p-0-iso10646-1
sansserif.bolditalic.alphabetic=-misc-dejavu sans-bold-r-normal--0-0-0-0-p-0-iso10646-1

monospaced.plain.alphabetic=-misc-dejavu sans mono-medium-r-normal--0-0-0-0-m-0-iso10646-1
monospaced.bold.alphabetic=-misc-dejavu sans mono-bold-r-normal--0-0-0-0-m-0-iso10646-1
monospaced.italic.alphabetic=-misc-dejavu sans mono-medium-r-normal--0-0-0-0-m-0-iso10646-1
monospaced.bolditalic.alphabetic=-misc-dejavu sans mono-bold-r-normal--0-0-0-0-m-0-iso10646-1

dialog.plain.alphabetic=-misc-dejavu sans-medium-r-normal--0-0-0-0-p-0-iso10646-1
dialog.bold.alphabetic=-misc-dejavu sans-bold-r-normal--0-0-0-0-p-0-iso10646-1
dialog.italic.alphabetic=-misc-dejavu sans-medium-r-normal--0-0-0-0-p-0-iso10646-1
dialog.bolditalic.alphabetic=-misc-dejavu sans-bold-r-normal--0-0-0-0-p-0-iso10646-1

dialoginput.plain.alphabetic=-misc-dejavu sans mono-medium-r-normal--0-0-0-0-m-0-iso10646-1
dialoginput.bold.alphabetic=-misc-dejavu sans mono-bold-r-normal--0-0-0-0-m-0-iso10646-1
dialoginput.italic.alphabetic=-misc-dejavu sans mono-medium-r-normal--0-0-0-0-m-0-iso10646-1
dialoginput.bolditalic.alphabetic=-misc-dejavu sans mono-bold-r-normal--0-0-0-0-m-0-iso10646-1

filename.-misc-dejavu_sans-medium-r-normal--0-0-0-0-p-0-iso10646-1=${esc(sans)}
filename.-misc-dejavu_sans-bold-r-normal--0-0-0-0-p-0-iso10646-1=${esc(sansBold)}
filename.-misc-dejavu_serif-medium-r-normal--0-0-0-0-p-0-iso10646-1=${esc(serif)}
filename.-misc-dejavu_serif-bold-r-normal--0-0-0-0-p-0-iso10646-1=${esc(serifBold)}
filename.-misc-dejavu_sans_mono-medium-r-normal--0-0-0-0-m-0-iso10646-1=${esc(mono)}
filename.-misc-dejavu_sans_mono-bold-r-normal--0-0-0-0-m-0-iso10646-1=${esc(monoBold)}

awtfontpath.alphabetic=${esc(VENDOR_FONTS_DIR)}
`;
  fs.writeFileSync(fontPropsFile, props, 'utf-8');
  return fontPropsFile;
}

function hasSystemFontconfig(): boolean {
  return [
    '/lib/x86_64-linux-gnu/libfontconfig.so.1',
    '/usr/lib/x86_64-linux-gnu/libfontconfig.so.1',
    '/usr/lib64/libfontconfig.so.1',
    '/usr/lib/libfontconfig.so.1',
  ].some((p) => fs.existsSync(p));
}

function buildJavaRuntimeEnv(fontConfigFile: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TZ: 'Asia/Ho_Chi_Minh',
    HOME: DATA_DIR,
    XDG_CACHE_HOME: path.join(DATA_DIR, 'cache'),
    FONTCONFIG_FILE: fontConfigFile,
    FONTCONFIG_PATH: path.dirname(fontConfigFile),
  };
}

function getSessionElapsedMs(s: { status: string; accumulatedRunMs: number; activeRunStartedAt: number | null }, now = Date.now()): number {
  const currentSegment =
    s.status === 'running' && s.activeRunStartedAt !== null
      ? Math.max(0, now - s.activeRunStartedAt)
      : 0;
  return Math.max(0, s.accumulatedRunMs + currentSegment);
}

function freezeSessionRuntime(s: EmulatorSessionRecord, now = Date.now()): void {
  if (s.activeRunStartedAt !== null) {
    s.accumulatedRunMs += Math.max(0, now - s.activeRunStartedAt);
    s.activeRunStartedAt = null;
  }
}

function parseManifestText(rawText: string): Record<string, string> {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const unfolded: string[] = [];
  for (const line of normalized.split('\n')) {
    if (line.startsWith(' ') && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else if (line.trim().length > 0) {
      unfolded.push(line);
    }
  }
  const result: Record<string, string> = {};
  for (const line of unfolded) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      result[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  return result;
}

function bytesToDataUrl(bytes: Uint8Array, filePath: string): string {
  const lower = filePath.toLowerCase();
  const mime =
    lower.endsWith('.jpg') || lower.endsWith('.jpeg')
      ? 'image/jpeg'
      : lower.endsWith('.gif')
        ? 'image/gif'
        : 'image/png';
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

function parseJarBuffer(buffer: Buffer, fileName: string) {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new Error('Không thể giải nén tệp .jar. Vui lòng kiểm tra định dạng ZIP/JAR hợp lệ.');
  }

  const entries = new Map<string, Uint8Array>();
  let classCount = 0;

  for (const [entryPath, bytes] of Object.entries(files)) {
    if (!entryPath.endsWith('/')) {
      const normalized = entryPath.replace(/^\/+/, '');
      entries.set(normalized, bytes);
      if (normalized.endsWith('.class')) {
        classCount++;
      }
    }
  }

  const findEntry = (target: string): { path: string; bytes: Uint8Array } | null => {
    const clean = target.replace(/^\/+/, '');
    const exact = entries.get(clean);
    if (exact) return { path: clean, bytes: exact };
    const lower = clean.toLowerCase();
    for (const [k, v] of entries.entries()) {
      if (k.toLowerCase() === lower) return { path: k, bytes: v };
    }
    return null;
  };

  const manifestEntry = findEntry('META-INF/MANIFEST.MF');
  const manifest = manifestEntry
    ? parseManifestText(Buffer.from(manifestEntry.bytes).toString('utf-8'))
    : {};

  const midlets: DbMidletDescriptor[] = [];
  for (let i = 1; i <= 16; i++) {
    const val = manifest[`MIDlet-${i}`];
    if (!val) break;
    const parts = val.split(',').map((s) => s.trim());
    if (parts.length >= 3) {
      midlets.push({ name: parts[0], icon: parts[1], className: parts[2] });
    } else if (parts.length === 2) {
      midlets.push({ name: parts[0], icon: '', className: parts[1] });
    }
  }

  const fallbackName = fileName.replace(/\.(jar\.zip|jar|jad)$/i, '');
  const name = manifest['MIDlet-Name'] || midlets[0]?.name || fallbackName;
  const vendor = manifest['MIDlet-Vendor'] || 'Không rõ nhà phát hành';
  const version = manifest['MIDlet-Version'] || '1.0.0';
  const mainClass = midlets[0]?.className || manifest['Main-Class'] || '';

  const iconCandidate = manifest['MIDlet-Icon'] || midlets[0]?.icon || '';
  let iconDataUrl: string | null = null;
  if (iconCandidate) {
    const foundIcon = findEntry(iconCandidate);
    if (foundIcon) {
      iconDataUrl = bytesToDataUrl(foundIcon.bytes, foundIcon.path);
    }
  }
  if (!iconDataUrl) {
    for (const [k, v] of entries.entries()) {
      if (/^(icon|i|logo).*\.png$/i.test(k.split('/').pop() || '')) {
        iconDataUrl = bytesToDataUrl(v, k);
        break;
      }
    }
  }

  return {
    name,
    vendor,
    version,
    mainClass,
    iconDataUrl,
    classCount,
    midlets,
  };
}

function toPublicGame(g: DbStoredGameMeta) {
  return {
    id: g.id,
    name: g.name,
    vendor: g.vendor,
    version: g.version,
    mainClass: g.mainClass,
    fileName: g.fileName,
    fileSize: g.fileSize,
    iconDataUrl: g.iconDataUrl,
    uploadedAt: g.uploadedAt,
    classCount: g.classCount,
    midlets: g.midlets,
  };
}

const PROC_PAGE_SIZE_BYTES = 4096;

async function readProcessRssBytes(pid: number | undefined): Promise<number | null> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = await fsp.readFile(`/proc/${pid}/statm`, 'utf-8');
    const parts = raw.trim().split(/\s+/);
    const rssPages = Number(parts[1]);
    if (Number.isFinite(rssPages) && rssPages >= 0) {
      return rssPages * PROC_PAGE_SIZE_BYTES;
    }
  } catch {
    // Process may have exited
  }
  return null;
}

async function readTotalProcessRssBytes(): Promise<number | null> {
  try {
    const entries = await fsp.readdir('/proc');
    const pids = entries.filter((name) => /^\d+$/.test(name));
    if (pids.length === 0) return null;

    const sizes = await Promise.all(
      pids.map(async (pidStr) => {
        try {
          const raw = await fsp.readFile(`/proc/${pidStr}/statm`, 'utf-8');
          const parts = raw.trim().split(/\s+/);
          const rssPages = Number(parts[1]);
          return Number.isFinite(rssPages) && rssPages >= 0
            ? rssPages * PROC_PAGE_SIZE_BYTES
            : 0;
        } catch {
          return 0;
        }
      })
    );

    let total = 0;
    for (const s of sizes) {
      total += s;
    }
    return total > 0 ? total : null;
  } catch {
    return null;
  }
}

const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

function isExternalIpv4Bytes(b0: number, b1: number, b2: number, b3: number): boolean {
  if (b0 === 0 || b0 === 127) return false; // 0.0.0.0/8, 127.0.0.0/8 loopback
  if (b0 === 169 && b1 === 254) return false; // 169.254.0.0/16 link-local
  return (b0 | b1 | b2 | b3) !== 0;
}

function isExternalProcRemoteAddress(remoteAddr: string, isV6: boolean): boolean {
  const colonIdx = remoteAddr.indexOf(':');
  if (colonIdx <= 0) return false;
  const ipHex = remoteAddr.slice(0, colonIdx);
  const port = Number.parseInt(remoteAddr.slice(colonIdx + 1), 16);
  if (!Number.isFinite(port) || port <= 0 || port === 53) {
    return false;
  }

  if (!isV6) {
    if (ipHex.length !== 8) return false;
    const raw = Buffer.from(ipHex, 'hex');
    if (raw.length !== 4) return false;
    const b0 = IS_LITTLE_ENDIAN ? raw[3] : raw[0];
    const b1 = IS_LITTLE_ENDIAN ? raw[2] : raw[1];
    const b2 = IS_LITTLE_ENDIAN ? raw[1] : raw[2];
    const b3 = IS_LITTLE_ENDIAN ? raw[0] : raw[3];
    return isExternalIpv4Bytes(b0, b1, b2, b3);
  }

  if (ipHex.length !== 32) return false;
  const bytes = new Uint8Array(16);
  for (let w = 0; w < 4; w++) {
    const wordBuf = Buffer.from(ipHex.slice(w * 8, w * 8 + 8), 'hex');
    if (wordBuf.length !== 4) return false;
    const base = w * 4;
    if (IS_LITTLE_ENDIAN) {
      bytes[base] = wordBuf[3];
      bytes[base + 1] = wordBuf[2];
      bytes[base + 2] = wordBuf[1];
      bytes[base + 3] = wordBuf[0];
    } else {
      bytes[base] = wordBuf[0];
      bytes[base + 1] = wordBuf[1];
      bytes[base + 2] = wordBuf[2];
      bytes[base + 3] = wordBuf[3];
    }
  }

  let anyNonZero = false;
  for (let i = 0; i < 16; i++) {
    if (bytes[i] !== 0) {
      anyNonZero = true;
      break;
    }
  }
  if (!anyNonZero) return false; // ::

  // ::1 loopback
  let isLoopbackV6 = bytes[15] === 1;
  for (let i = 0; i < 15 && isLoopbackV6; i++) {
    if (bytes[i] !== 0) isLoopbackV6 = false;
  }
  if (isLoopbackV6) return false;

  // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false;

  // ::ffff:A.B.C.D IPv4-mapped IPv6
  let isV4Mapped = bytes[10] === 0xff && bytes[11] === 0xff;
  for (let i = 0; i < 10 && isV4Mapped; i++) {
    if (bytes[i] !== 0) isV4Mapped = false;
  }
  if (isV4Mapped) {
    return isExternalIpv4Bytes(bytes[12], bytes[13], bytes[14], bytes[15]);
  }

  return true;
}

async function readProcessNetworkConnected(pid: number | undefined): Promise<boolean> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const fdDir = `/proc/${pid}/fd`;
    const fdNames = await fsp.readdir(fdDir);
    if (fdNames.length === 0) return false;

    const sockInodes = new Set<string>();
    await Promise.all(
      fdNames.map(async (fd) => {
        try {
          const target = await fsp.readlink(`${fdDir}/${fd}`);
          const match = target.match(/^socket:\[(\d+)\]$/);
          if (match) {
            sockInodes.add(match[1]);
          }
        } catch {
          // Ignore closing fds
        }
      })
    );
    if (sockInodes.size === 0) return false;

    const procTables: Array<{ file: string; isV6: boolean }> = [
      { file: `/proc/${pid}/net/tcp`, isV6: false },
      { file: `/proc/${pid}/net/tcp6`, isV6: true },
      { file: `/proc/${pid}/net/udp`, isV6: false },
      { file: `/proc/${pid}/net/udp6`, isV6: true },
    ];

    for (const table of procTables) {
      let raw: string;
      try {
        raw = await fsp.readFile(table.file, 'utf-8');
      } catch {
        continue;
      }
      const lines = raw.split('\n');
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const cols = line.split(/\s+/);
        if (cols.length < 10) continue;
        const inode = cols[9];
        if (!sockInodes.has(inode)) continue;
        // '01' = TCP_ESTABLISHED / connected UDP socket
        if (cols[3] !== '01') continue;
        if (isExternalProcRemoteAddress(cols[2], table.isV6)) {
          return true;
        }
      }
    }
  } catch {
    // Process may have exited
  }
  return false;
}

function toPublicSession(
  s: {
    sessionId: string;
    gameId: string;
    gameName: string;
    sessionName: string | null;
    startedAt: number;
    accumulatedRunMs: number;
    activeRunStartedAt: number | null;
    status: 'running' | 'stopped' | 'error';
    lastErrorLog: string | null;
    screenWidth?: number;
    screenHeight?: number;
  },
  viewerCount = 0,
  ramBytes: number | null = null,
  networkConnected = false
) {
  return {
    sessionId: s.sessionId,
    gameId: s.gameId,
    gameName: s.gameName,
    sessionName: s.sessionName ?? null,
    startedAt: s.startedAt,
    elapsedMs: getSessionElapsedMs(s),
    status: s.status,
    lastErrorLog: s.status === 'error' ? s.lastErrorLog : null,
    viewerCount,
    ramBytes: s.status === 'running' ? ramBytes : null,
    networkConnected: s.status === 'running' ? networkConnected : false,
    screenWidth: s.screenWidth ?? 352,
    screenHeight: s.screenHeight ?? 416,
  };
}

function getSessionJarPath(sessionId: string): string {
  return path.join(SESSION_JARS_DIR, `${sessionId}.jar`);
}

function getSessionRmsDir(sessionId: string): string {
  return path.join(RMS_ROOT_DIR, sessionId);
}

async function collectRmsFiles(
  rmsDir: string,
  previousSignature?: string
): Promise<{ changed: boolean; files: DbRmsFileRecord[]; signature: string }> {
  const metaList: Array<{ rel: string; fullPath: string; updatedAt: number }> = [];
  const sigParts: string[] = [];

  async function walk(currentDir: string, prefix: string): Promise<void> {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, rel);
      } else if (entry.isFile()) {
        const st = await fsp.stat(fullPath).catch(() => null);
        if (st) {
          const updatedAt = Math.round(st.mtimeMs || Date.now());
          metaList.push({ rel, fullPath, updatedAt });
          sigParts.push(`${rel}:${st.size}:${updatedAt}`);
        }
      }
    }
  }

  await walk(rmsDir, '');
  const signature = sigParts.join('|');
  if (previousSignature !== undefined && signature === previousSignature) {
    return { changed: false, files: [], signature };
  }

  const files: DbRmsFileRecord[] = [];
  for (const item of metaList) {
    const content = await fsp.readFile(item.fullPath).catch(() => null);
    if (content) {
      files.push({
        relativePath: item.rel,
        content,
        updatedAt: item.updatedAt,
      });
    }
  }
  return { changed: true, files, signature };
}

async function persistSessionRms(session: EmulatorSessionRecord, force = false): Promise<boolean> {
  if (!fs.existsSync(session.rmsDir)) return false;
  const { changed, files, signature } = await collectRmsFiles(
    session.rmsDir,
    force ? undefined : session.lastRmsSignature
  );
  if (!force && !changed) {
    return false;
  }
  await syncSessionRmsFiles(session.sessionId, files);
  session.lastRmsSignature = signature;
  return true;
}

async function persistSessionSnapshot(
  session: EmulatorSessionRecord,
  forceRms = false,
  stoppedAlertSentAt?: number | null
): Promise<void> {
  await Promise.all([
    updateSessionRecord(session.sessionId, {
      sessionName: session.sessionName,
      startedAt: session.startedAt,
      accumulatedRunMs: session.accumulatedRunMs,
      activeRunStartedAt: session.activeRunStartedAt,
      status: session.status,
      lastErrorLog: session.lastErrorLog,
      ...(stoppedAlertSentAt !== undefined ? { stoppedAlertSentAt } : {}),
    }).catch((err) => {
      console.error(`[Session ${session.sessionId}] Snapshot update error:`, err);
    }),
    persistSessionRms(session, forceRms).catch((err) => {
      console.error(`[Session ${session.sessionId}] RMS sync error:`, err);
    }),
  ]);
}

async function materializeSessionAssets(
  sessionId: string,
  jarPath: string,
  rmsDir: string,
  jarData: Buffer
): Promise<string> {
  await ensureLocalRuntimeDirs();
  await fsp.mkdir(path.dirname(jarPath), { recursive: true });
  await fsp.writeFile(jarPath, jarData);

  await fsp.mkdir(rmsDir, { recursive: true });
  const dbRmsFiles = await loadSessionRmsFiles(sessionId);
  const resolvedRoot = path.resolve(rmsDir);
  const sigParts: string[] = [];

  for (const item of dbRmsFiles) {
    const cleanRel = item.relativePath.replace(/^\/+/, '');
    const targetPath = path.resolve(rmsDir, cleanRel);
    if (!targetPath.startsWith(resolvedRoot + path.sep)) {
      continue;
    }
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, item.content);
    const st = await fsp.stat(targetPath).catch(() => null);
    sigParts.push(`${cleanRel}:${item.content.byteLength}:${Math.round(st?.mtimeMs ?? item.updatedAt)}`);
  }

  return sigParts.join('|');
}

function hydrateInMemorySession(meta: DbSessionMeta): EmulatorSessionRecord {
  const existing = sessions.get(meta.sessionId);
  if (existing) {
    return existing;
  }
  const record: EmulatorSessionRecord = {
    sessionId: meta.sessionId,
    userUid: meta.userUid,
    gameId: meta.gameId,
    gameName: meta.gameName,
    sessionName: meta.sessionName,
    jarPath: getSessionJarPath(meta.sessionId),
    rmsDir: getSessionRmsDir(meta.sessionId),
    startedAt: meta.startedAt,
    accumulatedRunMs: meta.accumulatedRunMs,
    activeRunStartedAt: meta.activeRunStartedAt,
    status: meta.status,
    lastErrorLog: meta.lastErrorLog,
    latestFrame: null,
    child: null,
    subscribers: new Set(),
    activeViewers: new Set(),
    skippedFrameViewers: new Set(),
    streamingEnabled: false,
    encodeHeld: false,
    compactMode: false,
    lastCongestedAt: 0,
    explicitStop: false,
    rmsSyncTimer: null,
    lastRmsSignature: '',
    screenWidth: 352,
    screenHeight: 416,
  };
  sessions.set(meta.sessionId, record);
  return record;
}

function clearSessionRmsTimer(session: EmulatorSessionRecord): void {
  if (session.rmsSyncTimer) {
    clearInterval(session.rmsSyncTimer);
    session.rmsSyncTimer = null;
  }
}

function broadcastJson(session: EmulatorSessionRecord, payload: Record<string, unknown>): void {
  const text = JSON.stringify(payload);
  for (const client of session.subscribers) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(text);
    }
  }
}

const WS_BACKPRESSURE_HIGH_BYTES = 96 * 1024;
const WS_BACKPRESSURE_LOW_BYTES = 48 * 1024;
const MAX_IN_FLIGHT_FRAMES = 5;

const viewerStreamStates = new WeakMap<
  WebSocket,
  {
    sentSeq: number;
    ackedSeq: number;
    lastSentAt: number;
    lastAckAt: number;
  }
>();

function getViewerStreamState(ws: WebSocket) {
  let state = viewerStreamStates.get(ws);
  if (!state) {
    state = {
      sentSeq: 0,
      ackedSeq: 0,
      lastSentAt: 0,
      lastAckAt: Date.now(),
    };
    viewerStreamStates.set(ws, state);
  }
  return state;
}

function canSendFrameToViewer(ws: WebSocket): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > WS_BACKPRESSURE_HIGH_BYTES) return false;
  const st = getViewerStreamState(ws);
  return st.sentSeq - st.ackedSeq < MAX_IN_FLIGHT_FRAMES;
}

function sendBinaryFrameToViewer(
  session: EmulatorSessionRecord,
  ws: WebSocket,
  frame: Buffer
): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const st = getViewerStreamState(ws);
  st.sentSeq += 1;
  st.lastSentAt = Date.now();
  session.skippedFrameViewers.delete(ws);
  ws.send(frame, { binary: true });
  return true;
}

const COMPACT_RELEASE_DELAY_MS = 1500;

function writeBridgeCommand(session: EmulatorSessionRecord, command: string): void {
  const proc = session.child;
  if (!proc || proc.killed || !proc.stdin.writable) {
    return;
  }
  try {
    proc.stdin.write(command);
  } catch {
    // Ignore pipe write errors on exiting child
  }
}

function syncSessionThrottleState(session: EmulatorSessionRecord): void {
  if (!session.streamingEnabled || session.activeViewers.size === 0) {
    session.encodeHeld = false;
    session.compactMode = false;
    session.lastCongestedAt = 0;
    return;
  }

  let openActiveCount = 0;
  let anyReady = false;
  let anyCongested = false;

  for (const client of session.activeViewers) {
    if (client.readyState !== WebSocket.OPEN) continue;
    openActiveCount += 1;
    if (canSendFrameToViewer(client)) {
      anyReady = true;
    }
    const st = getViewerStreamState(client);
    if (
      session.skippedFrameViewers.has(client) ||
      client.bufferedAmount > WS_BACKPRESSURE_LOW_BYTES ||
      st.sentSeq - st.ackedSeq >= 3
    ) {
      anyCongested = true;
    }
  }

  const shouldHold = openActiveCount > 0 && !anyReady;
  if (shouldHold !== session.encodeHeld) {
    session.encodeHeld = shouldHold;
    writeBridgeCommand(session, shouldHold ? 'HOLD:1\n' : 'HOLD:0\n');
  }

  const now = Date.now();
  if (anyCongested) {
    session.lastCongestedAt = now;
    if (!session.compactMode) {
      session.compactMode = true;
      writeBridgeCommand(session, 'COMPACT:1\n');
    }
  } else if (session.compactMode && now - session.lastCongestedAt >= COMPACT_RELEASE_DELAY_MS) {
    session.compactMode = false;
    writeBridgeCommand(session, 'COMPACT:0\n');
  }
}

function syncSessionStreamMode(session: EmulatorSessionRecord): void {
  const shouldStream = session.activeViewers.size > 0;
  if (session.streamingEnabled === shouldStream) {
    return;
  }
  session.streamingEnabled = shouldStream;
  session.encodeHeld = false;
  if (!shouldStream) {
    session.compactMode = false;
    session.lastCongestedAt = 0;
    session.skippedFrameViewers.clear();
  }
  writeBridgeCommand(session, shouldStream ? 'STREAM:1\n' : 'STREAM:0\n');
}

function attachProcessToSession(session: EmulatorSessionRecord): void {
  clearSessionRmsTimer(session);
  fs.mkdirSync(session.rmsDir, { recursive: true });
  session.explicitStop = false;
  session.status = 'running';
  if (session.activeRunStartedAt === null) {
    session.activeRunStartedAt = Date.now();
  }
  session.lastErrorLog = null;
  session.latestFrame = null;
  session.skippedFrameViewers.clear();
  session.encodeHeld = false;
  session.compactMode = false;
  session.lastCongestedAt = 0;

  const initialStream = session.activeViewers.size > 0;
  session.streamingEnabled = initialStream;

  const javaBin = resolvedJavaBin || findExistingJava21() || 'java';
  const fontConfigFile = ensureFontConfigFile();
  const fontPropertiesFile = ensureJavaFontPropertiesFile();
  let openJ9ShareClassesFlags: string[] = ['-Xshareclasses:none'];
  if (resolvedJavaIsOpenJ9 && !SHARE_CLASSES_DIR.includes(',')) {
    try {
      fs.mkdirSync(SHARE_CLASSES_DIR, { recursive: true });
      fs.accessSync(SHARE_CLASSES_DIR, fs.constants.W_OK);
      openJ9ShareClassesFlags = [
        `-Xshareclasses:name=microemu,nonfatal,silent,cacheDir=${SHARE_CLASSES_DIR}`,
        '-Xscmx24m',
      ];
    } catch {
      // Fallback safely to -Xshareclasses:none if cache directory is not writable
    }
  }
  const jvmMemoryFlags = resolvedJavaIsOpenJ9
    ? [
        '-Xms8m',
        '-Xmx256m',
        '-Xtune:virtualized',
        ...openJ9ShareClassesFlags,
        '-Xdisableexplicitgc',
        '-Xss256k',
        '-XX:+IdleTuningGcOnIdle',
        '-XX:+IdleTuningCompactOnIdle',
        '-XX:IdleTuningMinIdleWaitTime=45',
      ]
    : [
        '-Xms8m',
        '-Xmx256m',
        '-XX:+UseSerialGC',
        '-XX:+DisableExplicitGC',
        '-XX:TieredStopAtLevel=1',
        '-Xss256k',
      ];
  const child = spawn(
    javaBin,
    [
      '-Djava.awt.headless=true',
      '-Dfile.encoding=UTF-8',
      '-Duser.timezone=Asia/Ho_Chi_Minh',
      `-Dsun.awt.fontconfig=${fontPropertiesFile}`,
      `-Dsun.java2d.fontpath=${VENDOR_FONTS_DIR}`,
      '-Djava.net.preferIPv4Stack=true',
      '-Dhttps.protocols=TLSv1.3,TLSv1.2',
      '-Djdk.tls.client.protocols=TLSv1.3,TLSv1.2',
      '-Dsun.net.client.defaultConnectTimeout=15000',
      '-Dsun.net.client.defaultReadTimeout=30000',
      `-Dmicroemu.initialStream=${initialStream ? 'true' : 'false'}`,
      `-Dmicroemu.screenWidth=${session.screenWidth}`,
      `-Dmicroemu.screenHeight=${session.screenHeight}`,
      '--add-opens=java.base/java.lang=ALL-UNNAMED',
      '--add-opens=java.base/java.net=ALL-UNNAMED',
      '--add-opens=java.desktop/java.awt=ALL-UNNAMED',
      ...jvmMemoryFlags,
      '-cp',
      MICROEMU_CLASSPATH,
      'MicroEmuWebBridge',
      session.jarPath,
      session.rmsDir,
    ],
    {
      cwd: ROOT_DIR,
      env: buildJavaRuntimeEnv(fontConfigFile),
    }
  );

  session.child = child;

  // Stat-first RMS check every 15s; DB metadata checkpoint every 60s or when RMS changes
  let rmsSyncTick = 0;
  session.rmsSyncTimer = setInterval(() => {
    if (session.child !== child || session.status !== 'running') {
      return;
    }
    rmsSyncTick += 1;
    void (async () => {
      const rmsChanged = await persistSessionRms(session, false).catch((err) => {
        console.error(`[Session ${session.sessionId}] RMS sync error:`, err);
        return false;
      });
      if (rmsChanged || rmsSyncTick % 4 === 0) {
        await updateSessionRecord(session.sessionId, {
          sessionName: session.sessionName,
          startedAt: session.startedAt,
          accumulatedRunMs: session.accumulatedRunMs,
          activeRunStartedAt: session.activeRunStartedAt,
          status: session.status,
          lastErrorLog: session.lastErrorLog,
        }).catch((err) => {
          console.error(`[Session ${session.sessionId}] Snapshot update error:`, err);
        });
      }
    })();
  }, 15000);

  // Low-copy chunk queue for binary length-prefixed PNG frames from Java stdout
  const pendingChunks: Buffer[] = [];
  let pendingBytes = 0;

  const readFrameLenFromPending = (): number => {
    const first = pendingChunks[0];
    if (first.length >= 4) {
      return first.readInt32BE(0);
    }
    let header = 0;
    let remaining = 4;
    for (let i = 0; i < pendingChunks.length && remaining > 0; i++) {
      const c = pendingChunks[i];
      for (let j = 0; j < c.length && remaining > 0; j++) {
        header = (header << 8) | c[j];
        remaining -= 1;
      }
    }
    return header | 0;
  };

  const extractFrameFromPending = (frameLen: number): Buffer => {
    const totalNeeded = 4 + frameLen;
    const first = pendingChunks[0];
    if (first.length >= totalNeeded) {
      const frame = first.subarray(4, totalNeeded);
      if (first.length === totalNeeded) {
        pendingChunks.shift();
      } else {
        pendingChunks[0] = first.subarray(totalNeeded);
      }
      pendingBytes -= totalNeeded;
      return frame;
    }
    const frame = Buffer.allocUnsafe(frameLen);
    let skip = 4;
    let written = 0;
    while (written < frameLen && pendingChunks.length > 0) {
      const c = pendingChunks[0];
      if (skip >= c.length) {
        skip -= c.length;
        pendingBytes -= c.length;
        pendingChunks.shift();
        continue;
      }
      const avail = c.length - skip;
      const toCopy = Math.min(avail, frameLen - written);
      c.copy(frame, written, skip, skip + toCopy);
      written += toCopy;
      const consumed = skip + toCopy;
      skip = 0;
      if (consumed === c.length) {
        pendingChunks.shift();
      } else {
        pendingChunks[0] = c.subarray(consumed);
      }
      pendingBytes -= consumed;
    }
    return frame;
  };

  child.stdout.on('data', (chunk: Buffer) => {
    if (chunk.length === 0) return;
    pendingChunks.push(chunk);
    pendingBytes += chunk.length;

    while (pendingBytes >= 4) {
      const frameLen = readFrameLenFromPending();
      if (frameLen <= 0 || frameLen > 5_000_000) {
        pendingChunks.length = 0;
        pendingBytes = 0;
        break;
      }
      if (pendingBytes < 4 + frameLen) {
        break;
      }
      const pngFrame = extractFrameFromPending(frameLen);
      session.latestFrame = pngFrame;

      for (const client of session.activeViewers) {
        if (client.readyState !== WebSocket.OPEN) continue;
        if (!canSendFrameToViewer(client)) {
          session.skippedFrameViewers.add(client);
          continue;
        }
        sendBinaryFrameToViewer(session, client, pngFrame);
      }
      syncSessionThrottleState(session);
    }
  });

  let lastStderrFailure: string | null = null;

  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8').trim();
    if (!text) return;
    if (/Creating thread with no MIDlet context/i.test(text)) {
      return;
    }
    if (/Exception|Error|ClassNotFoundException|NoClassDefFoundError|FATAL|OutOfMemoryError/i.test(text)) {
      lastStderrFailure = text.slice(-400);
    }
  });

  child.on('exit', (code, signal) => {
    if (session.child !== child) {
      return;
    }
    session.child = null;
    clearSessionRmsTimer(session);
    if (session.explicitStop) {
      return;
    }
    const stoppedAt = Date.now();
    freezeSessionRuntime(session, stoppedAt);
    if (code !== 0 || signal) {
      session.status = 'error';
      session.lastErrorLog =
        lastStderrFailure ||
        `Tiến trình Java thoát bất thường (mã ${code ?? signal ?? 'không rõ'}).`;
      const reason = signal
        ? `Tiến trình giả lập bị ngắt bởi tín hiệu hệ thống (${signal})`
        : `Tiến trình giả lập dừng bất thường (mã lỗi ${code})`;
      broadcastJson(session, {
        type: 'status',
        state: session.status,
        title: session.sessionName?.trim() || session.gameName,
        message: session.lastErrorLog,
        code,
      });
      void persistSessionSnapshot(session, true, ALERT_STATE_PENDING).then(async () => {
        const claimed = await claimSessionStopAlert(session.sessionId);
        if (!claimed) return;
        queueUnexpectedStopAlert({
          sessionId: session.sessionId,
          title: session.sessionName?.trim() || session.gameName,
          gameName: session.gameName,
          reason,
          stoppedAt,
          elapsedMs: getSessionElapsedMs(session, stoppedAt),
          errorDetail: session.lastErrorLog,
        });
      });
    } else {
      // Clean exit from inside the MIDlet/game (code === 0, no signal): do not email
      session.status = 'stopped';
      session.lastErrorLog = null;
      void persistSessionSnapshot(session, true, ALERT_STATE_CLEAN_STOP);
      broadcastJson(session, {
        type: 'status',
        state: session.status,
        title: session.sessionName?.trim() || session.gameName,
        message: session.lastErrorLog,
        code,
      });
    }
  });

  child.on('error', (err) => {
    if (session.child !== child) {
      return;
    }
    session.child = null;
    clearSessionRmsTimer(session);
    if (session.explicitStop) {
      return;
    }
    const stoppedAt = Date.now();
    freezeSessionRuntime(session, stoppedAt);
    session.status = 'error';
    session.lastErrorLog = err.message;
    broadcastJson(session, {
      type: 'error',
      message: err.message,
    });
    void persistSessionSnapshot(session, true, ALERT_STATE_PENDING).then(async () => {
      const claimed = await claimSessionStopAlert(session.sessionId);
      if (!claimed) return;
      queueUnexpectedStopAlert({
        sessionId: session.sessionId,
        title: session.sessionName?.trim() || session.gameName,
        gameName: session.gameName,
        reason: 'Không thể duy trì tiến trình giả lập Java',
        stoppedAt,
        elapsedMs: getSessionElapsedMs(session, stoppedAt),
        errorDetail: err.message,
      });
    });
  });

  void updateSessionRecord(session.sessionId, {
    status: 'running',
    startedAt: session.startedAt,
    accumulatedRunMs: session.accumulatedRunMs,
    activeRunStartedAt: session.activeRunStartedAt,
    lastErrorLog: null,
    ownerInstanceId: SERVER_INSTANCE_ID,
    stoppedAlertSentAt: null,
  }).catch(() => {});

  broadcastJson(session, {
    type: 'status',
    state: 'running',
    title: session.sessionName?.trim() || session.gameName,
    message: null,
  });
}

function stopSessionProcess(session: EmulatorSessionRecord): Promise<void> {
  session.explicitStop = true;
  session.streamingEnabled = false;
  session.encodeHeld = false;
  session.compactMode = false;
  session.lastCongestedAt = 0;
  session.skippedFrameViewers.clear();
  clearSessionRmsTimer(session);
  freezeSessionRuntime(session);
  const proc = session.child;
  session.child = null;
  if (!proc) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    proc.once('exit', finish);
    const killTimer = setTimeout(() => {
      if (!proc.killed) {
        proc.kill('SIGKILL');
      }
      finish();
    }, 800);
    try {
      proc.stdin.write('QUIT\n');
      proc.stdin.end();
    } catch {
      if (!proc.killed) {
        proc.kill('SIGKILL');
      }
      finish();
    }
  });
}

async function resolveSessionForUser(userUid: string, sessionId: string): Promise<{
  session: EmulatorSessionRecord;
  jarData: Buffer;
} | null> {
  const dbRecord = await getUserSessionWithJar(userUid, sessionId);
  if (!dbRecord) return null;

  const mem = hydrateInMemorySession(dbRecord.session);
  if (!mem.child && dbRecord.session.status === 'running') {
    const activeStart = dbRecord.session.activeRunStartedAt;
    if (activeStart !== null) {
      const endTs = Math.max(activeStart, dbRecord.session.updatedAtMs || activeStart);
      mem.accumulatedRunMs += Math.max(0, endTs - activeStart);
    }
    mem.activeRunStartedAt = null;
    mem.status = 'stopped';
  }
  return { session: mem, jarData: dbRecord.jarData };
}

async function startServer(): Promise<void> {
  await ensureLocalRuntimeDirs();

  // Warm up OpenJDK 21 (OpenJ9) JRE immediately on cold start / Publish container
  const javaWarmupPromise = ensureJava21Binary().catch((err) => {
    console.error('[Java21] Bootstrap failed:', err instanceof Error ? err.message : err);
  });

  const app = express();
  app.use(express.json());
  const server = http.createServer(app);

  let lastHeartbeatAt = Date.now();
  let heartbeatCount = 0;
  let lastCpuUsage = process.cpuUsage();
  let lastCpuSampleAt = process.hrtime.bigint();
  let measuredCpuPercent = 0;

  const sampleProcessCpuPercent = (): number => {
    const nowHr = process.hrtime.bigint();
    const elapsedUs = Number(nowHr - lastCpuSampleAt) / 1000;
    if (elapsedUs <= 0) return measuredCpuPercent;
    const currentUsage = process.cpuUsage();
    const usedUs =
      currentUsage.user - lastCpuUsage.user + (currentUsage.system - lastCpuUsage.system);
    lastCpuUsage = currentUsage;
    lastCpuSampleAt = nowHr;
    const rawPct = (usedUs / elapsedUs) * 100;
    measuredCpuPercent = Number(Math.max(0, Math.min(99.9, rawPct)).toFixed(2));
    return measuredCpuPercent;
  };

  // Public lightweight ping endpoint for external cron-job.org & Cloud Run probes
  app.get('/api/ping', async (_req, res) => {
    heartbeatCount += 1;
    lastHeartbeatAt = Date.now();
    await reconcileInterruptedSessions(lastHeartbeatAt - 5000).catch(() => {});
    res.status(200).json({
      ok: true,
      ts: lastHeartbeatAt,
      heartbeatCount,
    });
  });

  app.get('/api/health', async (req, res) => {
    const javaReady = Boolean(resolvedJavaBin || findExistingJava21());
    const bundledFontsReady = fs.existsSync(path.join(VENDOR_FONTS_DIR, 'DejaVuSans.ttf'));
    const fontPropertiesReady = fs.existsSync(ensureJavaFontPropertiesFile());
    const smtpCheck =
      req.query.verifyEmail === '1' ? await verifyEmailAlertTransport() : undefined;
    res.json({
      ok: true,
      runtime: resolvedJavaIsOpenJ9
        ? `IBM Semeru OpenJ9 ${resolvedJavaVersion || '21'} + MicroEmulator 2.0.4`
        : `OpenJDK ${resolvedJavaVersion || '21'} + MicroEmulator 2.0.4`,
      javaReady,
      javaVersion: resolvedJavaVersion,
      bridgeReady:
        fs.existsSync(BRIDGE_JAR_PATH) ||
        fs.existsSync(path.join(BRIDGE_BUILD_DIR, 'MicroEmuWebBridge.class')),
      fontconfigReady: fontPropertiesReady && bundledFontsReady,
      fontPropertiesReady,
      systemFontconfig: hasSystemFontconfig(),
      bundledFontsReady,
      protocols: ['HTTP', 'HTTPS', 'TCP', 'UDP', 'SSL'],
      activeSessions: Array.from(sessions.values()).filter((s) => s.status === 'running').length,
      heartbeatIntervalSec: 60,
      lastHeartbeatAt,
      heartbeatCount,
      cpuPercent: sampleProcessCpuPercent(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Ho_Chi_Minh',
      storageMode: isPostgresConfigured() ? 'postgres' : 'local-folder',
      dataDir: DATA_DIR,
      emailAlertsConfigured: isEmailAlertConfigured(),
      ...(smtpCheck ? { smtpCheck } : {}),
    });
  });

  // Lightweight cached system stats (4s TTL, no spawning or tight polling) to avoid UI/game lag
  const SYSTEM_STATS_CACHE_TTL_MS = 4000;
  let lastSystemCpuSnapshot = os.cpus().reduce(
    (acc, cpu) => ({
      idle: acc.idle + cpu.times.idle,
      total:
        acc.total +
        cpu.times.user +
        cpu.times.nice +
        cpu.times.sys +
        cpu.times.idle +
        cpu.times.irq,
    }),
    { idle: 0, total: 0 }
  );
  let cachedSystemStats: {
    cpuPercent: number;
    ramUsedBytes: number;
    ramTotalBytes: number;
    cachedAt: number;
  } = {
    cpuPercent: measuredCpuPercent,
    ramUsedBytes: Math.max(0, os.totalmem() - os.freemem()),
    ramTotalBytes: os.totalmem(),
    cachedAt: 0,
  };

  const readContainerMemoryLimitBytes = async (): Promise<number | null> => {
    for (const limitPath of [
      '/sys/fs/cgroup/memory.max',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes',
    ]) {
      try {
        const raw = (await fsp.readFile(limitPath, 'utf-8')).trim();
        if (raw === 'max') continue;
        const limit = Number(raw);
        if (Number.isFinite(limit) && limit > 0 && limit < 1e15) {
          return limit;
        }
      } catch {
        // Ignore missing cgroup file
      }
    }
    return null;
  };

  const getCachedSystemStats = async () => {
    const now = Date.now();
    if (now - cachedSystemStats.cachedAt < SYSTEM_STATS_CACHE_TTL_MS) {
      return {
        cpuPercent: cachedSystemStats.cpuPercent,
        ramUsedBytes: cachedSystemStats.ramUsedBytes,
        ramTotalBytes: cachedSystemStats.ramTotalBytes,
      };
    }

    const currentCpuSnapshot = os.cpus().reduce(
      (acc, cpu) => ({
        idle: acc.idle + cpu.times.idle,
        total:
          acc.total +
          cpu.times.user +
          cpu.times.nice +
          cpu.times.sys +
          cpu.times.idle +
          cpu.times.irq,
      }),
      { idle: 0, total: 0 }
    );
    const totalDelta = currentCpuSnapshot.total - lastSystemCpuSnapshot.total;
    const idleDelta = currentCpuSnapshot.idle - lastSystemCpuSnapshot.idle;
    lastSystemCpuSnapshot = currentCpuSnapshot;

    let cpuPercent = cachedSystemStats.cpuPercent;
    if (totalDelta > 0) {
      cpuPercent = Number(
        Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100)).toFixed(1)
      );
    } else {
      cpuPercent = Number(sampleProcessCpuPercent().toFixed(1));
    }

    const [cgroupLimitBytes, procRssBytes] = await Promise.all([
      readContainerMemoryLimitBytes(),
      readTotalProcessRssBytes(),
    ]);
    const ramTotalBytes = cgroupLimitBytes ?? os.totalmem();
    const rawUsedBytes =
      procRssBytes ?? Math.max(0, os.totalmem() - os.freemem());
    const ramUsedBytes = Math.min(rawUsedBytes, ramTotalBytes);

    cachedSystemStats = {
      cpuPercent,
      ramUsedBytes,
      ramTotalBytes,
      cachedAt: now,
    };

    return {
      cpuPercent,
      ramUsedBytes,
      ramTotalBytes,
    };
  };

  app.get('/api/system-stats', async (_req, res) => {
    const stats = await getCachedSystemStats();
    res.json(stats);
  });

  // PASS_KEY access authentication (30-day session persistence)
  const AUTH_SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  const AUTH_COOKIE_NAME = 'microemu_auth';

  const getConfiguredPassKey = (): string => (process.env.PASS_KEY ?? '').trim();

  const createAuthToken = (passKey: string, expiresAt: number): string => {
    const payload = String(expiresAt);
    const sig = crypto
      .createHmac('sha256', `microemu-passkey:${passKey}`)
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  };

  const verifyAuthToken = (
    rawToken: string | null | undefined
  ): { valid: boolean; expiresAt: number | null } => {
    const passKey = getConfiguredPassKey();
    if (!passKey || !rawToken) {
      return { valid: false, expiresAt: null };
    }
    const parts = rawToken.trim().split('.');
    if (parts.length !== 2) {
      return { valid: false, expiresAt: null };
    }
    const expiresAt = Number(parts[0]);
    const providedSig = parts[1];
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return { valid: false, expiresAt: null };
    }
    const expectedSig = crypto
      .createHmac('sha256', `microemu-passkey:${passKey}`)
      .update(String(expiresAt))
      .digest('hex');
    const a = Buffer.from(providedSig, 'utf-8');
    const b = Buffer.from(expectedSig, 'utf-8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, expiresAt: null };
    }
    return { valid: true, expiresAt };
  };

  const extractAuthTokenFromReq = (req: express.Request): string | null => {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice('Bearer '.length).trim();
    }
    const customHeader = req.headers['x-auth-token'];
    if (typeof customHeader === 'string' && customHeader.trim()) {
      return customHeader.trim();
    }
    const cookieHeader = req.headers.cookie;
    if (typeof cookieHeader === 'string') {
      for (const pair of cookieHeader.split(';')) {
        const idx = pair.indexOf('=');
        if (idx > 0) {
          const k = pair.slice(0, idx).trim();
          const v = pair.slice(idx + 1).trim();
          if (k === AUTH_COOKIE_NAME && v) {
            try {
              return decodeURIComponent(v);
            } catch {
              return v;
            }
          }
        }
      }
    }
    return null;
  };

  app.get('/api/auth/status', (req, res) => {
    const token = extractAuthTokenFromReq(req);
    const check = verifyAuthToken(token);
    res.json({
      authenticated: check.valid,
      expiresAt: check.expiresAt,
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const rawPassword = typeof req.body?.password === 'string' ? req.body.password : '';
    const rawEnvKey = process.env.PASS_KEY ?? '';
    const trimmedEnvKey = rawEnvKey.trim();

    if (!trimmedEnvKey) {
      res.status(500).json({
        error: 'Máy chủ chưa cấu hình PASS_KEY trong mục Secrets.',
      });
      return;
    }

    const inputBuf = Buffer.from(rawPassword, 'utf-8');
    const exactKeyBuf = Buffer.from(rawEnvKey, 'utf-8');
    const trimmedInputBuf = Buffer.from(rawPassword.trim(), 'utf-8');
    const trimmedKeyBuf = Buffer.from(trimmedEnvKey, 'utf-8');

    const exactMatch =
      inputBuf.length === exactKeyBuf.length && crypto.timingSafeEqual(inputBuf, exactKeyBuf);
    const trimmedMatch =
      trimmedInputBuf.length === trimmedKeyBuf.length &&
      crypto.timingSafeEqual(trimmedInputBuf, trimmedKeyBuf);

    if (!exactMatch && !trimmedMatch) {
      res.status(401).json({
        error: 'Mật khẩu truy cập không chính xác.',
      });
      return;
    }

    const expiresAt = Date.now() + AUTH_SESSION_DURATION_MS;
    const token = createAuthToken(trimmedEnvKey, expiresAt);
    const maxAgeSec = Math.floor(AUTH_SESSION_DURATION_MS / 1000);
    const isSecure =
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ||
      (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('https://'));
    res.setHeader(
      'Set-Cookie',
      `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; ${
        isSecure ? 'SameSite=None; Secure' : 'SameSite=Lax'
      }`
    );
    res.json({
      ok: true,
      token,
      expiresAt,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const isSecure =
      req.secure ||
      String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ||
      (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('https://'));
    res.setHeader(
      'Set-Cookie',
      `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; ${
        isSecure ? 'SameSite=None; Secure' : 'SameSite=Lax'
      }`
    );
    res.json({ ok: true });
  });

  // Game library endpoints backed by Cloud SQL PostgreSQL
  app.get('/api/games', async (_req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const list = await listUserGames(DEFAULT_USER_UID);
      res.json(list.map(toPublicGame));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể tải danh sách game.',
      });
    }
  });

  app.post(
    '/api/games',
    express.raw({ type: 'application/octet-stream', limit: '32mb' }),
    async (req, res) => {
      try {
        await ensureDefaultWorkspaceUser();
        const rawHeader = req.headers['x-file-name'];
        let fileName =
          typeof rawHeader === 'string' && rawHeader.trim()
            ? decodeURIComponent(rawHeader)
            : 'uploaded-game.jar';
        let body = req.body as Buffer;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          res.status(400).json({ error: 'Tệp .jar trống hoặc không hợp lệ.' });
          return;
        }
        if (/\.jar\.zip$/i.test(fileName)) {
          const archiveEntries = unzipSync(new Uint8Array(body));
          const validEntries = Object.entries(archiveEntries).filter(([entryPath, entryBytes]) => {
            const normalized = entryPath.replace(/^\/+/, '');
            return (
              !normalized.endsWith('/') &&
              !normalized.startsWith('__MACOSX/') &&
              entryBytes.byteLength > 0
            );
          });
          const isDirectJar = validEntries.some(([entryPath]) => {
            const normalized = entryPath.replace(/^\/+/, '').toLowerCase();
            return normalized === 'meta-inf/manifest.mf' || normalized.endsWith('.class');
          });
          if (isDirectJar) {
            fileName = fileName.replace(/\.zip$/i, '');
          } else {
            const nestedJar = validEntries.find(([entryPath]) =>
              entryPath.toLowerCase().endsWith('.jar')
            );
            if (!nestedJar) {
              res.status(400).json({ error: `Tệp "${fileName}" không chứa tệp .jar hợp lệ.` });
              return;
            }
            fileName = nestedJar[0].split('/').pop() || fileName.replace(/\.zip$/i, '');
            body = Buffer.from(nestedJar[1]);
          }
        }
        const parsed = parseJarBuffer(body, fileName);
        const created = await insertUserGame({
          id: crypto.randomUUID(),
          userUid: DEFAULT_USER_UID,
          name: parsed.name,
          vendor: parsed.vendor,
          version: parsed.version,
          mainClass: parsed.mainClass,
          fileName,
          fileSize: body.byteLength,
          iconDataUrl: parsed.iconDataUrl,
          uploadedAt: Date.now(),
          classCount: parsed.classCount,
          midlets: parsed.midlets,
          jarData: body,
        });
        res.status(201).json(toPublicGame(created));
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Không thể đọc tệp .jar.',
        });
      }
    }
  );

  app.post('/api/games/demo', async (_req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const demoJarPath = path.join(VENDOR_MICROEMU_DIR, 'apps', 'microemu-demo.jar');
      if (!fs.existsSync(demoJarPath)) {
        res.status(404).json({ error: 'Không tìm thấy microemu-demo.jar trong gói MicroEmulator 2.0.4.' });
        return;
      }
      const existing = await listUserGames(DEFAULT_USER_UID);
      if (!existing.some((g) => g.fileName === 'microemu-demo.jar')) {
        const buf = await fsp.readFile(demoJarPath);
        const parsed = parseJarBuffer(buf, 'microemu-demo.jar');
        await insertUserGame({
          id: crypto.randomUUID(),
          userUid: DEFAULT_USER_UID,
          name: parsed.name,
          vendor: parsed.vendor,
          version: parsed.version,
          mainClass: parsed.mainClass,
          fileName: 'microemu-demo.jar',
          fileSize: buf.byteLength,
          iconDataUrl: parsed.iconDataUrl,
          uploadedAt: Date.now(),
          classCount: parsed.classCount,
          midlets: parsed.midlets,
          jarData: buf,
        });
      }
      const updated = await listUserGames(DEFAULT_USER_UID);
      res.json(updated.map(toPublicGame));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Lỗi thêm game mẫu MicroEmulator.',
      });
    }
  });

  app.get('/api/games/:id/download', async (req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const result = await getUserGameWithJar(DEFAULT_USER_UID, req.params.id);
      if (!result) {
        res.status(404).json({ error: 'Không tìm thấy game.' });
        return;
      }
      const rawFileName = result.game.fileName || `${result.game.name || 'game'}.jar`;
      const asciiFallback = rawFileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      const encodedFileName = encodeURIComponent(rawFileName);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedFileName}`
      );
      res.setHeader('Content-Length', String(result.jarData.byteLength));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(result.jarData);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể tải xuống tệp game.',
      });
    }
  });

  app.delete('/api/games/:id', async (req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const deleted = await deleteUserGame(DEFAULT_USER_UID, req.params.id);
      if (!deleted) {
        res.status(404).json({ error: 'Không tìm thấy game.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể xóa game.',
      });
    }
  });

  // Persistent background session endpoints backed by Cloud SQL PostgreSQL
  app.get('/api/sessions', async (_req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      let dbList = await listUserSessions(DEFAULT_USER_UID);
      const orphanedOrPending = dbList.filter((row) => {
        if (row.stoppedAlertSentAt === ALERT_STATE_PENDING) return true;
        if (row.stoppedAlertSentAt === ALERT_STATE_CLAIMED && Date.now() - row.updatedAtMs > 8000) {
          return true;
        }
        if (row.status !== 'running') return false;
        const live = sessions.get(row.sessionId);
        return !(live && live.child && live.status === 'running');
      });

      let reconciledMap = new Map<string, DbSessionMeta>();
      if (orphanedOrPending.length > 0) {
        const hasVeryRecentUpdate = orphanedOrPending.some(
          (row) => row.ownerInstanceId !== SERVER_INSTANCE_ID && Date.now() - row.updatedAtMs < 3500
        );
        if (hasVeryRecentUpdate) {
          // Allow an in-flight rolling-deploy SIGTERM handler a brief moment to complete
          await new Promise((resolve) => setTimeout(resolve, 2500));
        }
        reconciledMap = await reconcileInterruptedSessions();
        if (hasVeryRecentUpdate) {
          dbList = await listUserSessions(DEFAULT_USER_UID);
        }
      }

      const output = [];

      for (const row of dbList) {
        const live = sessions.get(row.sessionId);
        if (live && live.child && live.status === 'running') {
          const [ramBytes, networkConnected] = await Promise.all([
            readProcessRssBytes(live.child.pid),
            readProcessNetworkConnected(live.child.pid),
          ]);
          output.push(toPublicSession(live, live.subscribers.size, ramBytes, networkConnected));
          continue;
        }

        const reconciled = reconciledMap.get(row.sessionId);
        if (reconciled) {
          output.push(toPublicSession(reconciled, live?.subscribers.size ?? 0));
          continue;
        }

        if (row.status === 'running') {
          let accumulatedRunMs = row.accumulatedRunMs;
          if (row.activeRunStartedAt !== null) {
            const endTs = Math.max(row.activeRunStartedAt, row.updatedAtMs || row.activeRunStartedAt);
            accumulatedRunMs += Math.max(0, endTs - row.activeRunStartedAt);
          }
          await updateSessionRecord(row.sessionId, {
            status: 'stopped',
            activeRunStartedAt: null,
            accumulatedRunMs,
          }).catch(() => {});
          row.status = 'stopped';
          row.activeRunStartedAt = null;
          row.accumulatedRunMs = accumulatedRunMs;
          if (live) {
            live.status = 'stopped';
            live.activeRunStartedAt = null;
            live.accumulatedRunMs = accumulatedRunMs;
          }
        }

        output.push(toPublicSession(row, live?.subscribers.size ?? 0));
      }

      res.json(output);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể tải danh sách phiên.',
      });
    }
  });

  app.post('/api/sessions', async (req, res) => {
    const gameId = typeof req.body?.gameId === 'string' ? req.body.gameId : '';
    if (!gameId) {
      res.status(400).json({ error: 'Thiếu gameId để khởi chạy phiên.' });
      return;
    }

    try {
      await ensureDefaultWorkspaceUser();
      const gameWithJar = await getUserGameWithJar(DEFAULT_USER_UID, gameId);
      if (!gameWithJar) {
        res.status(404).json({ error: 'Không tìm thấy tệp .jar trên máy chủ.' });
        return;
      }

      try {
        await ensureJava21Binary();
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? `Không thể chuẩn bị OpenJDK 21: ${err.message}` : 'Đang chuẩn bị OpenJDK 21.',
        });
        return;
      }

      const sessionId = crypto.randomUUID();
      const jarPath = getSessionJarPath(sessionId);
      const rmsDir = getSessionRmsDir(sessionId);
      const startedAt = Date.now();

      await createSessionRecord({
        sessionId,
        userUid: DEFAULT_USER_UID,
        gameId: gameWithJar.game.id,
        gameName: gameWithJar.game.name,
        sessionName: null,
        jarData: gameWithJar.jarData,
        startedAt,
        accumulatedRunMs: 0,
        activeRunStartedAt: startedAt,
        status: 'running',
        lastErrorLog: null,
        ownerInstanceId: SERVER_INSTANCE_ID,
        stoppedAlertSentAt: null,
      });

      const rmsSig = await materializeSessionAssets(sessionId, jarPath, rmsDir, gameWithJar.jarData);

      const session: EmulatorSessionRecord = {
        sessionId,
        userUid: DEFAULT_USER_UID,
        gameId: gameWithJar.game.id,
        gameName: gameWithJar.game.name,
        sessionName: null,
        jarPath,
        rmsDir,
        startedAt,
        accumulatedRunMs: 0,
        activeRunStartedAt: startedAt,
        status: 'running',
        lastErrorLog: null,
        latestFrame: null,
        child: null,
        subscribers: new Set(),
        activeViewers: new Set(),
        skippedFrameViewers: new Set(),
        streamingEnabled: false,
        encodeHeld: false,
        compactMode: false,
        lastCongestedAt: 0,
        explicitStop: false,
        rmsSyncTimer: null,
        lastRmsSignature: rmsSig,
        screenWidth: 352,
        screenHeight: 416,
      };
      sessions.set(sessionId, session);
      attachProcessToSession(session);
      const [ramBytes, networkConnected] = await Promise.all([
        readProcessRssBytes(session.child?.pid),
        readProcessNetworkConnected(session.child?.pid),
      ]);
      res.status(201).json(toPublicSession(session, session.subscribers.size, ramBytes, networkConnected));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể tạo phiên giả lập.',
      });
    }
  });

  app.patch('/api/sessions/:sessionId', async (req, res) => {
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!rawName) {
      res.status(400).json({ error: 'Tên phiên không được để trống.' });
      return;
    }

    try {
      await ensureDefaultWorkspaceUser();
      const resolved = await resolveSessionForUser(DEFAULT_USER_UID, req.params.sessionId);
      if (!resolved) {
        res.status(404).json({ error: 'Không tìm thấy phiên giả lập.' });
        return;
      }
      const { session } = resolved;
      session.sessionName = rawName.slice(0, 80);
      await updateSessionRecord(session.sessionId, { sessionName: session.sessionName });
      broadcastJson(session, {
        type: 'sessionRenamed',
        sessionName: session.sessionName,
      });
      const [ramBytes, networkConnected] =
        session.status === 'running'
          ? await Promise.all([
              readProcessRssBytes(session.child?.pid),
              readProcessNetworkConnected(session.child?.pid),
            ])
          : [null, false];
      res.json(toPublicSession(session, session.subscribers.size, ramBytes, networkConnected));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể đổi tên phiên giả lập.',
      });
    }
  });

  app.post('/api/sessions/:sessionId/restart', async (req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const resolved = await resolveSessionForUser(DEFAULT_USER_UID, req.params.sessionId);
      if (!resolved) {
        res.status(404).json({ error: 'Không tìm thấy phiên giả lập.' });
        return;
      }
      const { session, jarData } = resolved;

      try {
        await ensureJava21Binary();
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? `Không thể chuẩn bị OpenJDK 21: ${err.message}` : 'Đang chuẩn bị OpenJDK 21.',
        });
        return;
      }

      if (req.body?.screenWidth !== undefined && req.body?.screenHeight !== undefined) {
        session.screenWidth = clampScreenDimension(req.body.screenWidth, session.screenWidth);
        session.screenHeight = clampScreenDimension(req.body.screenHeight, session.screenHeight);
      }

      await stopSessionProcess(session);
      await persistSessionRms(session, false).catch(() => {});
      session.lastRmsSignature = await materializeSessionAssets(
        session.sessionId,
        session.jarPath,
        session.rmsDir,
        jarData
      );
      session.accumulatedRunMs = 0;
      session.activeRunStartedAt = null;
      session.startedAt = Date.now();
      attachProcessToSession(session);
      const [ramBytes, networkConnected] = await Promise.all([
        readProcessRssBytes(session.child?.pid),
        readProcessNetworkConnected(session.child?.pid),
      ]);
      res.json(toPublicSession(session, session.subscribers.size, ramBytes, networkConnected));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể khởi động lại phiên.',
      });
    }
  });

  app.post('/api/sessions/:sessionId/start', async (req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const resolved = await resolveSessionForUser(DEFAULT_USER_UID, req.params.sessionId);
      if (!resolved) {
        res.status(404).json({ error: 'Không tìm thấy phiên giả lập.' });
        return;
      }
      const { session, jarData } = resolved;

      if (session.status !== 'running' || !session.child) {
        if (req.body?.screenWidth !== undefined && req.body?.screenHeight !== undefined) {
          session.screenWidth = clampScreenDimension(req.body.screenWidth, session.screenWidth);
          session.screenHeight = clampScreenDimension(req.body.screenHeight, session.screenHeight);
        }
        try {
          await ensureJava21Binary();
        } catch (err) {
          res.status(503).json({
            error: err instanceof Error ? `Không thể chuẩn bị OpenJDK 21: ${err.message}` : 'Đang chuẩn bị OpenJDK 21.',
          });
          return;
        }
        session.lastRmsSignature = await materializeSessionAssets(
          session.sessionId,
          session.jarPath,
          session.rmsDir,
          jarData
        );
        attachProcessToSession(session);
      }
      const [ramBytes, networkConnected] =
        session.status === 'running'
          ? await Promise.all([
              readProcessRssBytes(session.child?.pid),
              readProcessNetworkConnected(session.child?.pid),
            ])
          : [null, false];
      res.json(toPublicSession(session, session.subscribers.size, ramBytes, networkConnected));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể khởi động phiên.',
      });
    }
  });

  app.post('/api/sessions/:sessionId/stop', async (req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const resolved = await resolveSessionForUser(DEFAULT_USER_UID, req.params.sessionId);
      if (!resolved) {
        res.status(404).json({ error: 'Không tìm thấy phiên giả lập.' });
        return;
      }
      const { session } = resolved;
      await stopSessionProcess(session);
      session.status = 'stopped';
      session.lastErrorLog = null;
      session.latestFrame = null;
      await persistSessionSnapshot(session, true, ALERT_STATE_CLEAN_STOP);
      broadcastJson(session, {
        type: 'status',
        state: 'stopped',
        title: session.sessionName?.trim() || session.gameName,
        message: null,
      });
      res.json(toPublicSession(session, session.subscribers.size));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể dừng phiên giả lập.',
      });
    }
  });

  app.delete('/api/sessions/:sessionId', async (req, res) => {
    try {
      await ensureDefaultWorkspaceUser();
      const resolved = await resolveSessionForUser(DEFAULT_USER_UID, req.params.sessionId);
      if (!resolved) {
        res.status(404).json({ error: 'Không tìm thấy phiên giả lập.' });
        return;
      }
      const { session } = resolved;
      await stopSessionProcess(session);
      session.status = 'stopped';
      broadcastJson(session, {
        type: 'status',
        state: 'stopped',
        title: session.sessionName?.trim() || session.gameName,
      });
      for (const client of session.subscribers) {
        if (client.readyState === WebSocket.OPEN) {
          client.close();
        }
      }
      session.subscribers.clear();
      session.activeViewers.clear();
      session.skippedFrameViewers.clear();
      session.streamingEnabled = false;
      session.encodeHeld = false;
      session.compactMode = false;
      session.lastCongestedAt = 0;
      sessions.delete(session.sessionId);
      await deleteUserSession(DEFAULT_USER_UID, session.sessionId);
      await Promise.all([
        fsp.rm(session.rmsDir, { recursive: true, force: true }).catch(() => {}),
        fsp.unlink(session.jarPath).catch(() => {}),
      ]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Không thể xóa phiên giả lập.',
      });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws/emulator' });

  wss.on('connection', async (ws, req) => {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);
    const sessionId = url.searchParams.get('sessionId');

    if (!sessionId) {
      ws.send(JSON.stringify({ type: 'error', message: 'Thiếu tham số sessionId.' }));
      ws.close();
      return;
    }

    const userUid = DEFAULT_USER_UID;
    let session = sessions.get(sessionId);
    if (!session) {
      try {
        await ensureDefaultWorkspaceUser();
        const resolved = await resolveSessionForUser(userUid, sessionId);
        session = resolved?.session;
      } catch {
        session = undefined;
      }
    }

    if (!session || session.userUid !== userUid) {
      ws.send(JSON.stringify({ type: 'error', message: 'Phiên giả lập không còn tồn tại.' }));
      ws.close();
      return;
    }

    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const initialVisible = url.searchParams.get('visible') !== '0';
    const paramWidth = url.searchParams.get('width');
    const paramHeight = url.searchParams.get('height');
    if (!session.child && paramWidth && paramHeight) {
      session.screenWidth = clampScreenDimension(paramWidth, session.screenWidth);
      session.screenHeight = clampScreenDimension(paramHeight, session.screenHeight);
    }

    const wasStreaming = session.streamingEnabled;
    session.subscribers.add(ws);
    if (initialVisible) {
      session.activeViewers.add(ws);
    }
    syncSessionStreamMode(session);
    syncSessionThrottleState(session);

    ws.send(
      JSON.stringify({
        type: 'status',
        state: session.status,
        title: session.sessionName?.trim() || session.gameName,
        sessionName: session.sessionName ?? null,
        screenWidth: session.screenWidth,
        screenHeight: session.screenHeight,
        message: session.status === 'error' ? session.lastErrorLog : null,
      })
    );
    if (initialVisible) {
      if (session.latestFrame) {
        sendBinaryFrameToViewer(session, ws, session.latestFrame);
      }
      if (wasStreaming) {
        session.encodeHeld = false;
        writeBridgeCommand(session, 'REPAINT\n');
      }
    }

    const drainTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (
        session.skippedFrameViewers.has(ws) &&
        ws.bufferedAmount <= WS_BACKPRESSURE_LOW_BYTES &&
        session.latestFrame &&
        session.activeViewers.has(ws)
      ) {
        const st = getViewerStreamState(ws);
        if (st.sentSeq - st.ackedSeq < MAX_IN_FLIGHT_FRAMES) {
          sendBinaryFrameToViewer(session, ws, session.latestFrame);
        }
      }
      syncSessionThrottleState(session);
    }, 200);

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString('utf-8')) as {
          type: string;
          ts?: number;
          seq?: number;
          resyncToken?: number;
          visible?: boolean;
          width?: number;
          height?: number;
          key?: string;
          char?: string;
          text?: string;
          x?: number;
          y?: number;
        };

        if (msg.type === 'frameAck') {
          const st = getViewerStreamState(ws);
          if (typeof msg.seq === 'number' && Number.isFinite(msg.seq) && msg.seq > st.ackedSeq) {
            st.ackedSeq = Math.min(st.sentSeq, Math.floor(msg.seq));
          }
          st.lastAckAt = Date.now();
          if (
            ws.readyState === WebSocket.OPEN &&
            session.skippedFrameViewers.has(ws) &&
            ws.bufferedAmount <= WS_BACKPRESSURE_LOW_BYTES &&
            st.sentSeq - st.ackedSeq < MAX_IN_FLIGHT_FRAMES &&
            session.latestFrame &&
            session.activeViewers.has(ws)
          ) {
            sendBinaryFrameToViewer(session, ws, session.latestFrame);
          }
          syncSessionThrottleState(session);
          return;
        }

        if (msg.type === 'ping') {
          const st = getViewerStreamState(ws);
          if (
            ws.readyState === WebSocket.OPEN &&
            session.skippedFrameViewers.has(ws) &&
            ws.bufferedAmount <= WS_BACKPRESSURE_LOW_BYTES &&
            st.sentSeq - st.ackedSeq < MAX_IN_FLIGHT_FRAMES &&
            session.latestFrame &&
            session.activeViewers.has(ws)
          ) {
            sendBinaryFrameToViewer(session, ws, session.latestFrame);
          }
          syncSessionThrottleState(session);
          const ackStalled =
            st.sentSeq - st.ackedSeq >= MAX_IN_FLIGHT_FRAMES &&
            st.lastSentAt > st.lastAckAt &&
            Date.now() - st.lastAckAt >= 1200;
          const congested =
            ws.bufferedAmount > WS_BACKPRESSURE_HIGH_BYTES ||
            (session.skippedFrameViewers.has(ws) &&
              (ws.bufferedAmount > WS_BACKPRESSURE_LOW_BYTES || ackStalled));
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'pong',
                ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
                congested,
              })
            );
          }
          return;
        }

        if (msg.type === 'visibility') {
          const isVisible = msg.visible !== false;
          if (isVisible) {
            const wasActive = session.activeViewers.has(ws);
            const wasStreaming = session.streamingEnabled;
            const st = getViewerStreamState(ws);
            st.ackedSeq = st.sentSeq;
            st.lastAckAt = Date.now();
            session.skippedFrameViewers.delete(ws);

            if (typeof msg.resyncToken === 'number' && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'resyncAck', resyncToken: msg.resyncToken }));
            }

            session.activeViewers.add(ws);
            syncSessionStreamMode(session);
            syncSessionThrottleState(session);
            if (!wasActive || typeof msg.resyncToken === 'number') {
              if (session.latestFrame && canSendFrameToViewer(ws)) {
                sendBinaryFrameToViewer(session, ws, session.latestFrame);
              }
              if (wasStreaming) {
                session.encodeHeld = false;
                writeBridgeCommand(session, 'REPAINT\n');
              }
            }
          } else {
            session.activeViewers.delete(ws);
            session.skippedFrameViewers.delete(ws);
            syncSessionStreamMode(session);
            syncSessionThrottleState(session);
          }
          return;
        }

        if (msg.type === 'resize') {
          const nextW = clampScreenDimension(msg.width, session.screenWidth);
          const nextH = clampScreenDimension(msg.height, session.screenHeight);
          session.screenWidth = nextW;
          session.screenHeight = nextH;
          if (session.activeViewers.size > 0 && !session.streamingEnabled) {
            syncSessionStreamMode(session);
          }
          if (session.child && !session.child.killed && session.child.stdin.writable) {
            session.child.stdin.write(`RESIZE:${nextW}:${nextH}\n`);
          }
          broadcastJson(session, {
            type: 'screenSize',
            screenWidth: nextW,
            screenHeight: nextH,
          });
          return;
        }

        if (msg.type === 'restart') {
          void (async () => {
            try {
              const resolved = await resolveSessionForUser(userUid, sessionId);
              if (!resolved) return;
              if (msg.width !== undefined && msg.height !== undefined) {
                resolved.session.screenWidth = clampScreenDimension(msg.width, resolved.session.screenWidth);
                resolved.session.screenHeight = clampScreenDimension(msg.height, resolved.session.screenHeight);
              }
              await ensureJava21Binary();
              await stopSessionProcess(resolved.session);
              await persistSessionRms(resolved.session, false).catch(() => {});
              resolved.session.lastRmsSignature = await materializeSessionAssets(
                resolved.session.sessionId,
                resolved.session.jarPath,
                resolved.session.rmsDir,
                resolved.jarData
              );
              resolved.session.accumulatedRunMs = 0;
              resolved.session.activeRunStartedAt = null;
              resolved.session.startedAt = Date.now();
              attachProcessToSession(resolved.session);
              broadcastJson(resolved.session, {
                type: 'screenSize',
                screenWidth: resolved.session.screenWidth,
                screenHeight: resolved.session.screenHeight,
              });
            } catch {
              // Ignore restart error on closed/invalid session
            }
          })();
          return;
        }

        if (msg.type === 'stop') {
          void stopSessionProcess(session).then(async () => {
            session.status = 'stopped';
            session.latestFrame = null;
            await persistSessionSnapshot(session, true, ALERT_STATE_CLEAN_STOP);
            broadcastJson(session, {
              type: 'status',
              state: 'stopped',
              title: session.sessionName?.trim() || session.gameName,
            });
          });
          return;
        }

        const proc = session.child;
        if (!proc || proc.killed || !proc.stdin.writable) return;

        if (msg.type === 'keyDown' && msg.key) {
          proc.stdin.write(`KEY_DOWN:${msg.key}\n`);
        } else if (msg.type === 'keyUp' && msg.key) {
          proc.stdin.write(`KEY_UP:${msg.key}\n`);
        } else if (msg.type === 'textInput' && typeof msg.text === 'string' && msg.text.length > 0) {
          proc.stdin.write(`TEXT_B64:${Buffer.from(msg.text, 'utf-8').toString('base64')}\n`);
        } else if (msg.type === 'charDown' && typeof msg.char === 'string' && msg.char.length > 0) {
          proc.stdin.write(`CHAR_DOWN_B64:${Buffer.from(msg.char, 'utf-8').toString('base64')}\n`);
        } else if (msg.type === 'charUp' && typeof msg.char === 'string' && msg.char.length > 0) {
          proc.stdin.write(`CHAR_UP_B64:${Buffer.from(msg.char, 'utf-8').toString('base64')}\n`);
        } else if (msg.type === 'specialKey' && (msg.key === 'BACK_SPACE' || msg.key === 'DELETE')) {
          proc.stdin.write(`SPECIAL_KEY:${msg.key}\n`);
        } else if (msg.type === 'pointerDown' && typeof msg.x === 'number' && typeof msg.y === 'number') {
          proc.stdin.write(`PTR_DOWN:${Math.round(msg.x)}:${Math.round(msg.y)}\n`);
        } else if (msg.type === 'pointerUp' && typeof msg.x === 'number' && typeof msg.y === 'number') {
          proc.stdin.write(`PTR_UP:${Math.round(msg.x)}:${Math.round(msg.y)}\n`);
        } else if (msg.type === 'pointerMove' && typeof msg.x === 'number' && typeof msg.y === 'number') {
          proc.stdin.write(`PTR_DRAG:${Math.round(msg.x)}:${Math.round(msg.y)}\n`);
        }
      } catch {
        // Ignore malformed control messages
      }
    });

    ws.on('close', () => {
      clearInterval(drainTimer);
      session.subscribers.delete(ws);
      session.activeViewers.delete(ws);
      session.skippedFrameViewers.delete(ws);
      syncSessionStreamMode(session);
      syncSessionThrottleState(session);
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Reconcile interrupted/pending sessions and finish OpenJ9 JRE warmup before opening PORT
  // so Cloud Run does not freeze idle CPU mid-alert or mid-download on cold start.
  let javaWarmupTimer: ReturnType<typeof setTimeout> | null = null;
  const boundedJavaWarmup = Promise.race([
    javaWarmupPromise,
    new Promise<void>((resolve) => {
      javaWarmupTimer = setTimeout(() => {
        console.warn('[Java21] Warmup exceeded 25s startup budget; continuing boot in background.');
        resolve();
      }, 25_000);
    }),
  ]).finally(() => {
    if (javaWarmupTimer) {
      clearTimeout(javaWarmupTimer);
      javaWarmupTimer = null;
    }
  });

  await Promise.allSettled([
    reconcileInterruptedSessions().catch((err) => {
      console.error('[EmailAlert] Startup reconcile error:', err);
    }),
    boundedJavaWarmup,
  ]);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`MicroEmu Web server listening on http://0.0.0.0:${PORT} (TZ=${process.env.TZ})`);
  });

  let shutdownStarted = false;
  const handleShutdown = () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    const now = Date.now();
    const interruptedWork: Promise<void>[] = [];
    const rmsSaves: Promise<void>[] = [];
    for (const s of sessions.values()) {
      clearSessionRmsTimer(s);
      const wasSystemInterrupted = s.status === 'running' && !s.explicitStop;
      s.explicitStop = true;
      freezeSessionRuntime(s, now);
      if (s.status === 'running') {
        s.status = 'stopped';
      }
      if (s.child && !s.child.killed) {
        try {
          s.child.kill('SIGTERM');
        } catch {
          // Ignore child kill errors during shutdown
        }
      }
      if (wasSystemInterrupted) {
        interruptedWork.push(
          (async () => {
            const claimed = await claimSessionStopAlert(s.sessionId).catch(() => false);
            if (claimed) {
              pendingStopAlerts.set(s.sessionId, {
                sessionId: s.sessionId,
                title: s.sessionName?.trim() || s.gameName,
                gameName: s.gameName,
                reason: 'Hệ thống tắt máy chủ hoặc Republish (SIGTERM)',
                stoppedAt: now,
                elapsedMs: getSessionElapsedMs(s, now),
              });
            }
            await updateSessionRecord(s.sessionId, {
              sessionName: s.sessionName,
              startedAt: s.startedAt,
              accumulatedRunMs: s.accumulatedRunMs,
              activeRunStartedAt: null,
              status: 'stopped',
              lastErrorLog: s.lastErrorLog,
            }).catch((err) => {
              console.error(`[Session ${s.sessionId}] Shutdown status update error:`, err);
            });
          })()
        );
        rmsSaves.push(
          persistSessionRms(s, true)
            .then(() => undefined)
            .catch((err) => {
              console.error(`[Session ${s.sessionId}] Shutdown RMS sync error:`, err);
            })
        );
      } else {
        rmsSaves.push(persistSessionSnapshot(s, true));
      }
    }
    const shutdownWork = async () => {
      await Promise.allSettled(interruptedWork);
      await Promise.allSettled([
        ...rmsSaves,
        flushPendingStopAlerts().catch((err) => {
          console.error('[EmailAlert] Shutdown flush error:', err);
        }),
      ]);
    };
    const timeoutTask = new Promise<void>((resolve) => setTimeout(resolve, 6500));
    void Promise.race([shutdownWork(), timeoutTask]).finally(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', handleShutdown);
  process.once('SIGTERM', handleShutdown);
}

void startServer();

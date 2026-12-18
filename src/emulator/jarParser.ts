import { unzipSync } from 'fflate';
import type { MidletDescriptor } from './types';

export interface ParsedJar {
  name: string;
  vendor: string;
  version: string;
  mainClass: string;
  iconDataUrl: string | null;
  manifest: Record<string, string>;
  midlets: MidletDescriptor[];
  entries: Map<string, Uint8Array>;
  classCount: number;
}

function parseManifest(rawText: string): Record<string, string> {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const unfoldedLines: string[] = [];

  for (const line of normalized.split('\n')) {
    if (line.startsWith(' ') && unfoldedLines.length > 0) {
      unfoldedLines[unfoldedLines.length - 1] += line.slice(1);
    } else if (line.trim().length > 0) {
      unfoldedLines.push(line);
    }
  }

  const manifest: Record<string, string> = {};
  for (const line of unfoldedLines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const val = line.slice(colonIdx + 1).trim();
      manifest[key] = val;
    }
  }
  return manifest;
}

function bytesToDataUrl(bytes: Uint8Array, path: string): string {
  const lower = path.toLowerCase();
  let mime = 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    mime = 'image/jpeg';
  } else if (lower.endsWith('.gif')) {
    mime = 'image/gif';
  }

  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function findEntryCaseInsensitive(
  entries: Map<string, Uint8Array>,
  targetPath: string
): { path: string; bytes: Uint8Array } | null {
  const clean = targetPath.replace(/^\/+/, '');
  const exact = entries.get(clean);
  if (exact) {
    return { path: clean, bytes: exact };
  }
  const lowerClean = clean.toLowerCase();
  for (const [k, v] of entries.entries()) {
    if (k.toLowerCase() === lowerClean) {
      return { path: k, bytes: v };
    }
  }
  return null;
}

export async function parseJarFile(buffer: ArrayBuffer, fileName: string): Promise<ParsedJar> {
  const rawBytes = new Uint8Array(buffer);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(rawBytes);
  } catch {
    throw new Error('Không thể giải nén tệp .jar. Vui lòng kiểm tra định dạng ZIP/JAR hợp lệ.');
  }

  const entries = new Map<string, Uint8Array>();
  let classCount = 0;

  for (const [entryPath, bytes] of Object.entries(files)) {
    if (!entryPath.endsWith('/')) {
      const normalizedPath = entryPath.replace(/^\/+/, '');
      entries.set(normalizedPath, bytes);
      if (normalizedPath.endsWith('.class')) {
        classCount++;
      }
    }
  }

  const manifestEntry = findEntryCaseInsensitive(entries, 'META-INF/MANIFEST.MF');
  const manifestText = manifestEntry ? new TextDecoder('utf-8').decode(manifestEntry.bytes) : '';
  const manifest = manifestText ? parseManifest(manifestText) : {};

  const midlets: MidletDescriptor[] = [];
  for (let i = 1; i <= 16; i++) {
    const val = manifest[`MIDlet-${i}`];
    if (!val) break;
    const parts = val.split(',').map((s) => s.trim());
    if (parts.length >= 3) {
      midlets.push({
        name: parts[0],
        icon: parts[1],
        className: parts[2],
      });
    } else if (parts.length === 2) {
      midlets.push({
        name: parts[0],
        icon: '',
        className: parts[1],
      });
    }
  }

  const fallbackName = fileName.replace(/\.(jar|jad)$/i, '');
  const name = manifest['MIDlet-Name'] || midlets[0]?.name || fallbackName;
  const vendor = manifest['MIDlet-Vendor'] || 'Không rõ nhà phát hành';
  const version = manifest['MIDlet-Version'] || '1.0.0';
  const mainClass = midlets[0]?.className || manifest['Main-Class'] || '';

  const iconCandidate = manifest['MIDlet-Icon'] || midlets[0]?.icon || '';
  let iconDataUrl: string | null = null;
  if (iconCandidate) {
    const foundIcon = findEntryCaseInsensitive(entries, iconCandidate);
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
    manifest,
    midlets,
    entries,
    classCount,
  };
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { unzipSync } from 'fflate';
import { KeyRound } from 'lucide-react';
import { EmulatorPage } from './components/EmulatorPage';
import { HomePage } from './components/HomePage';
import { buildBounceSampleJar, buildSnakeSampleJar } from './emulator/sampleJars';
import type { EmulatorSessionInfo, StoredGame } from './emulator/types';

const ACTIVE_SESSION_STORAGE_KEY = 'microemu_active_session_id';
const AUTH_TOKEN_STORAGE_KEY = 'microemu_auth_token';
const AUTH_EXPIRES_STORAGE_KEY = 'microemu_auth_expires_at';
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function readStoredAuthToken(): { token: string; expiresAt: number } | null {
  try {
    if (typeof window === 'undefined') return null;
    const token = window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
    const expiresRaw = window.localStorage.getItem(AUTH_EXPIRES_STORAGE_KEY);
    const expiresAt = expiresRaw ? Number(expiresRaw) : 0;
    if (!token || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
      window.localStorage.removeItem(AUTH_EXPIRES_STORAGE_KEY);
      return null;
    }
    return { token, expiresAt };
  } catch {
    return null;
  }
}

function saveStoredAuthToken(token: string, expiresAt = Date.now() + THIRTY_DAYS_MS): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    window.localStorage.setItem(AUTH_EXPIRES_STORAGE_KEY, String(expiresAt));
  } catch {
    // Ignore storage restrictions
  }
}

function clearStoredAuthToken(): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    window.localStorage.removeItem(AUTH_EXPIRES_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions
  }
}

function readPreferredSessionId(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('session');
    if (fromUrl) return fromUrl;
    return window.localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistActiveSessionId(sessionId: string | null, pushHistory = false): void {
  try {
    if (sessionId) {
      window.localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, sessionId);
    } else {
      window.localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    }
    const url = new URL(window.location.href);
    const currentUrlSession = url.searchParams.get('session');
    if (sessionId) {
      url.searchParams.set('session', sessionId);
    } else {
      url.searchParams.delete('session');
    }
    const nextHref = `${url.pathname}${url.search}${url.hash}`;
    if (pushHistory && sessionId && currentUrlSession !== sessionId) {
      window.history.pushState({ microemuSessionId: sessionId }, '', nextHref);
    } else {
      window.history.replaceState({}, '', nextHref);
    }
  } catch {
    // Ignore storage/history restrictions
  }
}

export default function App() {
  const [authStatus, setAuthStatus] = useState<'checking' | 'authenticated' | 'unauthenticated'>(() =>
    readStoredAuthToken() ? 'authenticated' : 'checking'
  );
  const [passwordInput, setPasswordInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const [games, setGames] = useState<StoredGame[]>([]);
  const [sessions, setSessions] = useState<EmulatorSessionInfo[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [launchingGameId, setLaunchingGameId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<EmulatorSessionInfo | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const stored = readStoredAuthToken();
    const headers: Record<string, string> = {};
    if (stored?.token) {
      headers.Authorization = `Bearer ${stored.token}`;
    }

    fetch('/api/auth/status', { headers, credentials: 'include' })
      .then(async (res) => {
        if (!active) return;
        if (!res.ok) {
          clearStoredAuthToken();
          setAuthStatus('unauthenticated');
          return;
        }
        const data = (await res.json()) as { authenticated?: boolean; expiresAt?: number | null };
        if (data.authenticated) {
          if (stored?.token && typeof data.expiresAt === 'number') {
            saveStoredAuthToken(stored.token, data.expiresAt);
          }
          setAuthStatus('authenticated');
        } else {
          clearStoredAuthToken();
          setAuthStatus('unauthenticated');
        }
      })
      .catch(() => {
        if (!active) return;
        setAuthStatus(stored ? 'authenticated' : 'unauthenticated');
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean =>
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLElement && target.isContentEditable);

    const preventCopy = (e: ClipboardEvent) => {
      e.preventDefault();
    };

    const preventSelect = (e: Event) => {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    };

    const preventContextMenu = (e: MouseEvent) => {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    };

    const preventCopyShortcuts = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === 'c' || key === 'x') {
        e.preventDefault();
      } else if (key === 'a' && !isEditableTarget(e.target)) {
        e.preventDefault();
      }
    };

    document.addEventListener('copy', preventCopy);
    document.addEventListener('cut', preventCopy);
    document.addEventListener('selectstart', preventSelect);
    document.addEventListener('contextmenu', preventContextMenu);
    document.addEventListener('keydown', preventCopyShortcuts);
    return () => {
      document.removeEventListener('copy', preventCopy);
      document.removeEventListener('cut', preventCopy);
      document.removeEventListener('selectstart', preventSelect);
      document.removeEventListener('contextmenu', preventContextMenu);
      document.removeEventListener('keydown', preventCopyShortcuts);
    };
  }, []);

  useEffect(() => {
    if (authStatus === 'unauthenticated') {
      const timer = window.setTimeout(() => {
        passwordInputRef.current?.focus();
      }, 50);
      return () => window.clearTimeout(timer);
    }
  }, [authStatus]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput.trim() || isLoggingIn) return;
    setIsLoggingIn(true);
    setAuthError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ password: passwordInput }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        expiresAt?: number;
        error?: string;
      };
      if (!res.ok || !payload.ok) {
        setAuthError(payload.error || 'Mật khẩu truy cập không chính xác.');
        return;
      }
      if (payload.token) {
        saveStoredAuthToken(payload.token, payload.expiresAt ?? Date.now() + THIRTY_DAYS_MS);
      }
      setPasswordInput('');
      setAuthError(null);
      setAuthStatus('authenticated');
    } catch {
      setAuthError('Không thể kết nối máy chủ để xác thực mật khẩu.');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = () => {
    clearStoredAuthToken();
    persistActiveSessionId(null);
    setActiveSession(null);
    setPasswordInput('');
    setAuthError(null);
    setAuthStatus('unauthenticated');
    void fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
  };

  const fetchGames = useCallback(async () => {
    const res = await fetch('/api/games');
    if (!res.ok) {
      throw new Error('Không thể tải danh sách game từ máy chủ.');
    }
    const list = (await res.json()) as StoredGame[];
    setGames(list);
    return list;
  }, []);

  const fetchSessions = useCallback(async () => {
    const res = await fetch('/api/sessions');
    if (!res.ok) {
      throw new Error('Không thể tải danh sách phiên chạy ngầm từ máy chủ.');
    }
    const list = (await res.json()) as EmulatorSessionInfo[];
    setSessions(list);
    return list;
  }, []);

  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    let active = true;
    const preferredSessionId = readPreferredSessionId();

    setIsLoading(true);
    Promise.all([fetchGames(), fetchSessions()])
      .then(([, sessionList]) => {
        if (!active) return;
        if (preferredSessionId) {
          const matched = sessionList.find(
            (s) => s.sessionId === preferredSessionId && s.status === 'running'
          );
          if (matched) {
            setActiveSession(matched);
            persistActiveSessionId(matched.sessionId);
          } else {
            persistActiveSessionId(null);
          }
        }
      })
      .catch((err) => {
        if (active) {
          setErrorMessage(
            err instanceof Error ? err.message : 'Không thể đọc dữ liệu từ máy chủ.'
          );
        }
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [authStatus, fetchGames, fetchSessions]);

  // Keep background sessions list fresh while viewing HomePage & immediately resync on tab/app wakeup
  useEffect(() => {
    if (authStatus !== 'authenticated' || activeSession) return;
    const refreshOnWake = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchSessions().catch(() => {});
    };
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchSessions().catch(() => {});
    }, 4000);
    document.addEventListener('visibilitychange', refreshOnWake);
    window.addEventListener('pageshow', refreshOnWake);
    window.addEventListener('focus', refreshOnWake);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshOnWake);
      window.removeEventListener('pageshow', refreshOnWake);
      window.removeEventListener('focus', refreshOnWake);
    };
  }, [authStatus, activeSession, fetchSessions]);

  // Handle browser/mobile hardware Back button to smoothly return from EmulatorPage to HomePage
  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    const onPopState = () => {
      try {
        const urlSessionId = new URLSearchParams(window.location.search).get('session');
        if (!urlSessionId) {
          window.localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
          setActiveSession((prev) => {
            if (prev) {
              void fetchSessions().catch(() => {});
            }
            return null;
          });
        }
      } catch {
        // Ignore URL parsing errors
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, [authStatus, fetchSessions]);

  const uploadJarBinary = async (bytes: ArrayBuffer | Uint8Array, fileName: string) => {
    const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const copy = new Uint8Array(body.length);
    copy.set(body);
    const res = await fetch('/api/games', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(fileName),
      },
      body: copy.buffer,
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error || `Lỗi tải lên "${fileName}".`);
    }
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    setErrorMessage(null);
    const files = Array.from(fileList);
    let uploadedAny = false;

    for (const file of files) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.jad')) {
        setErrorMessage(
          `Tệp "${file.name}" chỉ là mô tả JAD. Vui lòng tải lên tệp .jar hoặc .jar.zip chứa mã game.`
        );
        continue;
      }

      const isJar = lower.endsWith('.jar');
      const isJarZip = lower.endsWith('.jar.zip') || lower.endsWith('.zip');
      if (!isJar && !isJarZip) {
        setErrorMessage(`Tệp "${file.name}" không phải định dạng .jar hoặc .jar.zip hợp lệ.`);
        continue;
      }

      try {
        const buffer = await file.arrayBuffer();
        if (isJar) {
          await uploadJarBinary(buffer, file.name);
          uploadedAny = true;
          continue;
        }

        const rawBytes = new Uint8Array(buffer);
        const archiveEntries = unzipSync(rawBytes);
        const validEntries = Object.entries(archiveEntries).filter(([entryPath, entryBytes]) => {
          const normalized = entryPath.replace(/^\/+/, '');
          return (
            !normalized.endsWith('/') &&
            !normalized.startsWith('__MACOSX/') &&
            entryBytes.byteLength > 0
          );
        });

        const isDirectJarArchive = validEntries.some(([entryPath]) => {
          const normalized = entryPath.replace(/^\/+/, '').toLowerCase();
          return normalized === 'meta-inf/manifest.mf' || normalized.endsWith('.class');
        });

        if (isDirectJarArchive) {
          const normalizedName = lower.endsWith('.jar.zip')
            ? file.name.replace(/\.zip$/i, '')
            : `${file.name.replace(/\.zip$/i, '')}.jar`;
          await uploadJarBinary(rawBytes, normalizedName);
          uploadedAny = true;
          continue;
        }

        const nestedJars = validEntries.filter(([entryPath]) =>
          entryPath.toLowerCase().endsWith('.jar')
        );
        if (nestedJars.length === 0) {
          setErrorMessage(`Tệp "${file.name}" không chứa tệp .jar hợp lệ.`);
          continue;
        }

        for (const [entryPath, entryBytes] of nestedJars) {
          const nestedName = entryPath.split('/').pop() || 'uploaded-game.jar';
          await uploadJarBinary(entryBytes, nestedName);
          uploadedAny = true;
        }
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : `Lỗi khi đọc tệp "${file.name}".`
        );
      }
    }

    if (uploadedAny) {
      await fetchGames();
    }
  };

  const handleLoadSamples = async () => {
    setErrorMessage(null);
    try {
      const demoRes = await fetch('/api/games/demo', { method: 'POST' });
      if (!demoRes.ok) {
        const errPayload = (await demoRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errPayload.error || 'Không thể nạp microemu-demo.jar.');
      }

      const existing = await fetchGames();
      const samples = [buildSnakeSampleJar(), buildBounceSampleJar()];
      for (const sample of samples) {
        if (!existing.some((g) => g.fileName === sample.fileName)) {
          await uploadJarBinary(sample.bytes, sample.fileName);
        }
      }

      await fetchGames();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Không thể thêm game mẫu (.jar).'
      );
    }
  };

  const handleCreateSession = async (game: StoredGame): Promise<boolean> => {
    setErrorMessage(null);
    setLaunchingGameId(game.id);
    try {
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId: game.id }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || 'Không thể tạo phiên giả lập.');
      }
      const created = (await res.json()) as EmulatorSessionInfo;
      setSessions((prev) => [created, ...prev.filter((s) => s.sessionId !== created.sessionId)]);
      return true;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Không thể tạo phiên giả lập.'
      );
      return false;
    } finally {
      setLaunchingGameId(null);
    }
  };

  const readLocalScreenSize = (sessionId: string): { width: number; height: number } | undefined => {
    try {
      const raw = window.localStorage.getItem(`microemu_screen_size_${sessionId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { width?: number; height?: number };
        if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
          return { width: parsed.width, height: parsed.height };
        }
      }
    } catch {
      // Ignore storage restrictions
    }
    return undefined;
  };

  const handleStartSession = async (
    sessionId: string,
    screenSize?: { width: number; height: number }
  ): Promise<EmulatorSessionInfo | null> => {
    setErrorMessage(null);
    const resolvedSize = screenSize ?? readLocalScreenSize(sessionId);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/start`, {
        method: 'POST',
        headers: resolvedSize ? { 'Content-Type': 'application/json' } : undefined,
        body: resolvedSize
          ? JSON.stringify({ screenWidth: resolvedSize.width, screenHeight: resolvedSize.height })
          : undefined,
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || 'Không thể khởi động phiên.');
      }
      const updated = (await res.json()) as EmulatorSessionInfo;
      setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? updated : s)));
      setActiveSession((prev) => (prev?.sessionId === sessionId ? updated : prev));
      return updated;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Không thể khởi động phiên.'
      );
      return null;
    }
  };

  const handleOpenSession = async (session: EmulatorSessionInfo) => {
    setErrorMessage(null);
    if (session.status !== 'running') {
      const started = await handleStartSession(session.sessionId);
      if (!started) return;
      persistActiveSessionId(started.sessionId, true);
      setActiveSession(started);
      return;
    }
    persistActiveSessionId(session.sessionId, true);
    setActiveSession(session);
  };

  const handleRestartSession = async (sessionId: string) => {
    setErrorMessage(null);
    const resolvedSize = readLocalScreenSize(sessionId);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/restart`, {
        method: 'POST',
        headers: resolvedSize ? { 'Content-Type': 'application/json' } : undefined,
        body: resolvedSize
          ? JSON.stringify({ screenWidth: resolvedSize.width, screenHeight: resolvedSize.height })
          : undefined,
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || 'Không thể khởi động lại phiên.');
      }
      const updated = (await res.json()) as EmulatorSessionInfo;
      setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? updated : s)));
      setActiveSession((prev) => (prev?.sessionId === sessionId ? updated : prev));
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Không thể khởi động lại phiên.'
      );
    }
  };

  const handleRenameSession = async (sessionId: string, name: string) => {
    setErrorMessage(null);
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      const message = payload.error || 'Không thể đổi tên phiên giả lập.';
      setErrorMessage(message);
      throw new Error(message);
    }
    const updated = (await res.json()) as EmulatorSessionInfo;
    setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? updated : s)));
    setActiveSession((prev) => (prev?.sessionId === sessionId ? updated : prev));
  };

  const handleStopSession = async (sessionId: string): Promise<boolean> => {
    setErrorMessage(null);
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
      method: 'POST',
    });
    if (res.ok) {
      const updated = (await res.json()) as EmulatorSessionInfo;
      setSessions((prev) => prev.map((s) => (s.sessionId === sessionId ? updated : s)));
      if (activeSession?.sessionId === sessionId) {
        persistActiveSessionId(null);
        setActiveSession(null);
      }
      return true;
    } else {
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      setErrorMessage(payload.error || 'Không thể dừng phiên giả lập.');
      return false;
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    setErrorMessage(null);
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
    if (res.ok || res.status === 404) {
      setSessions((prev) => prev.filter((s) => s.sessionId !== sessionId));
      if (activeSession?.sessionId === sessionId) {
        persistActiveSessionId(null);
        setActiveSession(null);
      }
    } else {
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      setErrorMessage(payload.error || 'Không thể xóa phiên giả lập.');
    }
  };

  const handleDownloadGame = async (game: StoredGame) => {
    setErrorMessage(null);
    try {
      const stored = readStoredAuthToken();
      const headers: Record<string, string> = {};
      if (stored?.token) {
        headers.Authorization = `Bearer ${stored.token}`;
      }
      const res = await fetch(`/api/games/${encodeURIComponent(game.id)}/download`, {
        headers,
        credentials: 'include',
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || `Không thể tải xuống "${game.fileName || game.name}".`);
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = game.fileName || `${game.name}.jar`;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : `Không thể tải xuống "${game.fileName || game.name}".`
      );
    }
  };

  const handleDeleteGame = async (id: string) => {
    const res = await fetch(`/api/games/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) {
      setGames((prev) => prev.filter((g) => g.id !== id));
    }
  };

  const handleBackHome = () => {
    persistActiveSessionId(null);
    setActiveSession(null);
    void fetchSessions().catch(() => {});
  };

  if (authStatus !== 'authenticated') {
    return (
      <div className="min-h-screen flex items-center justify-center night-sky-bg text-slate-100 px-4">
        {authStatus === 'checking' ? (
          <div className="text-sm text-slate-400 font-mono">Đang kiểm tra phiên đăng nhập...</div>
        ) : (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="access-password-title"
            className="w-full max-w-md rounded-xl border border-slate-700/90 bg-[#0D152E] p-6 space-y-5 shadow-2xl"
          >
            <div className="flex items-start gap-3.5">
              <div className="w-10 h-10 rounded-lg border border-slate-700/80 bg-[#131E40] flex items-center justify-center text-blue-400 shrink-0">
                <KeyRound className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h1 id="access-password-title" className="text-lg font-semibold text-slate-100">
                  Nhập mật khẩu truy cập
                </h1>
                <p className="text-xs text-slate-400">
                  Phiên đăng nhập được lưu tự động trong 30 ngày trên thiết bị này.
                </p>
              </div>
            </div>

            <form onSubmit={(e) => void handleLoginSubmit(e)} className="space-y-4">
              <div className="space-y-2">
                <input
                  ref={passwordInputRef}
                  type="password"
                  value={passwordInput}
                  onChange={(e) => {
                    setPasswordInput(e.target.value);
                    if (authError) setAuthError(null);
                  }}
                  placeholder="Nhập mật khẩu (PASS_KEY)..."
                  aria-label="Mật khẩu truy cập"
                  autoComplete="current-password"
                  className="w-full px-3.5 py-2.5 rounded-lg border border-slate-700 bg-[#060918] text-slate-100 placeholder:text-slate-500 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent"
                />
                {authError && (
                  <p role="alert" className="text-xs text-rose-300">
                    {authError}
                  </p>
                )}
              </div>

              <button
                type="submit"
                disabled={isLoggingIn || !passwordInput.trim()}
                className="w-full inline-flex items-center justify-center px-4 py-2.5 min-h-[40px] rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors disabled:opacity-60 cursor-pointer"
              >
                {isLoggingIn ? 'Đang xác thực...' : 'Xác nhận truy cập'}
              </button>
            </form>
          </div>
        )}
      </div>
    );
  }

  if (activeSession) {
    return (
      <EmulatorPage
        session={activeSession}
        onBackHome={handleBackHome}
        onStopSession={handleStopSession}
      />
    );
  }

  return (
    <HomePage
      games={games}
      sessions={sessions}
      isLoading={isLoading}
      launchingGameId={launchingGameId}
      onUploadFiles={handleUploadFiles}
      onLoadSamples={handleLoadSamples}
      onCreateSession={handleCreateSession}
      onOpenSession={handleOpenSession}
      onRestartSession={handleRestartSession}
      onRenameSession={handleRenameSession}
      onDeleteSession={handleDeleteSession}
      onDownloadGame={handleDownloadGame}
      onDeleteGame={handleDeleteGame}
      errorMessage={errorMessage}
      onClearError={() => setErrorMessage(null)}
      onLogout={handleLogout}
    />
  );
}

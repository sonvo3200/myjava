import React, { useEffect, useRef, useState } from 'react';
import { Download, Gamepad2, LogOut, Pencil, Play, Plus, RotateCcw, Trash2, Upload } from 'lucide-react';
import type { EmulatorSessionInfo, StoredGame, SystemStats } from '../emulator/types';

interface HomePageProps {
  games: StoredGame[];
  sessions: EmulatorSessionInfo[];
  isLoading: boolean;
  launchingGameId: string | null;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  onLoadSamples: () => Promise<void>;
  onCreateSession: (game: StoredGame) => Promise<boolean>;
  onOpenSession: (session: EmulatorSessionInfo) => Promise<void> | void;
  onRestartSession: (sessionId: string) => Promise<void>;
  onRenameSession: (sessionId: string, name: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onDownloadGame: (game: StoredGame) => Promise<void>;
  onDeleteGame: (id: string) => Promise<void>;
  errorMessage: string | null;
  onClearError: () => void;
  onLogout: () => void;
}

interface FlyingIconItem {
  id: number;
  iconDataUrl: string | null;
  name: string;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

const FlyingIconOverlayItem: React.FC<{
  item: FlyingIconItem;
  onDone: (id: number) => void;
}> = ({ item, onDone }) => {
  const elRef = useRef<HTMLDivElement>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const midX = (item.startX + item.endX) / 2;
    const midY = Math.min(item.startY, item.endY) - 48;
    const anim = el.animate(
      [
        {
          transform: `translate3d(${item.startX}px, ${item.startY}px, 0) scale(1)`,
          opacity: 1,
        },
        {
          transform: `translate3d(${midX}px, ${midY}px, 0) scale(0.82)`,
          opacity: 0.95,
          offset: 0.45,
        },
        {
          transform: `translate3d(${item.endX}px, ${item.endY}px, 0) scale(0.32)`,
          opacity: 0.15,
        },
      ],
      {
        duration: 560,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
      }
    );
    anim.onfinish = () => onDoneRef.current(item.id);
    return () => anim.cancel();
  }, [item]);

  return (
    <div
      ref={elRef}
      aria-hidden="true"
      className="fixed top-0 left-0 z-50 pointer-events-none w-11 h-11 rounded-lg overflow-hidden shadow-lg shadow-blue-500/30"
    >
      {item.iconDataUrl ? (
        <img
          src={item.iconDataUrl}
          alt={item.name}
          className="w-11 h-11 rounded-lg border border-blue-400/70 object-contain bg-slate-950 lcd-pixelated"
        />
      ) : (
        <div className="w-11 h-11 rounded-lg border border-blue-400/70 bg-[#131E40] flex items-center justify-center text-blue-300">
          <Gamepad2 className="w-5 h-5" />
        </div>
      )}
    </div>
  );
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRam(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

function formatElapsedDdHhMmSs(totalMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(totalMs / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) {
    return `${days}:${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  if (minutes > 0) {
    return `${minutes}:${pad(seconds)}`;
  }
  return `${seconds}`;
}

type ConfirmDeleteTarget =
  | { kind: 'session'; session: EmulatorSessionInfo }
  | { kind: 'game'; game: StoredGame }
  | null;

export const HomePage: React.FC<HomePageProps> = ({
  games,
  sessions,
  isLoading,
  launchingGameId,
  onUploadFiles,
  onLoadSamples,
  onCreateSession,
  onOpenSession,
  onRestartSession,
  onRenameSession,
  onDeleteSession,
  onDownloadGame,
  onDeleteGame,
  errorMessage,
  onClearError,
  onLogout,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const activeTabBtnRef = useRef<HTMLButtonElement>(null);
  const gameIconRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const nextFlyIdRef = useRef(1);
  const [isProcessing, setIsProcessing] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [downloadingGameId, setDownloadingGameId] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmDeleteTarget>(null);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [renameTarget, setRenameTarget] = useState<EmulatorSessionInfo | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [isSavingRename, setIsSavingRename] = useState(false);
  const [syncedAt, setSyncedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [systemStats, setSystemStats] = useState<SystemStats | null>(null);
  const [activeTab, setActiveTab] = useState<'active' | 'library'>('active');
  const [flyingIcons, setFlyingIcons] = useState<FlyingIconItem[]>([]);
  const [activeTabPulse, setActiveTabPulse] = useState(false);

  useEffect(() => {
    let active = true;
    const loadStats = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await fetch('/api/system-stats');
        if (!res.ok || !active) return;
        const data = (await res.json()) as SystemStats;
        if (active) setSystemStats(data);
      } catch {
        // Ignore transient polling failures
      }
    };
    const onWake = () => {
      if (typeof document === 'undefined' || !document.hidden) {
        void loadStats();
      }
    };
    void loadStats();
    const timer = window.setInterval(() => {
      void loadStats();
    }, 5000);
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('pageshow', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('pageshow', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, []);

  useEffect(() => {
    const ts = Date.now();
    setSyncedAt(ts);
    setNow(ts);
  }, [sessions]);

  const hasRunningSession = sessions.some((s) => s.status === 'running');
  useEffect(() => {
    if (!hasRunningSession) return;
    const syncClock = () => {
      if (typeof document === 'undefined' || !document.hidden) {
        setNow(Date.now());
      }
    };
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNow(Date.now());
    }, 1000);
    document.addEventListener('visibilitychange', syncClock);
    window.addEventListener('pageshow', syncClock);
    window.addEventListener('focus', syncClock);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncClock);
      window.removeEventListener('pageshow', syncClock);
      window.removeEventListener('focus', syncClock);
    };
  }, [hasRunningSession]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsProcessing(true);
    try {
      await onUploadFiles(files);
      setActiveTab('library');
    } finally {
      setIsProcessing(false);
      e.target.value = '';
    }
  };

  const handleLoadSamplesClick = async () => {
    setIsProcessing(true);
    try {
      await onLoadSamples();
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSessionAction = async (sessionId: string, action: () => Promise<void>) => {
    setBusySessionId(sessionId);
    try {
      await action();
    } finally {
      setBusySessionId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmTarget) return;
    setIsConfirmingDelete(true);
    try {
      if (confirmTarget.kind === 'session') {
        await handleSessionAction(confirmTarget.session.sessionId, () =>
          onDeleteSession(confirmTarget.session.sessionId)
        );
      } else {
        await onDeleteGame(confirmTarget.game.id);
      }
      setConfirmTarget(null);
    } finally {
      setIsConfirmingDelete(false);
    }
  };

  const openRenameModal = (session: EmulatorSessionInfo) => {
    setRenameTarget(session);
    setRenameValue(session.sessionName?.trim() || session.gameName);
    window.setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 0);
  };

  const handleConfirmRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    setIsSavingRename(true);
    try {
      await onRenameSession(renameTarget.sessionId, trimmed);
      setRenameTarget(null);
    } finally {
      setIsSavingRename(false);
    }
  };

  const handleCreateSessionWithFly = async (game: StoredGame) => {
    const iconEl = gameIconRefs.current.get(game.id);
    const fromRect = iconEl?.getBoundingClientRect();
    const ok = await onCreateSession(game);
    if (!ok) return;

    const toRect = activeTabBtnRef.current?.getBoundingClientRect();
    if (fromRect && toRect) {
      const id = nextFlyIdRef.current++;
      const endX = toRect.left + toRect.width / 2 - fromRect.width / 2;
      const endY = toRect.top + toRect.height / 2 - fromRect.height / 2;
      setFlyingIcons((prev) => [
        ...prev,
        {
          id,
          iconDataUrl: game.iconDataUrl,
          name: game.name,
          startX: fromRect.left,
          startY: fromRect.top,
          endX,
          endY,
        },
      ]);
    }
  };

  const handleFlyingIconDone = (id: number) => {
    setFlyingIcons((prev) => prev.filter((item) => item.id !== id));
    setActiveTabPulse(true);
    window.setTimeout(() => setActiveTabPulse(false), 320);
  };

  return (
    <div className="min-h-screen flex flex-col night-sky-bg text-slate-100">
      {/* Top Bar */}
      <header className="border-b border-slate-800/80 bg-[#0A1024]/80 backdrop-blur-md">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 min-h-16 py-2.5 grid grid-cols-[1fr_auto] md:grid-cols-[1fr_auto_1fr] items-center gap-x-4 gap-y-2">
          <a
            href="#library"
            className="text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0 justify-self-start"
          >
            MicroEmu Web
          </a>

          <div
            className="col-span-2 md:col-span-1 order-3 md:order-2 justify-self-center font-mono text-xs text-[#bcf170] tabular-nums whitespace-nowrap text-center"
            aria-label="Thông số CPU và RAM máy chủ"
          >
            {systemStats
              ? `CPU:${systemStats.cpuPercent.toFixed(1)}% - RAM:${formatRam(systemStats.ramUsedBytes)}/${formatRam(systemStats.ramTotalBytes)}`
              : 'CPU:--% - RAM:--/--'}
          </div>

          <div className="flex items-center gap-2 shrink-0 justify-self-end order-2 md:order-3">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isProcessing}
              aria-label="Tải lên"
              title="Tải lên"
              className="inline-flex items-center justify-center gap-2 w-10 sm:w-auto px-0 sm:px-4 h-10 rounded-lg border border-white bg-[#e5a030] text-[#2242ee] font-sans text-[16px] font-bold hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0A1024] transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              <span className="hidden sm:inline">Tải lên</span>
            </button>
            <button
              type="button"
              onClick={onLogout}
              aria-label="Đăng xuất"
              title="Đăng xuất"
              className="inline-flex items-center justify-center w-10 h-10 rounded-lg border border-slate-700/90 bg-[#101936] text-slate-300 hover:text-white hover:bg-[#19264F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0A1024] transition-colors shrink-0 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".jar,.jar.zip,.zip,.jad"
              multiple
              onChange={handleFileChange}
              className="hidden"
            />
          </div>
        </div>
      </header>

      {/* Secondary Navigation Header */}
      <div className="border-b border-slate-800/80 bg-[#080D1E]/90 backdrop-blur-md">
        <nav
          aria-label="Menu điều hướng"
          className="max-w-5xl mx-auto px-4 sm:px-6 flex items-center justify-center gap-8 h-11"
        >
          <button
            ref={activeTabBtnRef}
            type="button"
            onClick={() => setActiveTab('active')}
            aria-current={activeTab === 'active' ? 'page' : undefined}
            className={`relative h-full inline-flex items-center gap-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'active'
                ? 'text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <span>Hoạt động</span>
            <span
              className={`font-mono text-xs tabular-nums transition-transform duration-200 ${
                activeTabPulse ? 'scale-125 text-blue-300 font-semibold' : 'text-slate-400'
              }`}
            >
              {sessions.length}
            </span>
            {activeTab === 'active' && (
              <span
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-500 rounded-t-sm"
              />
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('library')}
            aria-current={activeTab === 'library' ? 'page' : undefined}
            className={`relative h-full inline-flex items-center gap-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'library'
                ? 'text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <span>Thư Viện</span>
            <span className="font-mono text-xs tabular-nums text-slate-400">
              {games.length}
            </span>
            {activeTab === 'library' && (
              <span
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-500 rounded-t-sm"
              />
            )}
          </button>
        </nav>
      </div>

      {/* Main Content */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-6 py-8 space-y-6">
        {errorMessage && (
          <div
            role="alert"
            className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg border border-rose-500/35 bg-rose-950/60 text-rose-200 text-sm"
          >
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={onClearError}
              className="text-xs font-medium text-rose-300 hover:text-white underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Đóng
            </button>
          </div>
        )}

        {activeTab === 'active' && (
          <section aria-label="Hoạt động" className="space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold tracking-tight text-slate-100">
                Phiên đang chạy ngầm
              </h2>
              <span className="text-xs text-slate-400 tabular-nums">
                {sessions.filter((s) => s.status === 'running').length} đang hoạt động · Dữ liệu lưu trên máy chủ
              </span>
            </div>

            {sessions.length === 0 ? (
              <div className="rounded-xl border border-slate-800/90 bg-[#0D152E]/90 px-6 py-14 text-center space-y-4">
                <div className="w-12 h-12 rounded-xl bg-[#131E40] border border-slate-700/80 mx-auto flex items-center justify-center text-slate-300">
                  <Gamepad2 className="w-6 h-6" />
                </div>
                <div className="space-y-1 max-w-md mx-auto">
                  <h3 className="text-base font-semibold text-slate-100">
                    Chưa có phiên nào đang hoạt động
                  </h3>
                  <p className="text-sm text-slate-400">
                    Hãy chuyển sang mục Thư Viện và nhấn Tạo phiên để khởi chạy game giả lập.
                  </p>
                </div>
                <div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('library')}
                    className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-500 transition-colors cursor-pointer"
                  >
                    <span>Mở Thư Viện</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-slate-800/90 bg-[#0D152E]/90 divide-y divide-slate-800/80 overflow-hidden">
                {sessions.map((session) => {
                  const isBusy = busySessionId === session.sessionId;
                  const isRunning = session.status === 'running';
                  const isStopped = session.status === 'stopped';
                  const displayName = session.sessionName?.trim() || session.gameName;
                  const matchedGame = games.find((g) => g.id === session.gameId);
                  const baseElapsedMs = typeof session.elapsedMs === 'number' ? session.elapsedMs : 0;
                  const displayElapsedMs = isRunning
                    ? baseElapsedMs + Math.max(0, now - syncedAt)
                    : baseElapsedMs;
                  const statusTone = isRunning
                    ? 'text-emerald-400 font-medium'
                    : session.status === 'error'
                      ? 'text-rose-400 font-medium'
                      : 'text-slate-400 font-medium';

                  return (
                    <div
                      key={session.sessionId}
                      onClick={(e) => {
                        if ((e.target as HTMLElement).closest('button')) return;
                        if (isBusy) return;
                        void handleSessionAction(session.sessionId, async () => {
                          await onOpenSession(session);
                        });
                      }}
                      className="px-5 py-4 space-y-3 hover:bg-slate-800/35 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-4 min-w-0">
                          {matchedGame?.iconDataUrl ? (
                            <img
                              src={matchedGame.iconDataUrl}
                              alt={displayName}
                              referrerPolicy="no-referrer"
                              className={`w-11 h-11 rounded-lg border object-contain bg-slate-950 lcd-pixelated shrink-0 ${
                                isRunning && session.networkConnected
                                  ? 'border-[#9fdee9]'
                                  : 'border-slate-700'
                              }`}
                            />
                          ) : (
                            <div
                              className={`w-11 h-11 rounded-lg border bg-[#131E40] flex items-center justify-center text-slate-300 shrink-0 ${
                                isRunning && session.networkConnected
                                  ? 'border-[#9fdee9]'
                                  : 'border-slate-700/80'
                              }`}
                            >
                              <Gamepad2 className="w-5 h-5" />
                            </div>
                          )}

                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <h3
                                className={`text-base font-semibold truncate ${
                                  isStopped ? 'text-slate-400' : 'text-[#f2fc8d]'
                                }`}
                              >
                                {displayName}
                              </h3>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openRenameModal(session);
                                }}
                                aria-label={`Đổi tên phiên ${displayName}`}
                                title="Đổi tên phiên"
                                className="inline-flex items-center justify-center w-7 h-7 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors shrink-0 disabled:opacity-60 cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                              <span
                                className={`font-mono tabular-nums ${statusTone}`}
                                title="Thời gian phiên đã chạy"
                              >
                                {formatElapsedDdHhMmSs(displayElapsedMs)}
                              </span>
                              <span aria-hidden="true" className="text-slate-600">·</span>
                              <span
                                className={`font-mono tabular-nums ${
                                  isStopped ? 'text-slate-400' : 'text-[#ffa67c]'
                                }`}
                              >
                                #{session.sessionId.slice(0, 8)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={`Restart ${displayName}`}
                              title="Restart"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSessionAction(session.sessionId, () =>
                                  onRestartSession(session.sessionId)
                                );
                              }}
                              className="inline-flex items-center justify-center gap-2 w-10 sm:w-auto px-0 sm:px-3.5 h-10 rounded-lg border border-slate-700 bg-[#131E40] text-slate-100 text-sm font-medium hover:bg-[#1B2A57] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
                            >
                              <RotateCcw className={`w-4 h-4 ${isBusy ? 'animate-spin' : ''}`} />
                              <span className="hidden sm:inline">Restart</span>
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmTarget({ kind: 'session', session });
                              }}
                              aria-label={`Xóa phiên ${displayName}`}
                              title="Xóa phiên"
                              className="inline-flex items-center justify-center gap-1.5 w-10 sm:w-auto px-0 sm:px-3 h-10 rounded-lg border border-slate-700/90 bg-[#101936] text-slate-300 text-sm font-medium hover:text-rose-300 hover:border-rose-500/40 hover:bg-rose-950/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                              <span className="hidden sm:inline">Xóa</span>
                            </button>
                          </div>
                          {isRunning && typeof session.ramBytes === 'number' && session.ramBytes > 0 && (
                            <span
                              className="text-[11px] font-mono tabular-nums text-slate-400 leading-none"
                              title="RAM phiên đang sử dụng"
                            >
                              RAM: {formatRam(session.ramBytes)}
                            </span>
                          )}
                        </div>
                      </div>

                      {session.status === 'error' && session.lastErrorLog && (
                        <div
                          role="alert"
                          className="rounded-lg border border-rose-500/35 bg-rose-950/50 px-3 py-2 text-xs font-mono text-rose-200 break-words"
                        >
                          {session.lastErrorLog}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {activeTab === 'library' && (
          <section id="library" className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <div className="space-y-1.5">
                <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-100 text-balance">
                  Danh sách game đã upload
                </h1>
                <div className="flex flex-wrap items-center gap-2 text-sm text-slate-400">
                  <span className="tabular-nums">{games.length} trò chơi</span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span>OpenJDK 21 · MicroEmulator 2.0.4</span>
                </div>
              </div>
            </div>


          {/* Games List */}
          {isLoading ? (
            <div className="rounded-xl border border-slate-800/90 bg-[#0D152E]/90 divide-y divide-slate-800/80">
              {[0, 1].map((idx) => (
                <div key={idx} className="p-4 flex items-center justify-between gap-4 animate-pulse">
                  <div className="flex items-center gap-4">
                    <div className="w-11 h-11 rounded-lg bg-slate-800" />
                    <div className="space-y-2">
                      <div className="w-40 h-4 bg-slate-800 rounded" />
                      <div className="w-56 h-3 bg-slate-800 rounded" />
                    </div>
                  </div>
                  <div className="w-20 h-9 bg-slate-800 rounded-lg" />
                </div>
              ))}
            </div>
          ) : games.length === 0 ? (
            <div className="rounded-xl border border-slate-800/90 bg-[#0D152E]/90 px-6 py-14 text-center space-y-4">
              <div className="w-12 h-12 rounded-xl bg-[#131E40] border border-slate-700/80 mx-auto flex items-center justify-center text-slate-300">
                <Gamepad2 className="w-6 h-6" />
              </div>
              <div className="space-y-1 max-w-md mx-auto">
                <h2 className="text-base font-semibold text-slate-100">
                  Chưa có game nào được upload
                </h2>
                <p className="text-sm text-slate-400">
                  Hãy tải lên tệp .jar từ máy tính của bạn hoặc thêm nhanh 2 game mẫu để chạy thử trên giả lập 240×320.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-500 transition-colors cursor-pointer"
                >
                  <Upload className="w-4 h-4" />
                  <span>Chọn tệp .jar</span>
                </button>
                <button
                  type="button"
                  onClick={handleLoadSamplesClick}
                  className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg border border-slate-700 bg-[#131E40] text-slate-200 text-sm font-medium hover:bg-[#1B2A57] transition-colors cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Thêm game mẫu (.jar)</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-800/90 bg-[#0D152E]/90 divide-y divide-slate-800/80 overflow-hidden">
              {games.map((game) => {
                const isLaunching = launchingGameId === game.id;
                return (
                  <div
                    key={game.id}
                    className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-slate-800/35 transition-colors"
                  >
                    <div className="flex items-center gap-4 min-w-0">
                      <div
                        ref={(el) => {
                          if (el) gameIconRefs.current.set(game.id, el);
                          else gameIconRefs.current.delete(game.id);
                        }}
                        className="shrink-0"
                      >
                        {game.iconDataUrl ? (
                          <img
                            src={game.iconDataUrl}
                            alt={game.name}
                            referrerPolicy="no-referrer"
                            className="w-11 h-11 rounded-lg border border-slate-700 object-contain bg-slate-950 lcd-pixelated"
                          />
                        ) : (
                          <div className="w-11 h-11 rounded-lg border border-slate-700/80 bg-[#131E40] flex items-center justify-center text-slate-300">
                            <Gamepad2 className="w-5 h-5" />
                          </div>
                        )}
                      </div>

                      <div className="min-w-0 space-y-1">
                        <h2 className="text-base font-semibold text-slate-100 truncate">
                          {game.name}
                        </h2>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                          <span>{game.vendor}</span>
                          <span aria-hidden="true" className="text-slate-600">·</span>
                          <span className="font-mono tabular-nums">v{game.version}</span>
                          <span aria-hidden="true" className="text-slate-600">·</span>
                          <span className="font-mono tabular-nums">{formatBytes(game.fileSize)}</span>
                          <span aria-hidden="true" className="text-slate-600">·</span>
                          <span className="font-mono tabular-nums">
                            {sessions.filter((s) => s.gameId === game.id).length} phiên
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                      <button
                        type="button"
                        disabled={isLaunching}
                        onClick={() => void handleCreateSessionWithFly(game)}
                        className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
                      >
                        <Play className="w-4 h-4 fill-current" />
                        <span>{isLaunching ? 'Đang tạo...' : 'Tạo phiên'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={downloadingGameId === game.id}
                        onClick={() => {
                          setDownloadingGameId(game.id);
                          void onDownloadGame(game).finally(() => {
                            setDownloadingGameId((curr) => (curr === game.id ? null : curr));
                          });
                        }}
                        aria-label={`Tải xuống ${game.fileName || game.name}`}
                        title="Tải xuống"
                        className="inline-flex items-center justify-center w-10 h-10 rounded-lg border border-slate-700/90 bg-[#101936] text-slate-300 hover:text-white hover:border-blue-500/40 hover:bg-[#19264F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors shrink-0 disabled:opacity-60 cursor-pointer"
                      >
                        <Download className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmTarget({ kind: 'game', game })}
                        aria-label={`Xóa ${game.name}`}
                        title="Xóa game"
                        className="inline-flex items-center justify-center w-10 h-10 rounded-lg border border-slate-700/90 bg-[#101936] text-slate-400 hover:text-rose-300 hover:border-rose-500/40 hover:bg-rose-950/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 transition-colors shrink-0 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          </section>
        )}
      </main>

      {confirmTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm px-4"
          onClick={() => {
            if (!isConfirmingDelete) setConfirmTarget(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !isConfirmingDelete) {
              setConfirmTarget(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="confirm-delete-title"
            className="w-full max-w-md rounded-xl border border-slate-700/90 bg-[#0D152E] p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-2">
              <h2 id="confirm-delete-title" className="text-lg font-semibold text-slate-100">
                {confirmTarget.kind === 'session' ? 'Xác nhận xóa phiên' : 'Xác nhận xóa game'}
              </h2>
              <p className="text-sm text-slate-300 leading-relaxed">
                {confirmTarget.kind === 'session'
                  ? `Bạn có chắc chắn muốn xóa phiên "${confirmTarget.session.sessionName?.trim() || confirmTarget.session.gameName}"? Toàn bộ dữ liệu lưu (RMS) của phiên này trên máy chủ sẽ bị xóa vĩnh viễn.`
                  : `Bạn có chắc chắn muốn xóa game "${confirmTarget.game.name}"? Tệp .jar sẽ bị xóa khỏi máy chủ.`}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isConfirmingDelete}
                onClick={() => setConfirmTarget(null)}
                className="px-4 py-2 min-h-[40px] rounded-lg border border-slate-700 bg-[#131E40] text-slate-200 text-sm font-medium hover:bg-[#1B2A57] transition-colors whitespace-nowrap disabled:opacity-60 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={isConfirmingDelete}
                onClick={() => void handleConfirmDelete()}
                className="px-4 py-2 min-h-[40px] rounded-lg bg-rose-600 text-white text-sm font-medium hover:bg-rose-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 transition-colors whitespace-nowrap disabled:opacity-60 cursor-pointer"
              >
                {isConfirmingDelete ? 'Đang xóa...' : 'Xác nhận xóa'}
              </button>
            </div>
          </div>
        </div>
      )}

      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm px-4"
          onClick={() => {
            if (!isSavingRename) setRenameTarget(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !isSavingRename) {
              setRenameTarget(null);
            }
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="rename-session-title"
            className="w-full max-w-md rounded-xl border border-slate-700/90 bg-[#0D152E] p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleConfirmRename(e)}
          >
            <div className="space-y-1.5">
              <h2 id="rename-session-title" className="text-lg font-semibold text-slate-100">
                Đổi tên phiên
              </h2>
              <p className="text-xs text-slate-400">
                Chỉ đổi tên hiển thị của phiên, không ảnh hưởng tới game đang chạy.
              </p>
            </div>
            <div>
              <input
                ref={renameInputRef}
                type="text"
                maxLength={80}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder={renameTarget.gameName}
                aria-label="Tên phiên mới"
                className="w-full px-3.5 py-2.5 rounded-lg border border-slate-700 bg-[#060918] text-slate-100 placeholder:text-slate-500 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isSavingRename}
                onClick={() => setRenameTarget(null)}
                className="px-4 py-2 min-h-[40px] rounded-lg border border-slate-700 bg-[#131E40] text-slate-200 text-sm font-medium hover:bg-[#1B2A57] transition-colors whitespace-nowrap disabled:opacity-60 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={isSavingRename || !renameValue.trim()}
                className="px-4 py-2 min-h-[40px] rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors whitespace-nowrap disabled:opacity-60 cursor-pointer"
              >
                {isSavingRename ? 'Đang lưu...' : 'Lưu tên'}
              </button>
            </div>
          </form>
        </div>
      )}

      {flyingIcons.map((item) => (
        <FlyingIconOverlayItem
          key={item.id}
          item={item}
          onDone={handleFlyingIconDone}
        />
      ))}
    </div>
  );
};

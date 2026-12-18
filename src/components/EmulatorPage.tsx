import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Keyboard,
  Loader2,
  RotateCcw,
  Scaling,
  Square,
} from 'lucide-react';
import {
  SCREEN_HEIGHT,
  SCREEN_WIDTH,
  type EmulatorSessionInfo,
  type EmulatorStatusInfo,
  type MicroEmuButton,
} from '../emulator/types';

interface EmulatorPageProps {
  session: EmulatorSessionInfo;
  onBackHome: () => void;
  onStopSession: (sessionId: string) => Promise<boolean>;
}

const NAV_KEY_FROM_KEYBOARD: Record<string, MicroEmuButton> = {
  ArrowUp: 'UP',
  ArrowDown: 'DOWN',
  ArrowLeft: 'LEFT',
  ArrowRight: 'RIGHT',
  Enter: 'SELECT',
  F1: 'SOFT1',
  Escape: 'SOFT1',
  F2: 'SOFT2',
};

function isMobileTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const mobileUa = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
    navigator.userAgent
  );
  return coarse || mobileUa;
}

const MIN_SCREEN_DIMENSION = 120;
const MAX_SCREEN_DIMENSION = 1280;
const SCREEN_SIZE_POPUP_WIDTH = 220;

function clampScreenDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(MIN_SCREEN_DIMENSION, Math.min(MAX_SCREEN_DIMENSION, Math.round(value)));
}

function readStoredScreenSize(
  sessionId: string,
  fallbackWidth = SCREEN_WIDTH,
  fallbackHeight = SCREEN_HEIGHT
): { width: number; height: number } {
  const safeFallback = {
    width: clampScreenDimension(fallbackWidth, SCREEN_WIDTH),
    height: clampScreenDimension(fallbackHeight, SCREEN_HEIGHT),
  };
  try {
    if (typeof window === 'undefined') return safeFallback;
    const raw = window.localStorage.getItem(`microemu_screen_size_${sessionId}`);
    if (!raw) return safeFallback;
    const parsed = JSON.parse(raw) as { width?: number; height?: number };
    return {
      width: clampScreenDimension(Number(parsed.width), safeFallback.width),
      height: clampScreenDimension(Number(parsed.height), safeFallback.height),
    };
  } catch {
    return safeFallback;
  }
}

function saveStoredScreenSize(sessionId: string, size: { width: number; height: number }): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(`microemu_screen_size_${sessionId}`, JSON.stringify(size));
  } catch {
    // Ignore storage restrictions
  }
}

const cachedSessionFrames = new Map<string, HTMLCanvasElement>();

function rememberSessionFrame(sessionId: string, canvas: HTMLCanvasElement): void {
  if (cachedSessionFrames.has(sessionId)) {
    cachedSessionFrames.delete(sessionId);
  }
  cachedSessionFrames.set(sessionId, canvas);
  if (cachedSessionFrames.size > 12) {
    const oldestKey = cachedSessionFrames.keys().next().value;
    if (oldestKey) {
      cachedSessionFrames.delete(oldestKey);
    }
  }
}

export const EmulatorPage: React.FC<EmulatorPageProps> = ({
  session,
  onBackHome,
  onStopSession,
}) => {
  const initialCachedCanvas =
    session.status === 'running' ? (cachedSessionFrames.get(session.sessionId) ?? null) : null;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const hiddenInputRef = useRef<HTMLInputElement>(null);
  const mobileKeyboardBtnRef = useRef<HTMLButtonElement>(null);
  const sizeTriggerRef = useRef<HTMLButtonElement>(null);
  const sizePopupRef = useRef<HTMLDivElement>(null);
  const widthInputRef = useRef<HTMLInputElement>(null);
  const kbHistoryPushedRef = useRef(false);
  const kbViewportShrankRef = useRef(false);
  const pointerActiveRef = useRef(false);
  const lastPointerCoordsRef = useRef<{ x: number; y: number } | null>(null);
  const wheelAccumRef = useRef<{ x: number; y: number; lastAt: number }>({ x: 0, y: 0, lastAt: 0 });
  const hasFrameRef = useRef(Boolean(initialCachedCanvas));
  const lastFrameCanvasRef = useRef<HTMLCanvasElement | null>(initialCachedCanvas);
  const pendingResizeRef = useRef<{ width: number; height: number } | null>(null);
  const frameTimesRef = useRef<number[]>([]);
  const isRestartingRef = useRef(false);
  const isComposingRef = useRef(false);
  const justCommittedCompositionRef = useRef(false);
  const handledDeleteBeforeInputRef = useRef(false);
  const virtualKeysRef = useRef<Set<MicroEmuButton>>(new Set());
  const physicalKeysRef = useRef<Set<MicroEmuButton>>(new Set());
  const activePhysicalCharsRef = useRef<Set<string>>(new Set());

  const [screenSize, setScreenSize] = useState<{ width: number; height: number }>(() =>
    readStoredScreenSize(
      session.sessionId,
      session.screenWidth ?? SCREEN_WIDTH,
      session.screenHeight ?? SCREEN_HEIGHT
    )
  );
  const screenSizeRef = useRef(screenSize);
  screenSizeRef.current = screenSize;

  const [sizePopupOpen, setSizePopupOpen] = useState(false);
  const [sizePopupCoords, setSizePopupCoords] = useState<{ top: number; left: number }>({
    top: 64,
    left: 12,
  });
  const [widthInput, setWidthInput] = useState(() => String(screenSize.width));
  const [heightInput, setHeightInput] = useState(() => String(screenSize.height));

  const [isStopping, setIsStopping] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [isWaitingNetwork, setIsWaitingNetwork] = useState(false);
  const [streamFps, setStreamFps] = useState(0);
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false);
  const [liveSessionName, setLiveSessionName] = useState<string | null>(
    session.sessionName?.trim() || null
  );
  const displaySessionName = liveSessionName?.trim() || session.sessionName?.trim() || session.gameName;
  const [status, setStatus] = useState<EmulatorStatusInfo>({
    state:
      session.status === 'error'
        ? 'error'
        : session.status === 'stopped'
          ? 'stopped'
          : initialCachedCanvas
            ? 'running'
            : 'loading',
    activeScreenTitle: session.sessionName?.trim() || session.gameName,
    warningDetail: session.status === 'error' ? session.lastErrorLog ?? undefined : undefined,
  });
  const sessionStateRef = useRef<EmulatorStatusInfo['state']>(status.state);
  sessionStateRef.current = status.state;
  const [virtualPressedKeys, setVirtualPressedKeys] = useState<Set<MicroEmuButton>>(new Set());
  const [physicalPressedKeys, setPhysicalPressedKeys] = useState<Set<MicroEmuButton>>(new Set());

  useEffect(() => {
    setLiveSessionName(session.sessionName?.trim() || null);
  }, [session.sessionId, session.sessionName]);

  useEffect(() => {
    const next = readStoredScreenSize(
      session.sessionId,
      session.screenWidth ?? SCREEN_WIDTH,
      session.screenHeight ?? SCREEN_HEIGHT
    );
    screenSizeRef.current = next;
    setScreenSize(next);
    setWidthInput(String(next.width));
    setHeightInput(String(next.height));
    setSizePopupOpen(false);
  }, [session.sessionId]);

  useEffect(() => {
    if (session.status === 'stopped') {
      cachedSessionFrames.delete(session.sessionId);
      isRestartingRef.current = false;
      setIsRestarting(false);
      setIsWaitingNetwork(false);
      frameTimesRef.current = [];
      setStreamFps(0);
      setStatus((prev) => ({
        ...prev,
        state: 'stopped',
        warningDetail: undefined,
      }));
    }
  }, [session.sessionId, session.status]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || status.state !== 'running' || isRestartingRef.current) {
        if (frameTimesRef.current.length > 0) {
          frameTimesRef.current = [];
        }
        setStreamFps(0);
        return;
      }
      const cutoff = performance.now() - 1000;
      const kept = frameTimesRef.current.filter((t) => t >= cutoff);
      frameTimesRef.current = kept;
      setStreamFps((prev) => (prev === kept.length ? prev : kept.length));
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [status.state]);

  const drawBootScreen = (message: string) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width || screenSizeRef.current.width;
    const h = canvas.height || screenSizeRef.current.height;
    ctx.save();
    ctx.fillStyle = '#060918';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#F1F5F9';
    ctx.font = '600 13px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(session.gameName.slice(0, 26), w / 2, Math.round(h / 2 - 12));
    ctx.fillStyle = '#94A3B8';
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillText(message, w / 2, Math.round(h / 2 + 12));
    ctx.textAlign = 'left';
    ctx.restore();
  };

  useEffect(() => {
    let closed = false;
    let reconnectTimer: number | null = null;
    let zombieCheckTimer: number | null = null;
    let networkMonitorTimer: number | null = null;
    let fatalSessionMissing = false;
    let pendingFrameData: { data: ArrayBuffer; seq: number } | null = null;
    let isDecodingFrame = false;
    let rafDrawId: number | null = null;
    let inFlightPingSentAt: number | null = null;
    let firstUnackedPingAt: number | null = null;
    let connectStartedAt = 0;
    let disconnectedAt: number | null = null;
    let clientBinarySeq = 0;
    let resyncGen = 0;
    let activeResyncToken: number | null = null;
    let lastResyncSentAt = 0;
    let resumedAt = Date.now();
    let blurredAt: number | null = null;

    const cachedCanvas =
      session.status === 'running' ? (cachedSessionFrames.get(session.sessionId) ?? null) : null;
    hasFrameRef.current = Boolean(cachedCanvas);
    lastFrameCanvasRef.current = cachedCanvas;
    pendingResizeRef.current = null;
    frameTimesRef.current = [];
    setStreamFps(0);
    setIsWaitingNetwork(false);
    setStatus({
      state:
        session.status === 'error'
          ? 'error'
          : session.status === 'stopped'
            ? 'stopped'
            : cachedCanvas
              ? 'running'
              : 'loading',
      activeScreenTitle: session.gameName,
      warningDetail: session.status === 'error' ? session.lastErrorLog ?? undefined : undefined,
    });
    if (cachedCanvas && canvasRef.current) {
      const ctx = canvasRef.current.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cachedCanvas, 0, 0, canvasRef.current.width, canvasRef.current.height);
      }
    } else {
      drawBootScreen(session.status === 'stopped' ? 'Phiên đang dừng' : 'Đang kết nối phiên...');
    }

    const clearZombieTimer = () => {
      if (zombieCheckTimer !== null) {
        window.clearTimeout(zombieCheckTimer);
        zombieCheckTimer = null;
      }
    };

    const scheduleBackingBlit = () => {
      if (rafDrawId !== null || closed || document.hidden) return;
      rafDrawId = window.requestAnimationFrame(() => {
        rafDrawId = null;
        if (closed || document.hidden) return;
        const canvas = canvasRef.current;
        const backing = lastFrameCanvasRef.current;
        if (!canvas || !backing) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(backing, 0, 0, canvas.width, canvas.height);
      });
    };

    const pumpFrameDecode = async () => {
      if (isDecodingFrame) return;
      isDecodingFrame = true;
      try {
        while (!closed && !document.hidden && pendingFrameData) {
          const { data: nextData, seq: frameSeq } = pendingFrameData;
          pendingFrameData = null;

          const bytes = new Uint8Array(nextData);
          if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
            const ws = wsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'frameAck', seq: frameSeq }));
            }
            continue;
          }

          try {
            const blob = new Blob([nextData], { type: 'image/png' });
            const bitmap = await createImageBitmap(blob);
            if (closed || document.hidden) {
              bitmap.close();
              break;
            }

            if (!lastFrameCanvasRef.current) {
              lastFrameCanvasRef.current = document.createElement('canvas');
            }
            const backing = lastFrameCanvasRef.current;
            const targetW = bitmap.width || screenSizeRef.current.width;
            const targetH = bitmap.height || screenSizeRef.current.height;
            if (backing.width !== targetW || backing.height !== targetH) {
              backing.width = targetW;
              backing.height = targetH;
            }
            const backingCtx = backing.getContext('2d');
            if (backingCtx) {
              backingCtx.drawImage(bitmap, 0, 0, targetW, targetH);
            }
            bitmap.close();

            rememberSessionFrame(session.sessionId, backing);
            hasFrameRef.current = true;
            scheduleBackingBlit();
            if (isRestartingRef.current) {
              isRestartingRef.current = false;
              setIsRestarting(false);
            }
            if (typeof navigator === 'undefined' || navigator.onLine !== false) {
              setIsWaitingNetwork(false);
            }
            setStatus((prev) =>
              prev.state === 'running' && !prev.warningDetail
                ? prev
                : { ...prev, state: 'running', warningDetail: undefined }
            );
            frameTimesRef.current.push(performance.now());
          } catch {
            // Ignore malformed PNG frame
          } finally {
            const ws = wsRef.current;
            if (!closed && !document.hidden && ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'frameAck', seq: frameSeq }));
            }
          }
        }
      } finally {
        isDecodingFrame = false;
        if (!closed && !document.hidden && pendingFrameData) {
          void pumpFrameDecode();
        }
      }
    };

    const sendPingCheck = () => {
      const ws = wsRef.current;
      if (
        closed ||
        document.hidden ||
        isRestartingRef.current ||
        sessionStateRef.current !== 'running'
      ) {
        return;
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const now = Date.now();
      inFlightPingSentAt = now;
      if (firstUnackedPingAt === null) {
        firstUnackedPingAt = now;
      }
      ws.send(JSON.stringify({ type: 'ping', ts: now }));
    };

    const forceReconnectSocket = (deadWs: WebSocket | null) => {
      if (closed || fatalSessionMissing) return;
      if (deadWs && wsRef.current === deadWs) {
        wsRef.current = null;
      }
      if (deadWs) {
        try {
          deadWs.close();
        } catch {
          // Ignore close error on half-open socket
        }
      }
      if (disconnectedAt === null) {
        disconnectedAt = Date.now();
      }
      inFlightPingSentAt = null;
      firstUnackedPingAt = null;
      activeResyncToken = null;
      pendingFrameData = null;
      clearZombieTimer();
      connect();
    };

    const connect = () => {
      if (closed || fatalSessionMissing) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      clearZombieTimer();
      clientBinarySeq = 0;
      activeResyncToken = null;
      pendingFrameData = null;
      inFlightPingSentAt = null;
      firstUnackedPingAt = null;
      connectStartedAt = Date.now();

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const initialVisible = document.hidden ? '0' : '1';
      const initialSize = screenSizeRef.current;
      const wsUrl = `${protocol}//${window.location.host}/ws/emulator?sessionId=${encodeURIComponent(
        session.sessionId
      )}&visible=${initialVisible}&width=${initialSize.width}&height=${initialSize.height}`;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed || wsRef.current !== ws) return;
        disconnectedAt = null;
        inFlightPingSentAt = null;
        firstUnackedPingAt = null;
        clearZombieTimer();
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          setIsWaitingNetwork(false);
        }
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'visibility', visible: !document.hidden }));
          if (pendingResizeRef.current) {
            const pending = pendingResizeRef.current;
            pendingResizeRef.current = null;
            ws.send(JSON.stringify({ type: 'resize', width: pending.width, height: pending.height }));
          }
          if (hasFrameRef.current && sessionStateRef.current === 'running' && !document.hidden) {
            sendPingCheck();
          }
        }
      };

      ws.onmessage = (event) => {
        if (closed || wsRef.current !== ws) return;

        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data) as {
              type: string;
              ts?: number;
              resyncToken?: number;
              congested?: boolean;
              state?: EmulatorStatusInfo['state'];
              message?: string | null;
              title?: string;
              sessionName?: string | null;
              screenWidth?: number;
              screenHeight?: number;
            };
            if (msg.type === 'resyncAck') {
              clearZombieTimer();
              firstUnackedPingAt = null;
              if (typeof msg.resyncToken === 'number' && msg.resyncToken === activeResyncToken) {
                activeResyncToken = null;
              }
              if (typeof navigator === 'undefined' || navigator.onLine !== false) {
                setIsWaitingNetwork(false);
              }
              return;
            }
            if (msg.type === 'pong') {
              clearZombieTimer();
              activeResyncToken = null;
              inFlightPingSentAt = null;
              firstUnackedPingAt = null;
              if (typeof msg.ts === 'number' && msg.ts < resumedAt) {
                return;
              }
              const rtt = typeof msg.ts === 'number' ? Math.max(0, Date.now() - msg.ts) : 0;
              const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
              setIsWaitingNetwork(
                sessionStateRef.current === 'running' &&
                  !isRestartingRef.current &&
                  (offline || Boolean(msg.congested) || rtt >= 1200)
              );
              return;
            }
            if (msg.type === 'sessionRenamed') {
              setLiveSessionName(typeof msg.sessionName === 'string' && msg.sessionName.trim() ? msg.sessionName.trim() : null);
            } else if (msg.type === 'screenSize') {
              if (typeof msg.screenWidth === 'number' && typeof msg.screenHeight === 'number') {
                const syncedSize = {
                  width: clampScreenDimension(msg.screenWidth, screenSizeRef.current.width),
                  height: clampScreenDimension(msg.screenHeight, screenSizeRef.current.height),
                };
                screenSizeRef.current = syncedSize;
                setScreenSize(syncedSize);
                saveStoredScreenSize(session.sessionId, syncedSize);
              }
            } else if (msg.type === 'status' && msg.state) {
              clearZombieTimer();
              if (typeof msg.sessionName === 'string') {
                setLiveSessionName(msg.sessionName.trim() || null);
              } else if (msg.sessionName === null) {
                setLiveSessionName(null);
              }
              if (typeof msg.screenWidth === 'number' && typeof msg.screenHeight === 'number') {
                const syncedSize = {
                  width: clampScreenDimension(msg.screenWidth, screenSizeRef.current.width),
                  height: clampScreenDimension(msg.screenHeight, screenSizeRef.current.height),
                };
                screenSizeRef.current = syncedSize;
                setScreenSize(syncedSize);
                saveStoredScreenSize(session.sessionId, syncedSize);
              }
              if (msg.state === 'error' || msg.state === 'stopped') {
                if (msg.state === 'stopped') {
                  cachedSessionFrames.delete(session.sessionId);
                }
                isRestartingRef.current = false;
                setIsRestarting(false);
                inFlightPingSentAt = null;
                setIsWaitingNetwork(false);
                frameTimesRef.current = [];
                setStreamFps(0);
                pendingFrameData = null;
                activeResyncToken = null;
                clearZombieTimer();
              }
              setStatus((prev) => ({
                ...prev,
                state: msg.state!,
                activeScreenTitle: msg.title || prev.activeScreenTitle,
                warningDetail:
                  msg.message === null
                    ? undefined
                    : msg.message || prev.warningDetail,
              }));
            } else if (msg.type === 'error') {
              isRestartingRef.current = false;
              setIsRestarting(false);
              inFlightPingSentAt = null;
              setIsWaitingNetwork(false);
              if (msg.message?.includes('không còn tồn tại')) {
                fatalSessionMissing = true;
                cachedSessionFrames.delete(session.sessionId);
              }
              setStatus({
                state: 'error',
                activeScreenTitle: session.gameName,
                warningDetail: msg.message || 'Lỗi kết nối giả lập.',
              });
            } else if (msg.type === 'log' && msg.message) {
              setStatus((prev) => ({ ...prev, warningDetail: msg.message || undefined }));
            }
          } catch {
            // Ignore non-JSON text
          }
          return;
        }

        if (event.data instanceof ArrayBuffer) {
          clientBinarySeq += 1;
          clearZombieTimer();
          activeResyncToken = null;
          firstUnackedPingAt = null;
          if (document.hidden) return;
          pendingFrameData = { data: event.data, seq: clientBinarySeq };
          void pumpFrameDecode();
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        if (!closed && !hasFrameRef.current) {
          isRestartingRef.current = false;
          setIsRestarting(false);
          setIsWaitingNetwork(false);
          setStatus((prev) => ({
            ...prev,
            state: 'error',
            warningDetail: 'Mất kết nối WebSocket tới máy chủ giả lập.',
          }));
        }
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (disconnectedAt === null) {
          disconnectedAt = Date.now();
        }
        pendingFrameData = null;
        inFlightPingSentAt = null;
        firstUnackedPingAt = null;
        activeResyncToken = null;
        clearZombieTimer();
        if (closed || fatalSessionMissing) return;
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (
          offline &&
          hasFrameRef.current &&
          sessionStateRef.current === 'running' &&
          !document.hidden &&
          !isRestartingRef.current
        ) {
          setIsWaitingNetwork(true);
        }
        const delayMs = document.hidden ? 1500 : 120;
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          if (!closed) {
            connect();
          }
        }, delayMs);
      };
    };

    const pauseToBackground = () => {
      releaseAllActiveInputs();
      frameTimesRef.current = [];
      setStreamFps(0);
      pendingFrameData = null;
      inFlightPingSentAt = null;
      firstUnackedPingAt = null;
      activeResyncToken = null;
      clearZombieTimer();
      setIsWaitingNetwork(false);
      if (rafDrawId !== null) {
        window.cancelAnimationFrame(rafDrawId);
        rafDrawId = null;
      }
      sendSocket({ type: 'visibility', visible: false });
    };

    const triggerResync = () => {
      if (closed || document.hidden || fatalSessionMissing) return;
      const now = Date.now();
      resumedAt = now;
      blurredAt = null;

      if (hasFrameRef.current && lastFrameCanvasRef.current) {
        scheduleBackingBlit();
      }

      const ws = wsRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        connect();
        return;
      }
      if (ws.readyState === WebSocket.CONNECTING) {
        return;
      }
      if (now - lastResyncSentAt < 150) {
        return;
      }

      lastResyncSentAt = now;
      inFlightPingSentAt = null;
      resyncGen += 1;
      const token = resyncGen;
      activeResyncToken = token;

      ws.send(JSON.stringify({ type: 'visibility', visible: true, resyncToken: token }));

      clearZombieTimer();
      zombieCheckTimer = window.setTimeout(() => {
        zombieCheckTimer = null;
        if (
          closed ||
          document.hidden ||
          activeResyncToken !== token ||
          wsRef.current !== ws
        ) {
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          return;
        }
        forceReconnectSocket(ws);
      }, 2500);

      if (hasFrameRef.current && sessionStateRef.current === 'running' && !isRestartingRef.current) {
        sendPingCheck();
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        pauseToBackground();
      } else {
        triggerResync();
      }
    };

    const onFreeze = () => {
      pauseToBackground();
    };

    const onResume = () => {
      if (!document.hidden) {
        triggerResync();
      }
    };

    const onPageHide = () => {
      pauseToBackground();
    };

    const onPageShow = () => {
      if (!document.hidden) {
        triggerResync();
      }
    };

    const onBlur = () => {
      blurredAt = Date.now();
      releaseAllActiveInputs();
    };

    const onFocus = () => {
      if (document.hidden) return;
      if (blurredAt !== null && Date.now() - blurredAt >= 150) {
        triggerResync();
      } else {
        blurredAt = null;
        if (hasFrameRef.current && lastFrameCanvasRef.current) {
          scheduleBackingBlit();
        }
      }
    };

    const onOffline = () => {
      if (!closed && sessionStateRef.current === 'running' && !isRestartingRef.current) {
        setIsWaitingNetwork(true);
      }
    };

    const onOnline = () => {
      if (closed) return;
      inFlightPingSentAt = null;
      firstUnackedPingAt = null;
      disconnectedAt = null;
      setIsWaitingNetwork(false);
      if (!document.hidden) {
        triggerResync();
      }
    };

    const onConnectionChange = () => {
      if (closed || document.hidden) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (sessionStateRef.current === 'running' && !isRestartingRef.current) {
          setIsWaitingNetwork(true);
        }
        return;
      }
      // Network interface changed (e.g. Wi-Fi <-> 4G): verify liveness and fast-recover if socket went half-open
      triggerResync();
    };

    networkMonitorTimer = window.setInterval(() => {
      if (closed) return;
      if (document.hidden || isRestartingRef.current || sessionStateRef.current !== 'running') {
        inFlightPingSentAt = null;
        firstUnackedPingAt = null;
        if (sessionStateRef.current !== 'running' || isRestartingRef.current) {
          setIsWaitingNetwork(false);
        }
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setIsWaitingNetwork(true);
        return;
      }
      const ws = wsRef.current;
      const now = Date.now();
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        inFlightPingSentAt = null;
        firstUnackedPingAt = null;
        if (ws && ws.readyState === WebSocket.CONNECTING && now - connectStartedAt >= 6000) {
          forceReconnectSocket(ws);
          return;
        }
        if (
          hasFrameRef.current &&
          disconnectedAt !== null &&
          now - disconnectedAt >= 1200 &&
          now - resumedAt >= 1200
        ) {
          setIsWaitingNetwork(true);
        }
        return;
      }
      disconnectedAt = null;
      if (firstUnackedPingAt !== null) {
        const stalledMs = now - firstUnackedPingAt;
        if (stalledMs >= 1400) {
          setIsWaitingNetwork(true);
        }
        // Proactively cut and replace half-open/zombie sockets (e.g. direct Wi-Fi <-> 4G switch on-screen)
        if (stalledMs >= 4200) {
          forceReconnectSocket(ws);
          return;
        }
      }
      if (inFlightPingSentAt !== null && now - inFlightPingSentAt < 2100) {
        return;
      }
      inFlightPingSentAt = now;
      if (firstUnackedPingAt === null) {
        firstUnackedPingAt = now;
      }
      ws.send(JSON.stringify({ type: 'ping', ts: now }));
    }, 700);

    const navConnection =
      typeof navigator !== 'undefined'
        ? ((navigator as Navigator & { connection?: EventTarget }).connection ?? null)
        : null;

    connect();
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('freeze', onFreeze);
    document.addEventListener('resume', onResume);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    try {
      navConnection?.addEventListener?.('change', onConnectionChange);
    } catch {
      // Ignore unsupported Network Information API
    }

    return () => {
      closed = true;
      kbHistoryPushedRef.current = false;
      pendingFrameData = null;
      inFlightPingSentAt = null;
      firstUnackedPingAt = null;
      activeResyncToken = null;
      clearZombieTimer();
      if (networkMonitorTimer !== null) {
        window.clearInterval(networkMonitorTimer);
      }
      if (rafDrawId !== null) {
        window.cancelAnimationFrame(rafDrawId);
        rafDrawId = null;
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('freeze', onFreeze);
      document.removeEventListener('resume', onResume);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      try {
        navConnection?.removeEventListener?.('change', onConnectionChange);
      } catch {
        // Ignore unsupported Network Information API
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      releaseAllActiveInputs();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [session.sessionId, session.gameName]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (hasFrameRef.current && status.state !== 'stopped' && lastFrameCanvasRef.current) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(lastFrameCanvasRef.current, 0, 0, canvas.width, canvas.height);
      }
      return;
    }
    drawBootScreen(status.state === 'stopped' ? 'Phiên đang dừng' : 'Đang kết nối phiên...');
  }, [screenSize.width, screenSize.height]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const STEP_THRESHOLD_PX = 80;
    const MAX_STEPS_PER_EVENT = 3;

    const onCanvasWheel = (e: WheelEvent) => {
      if (isRestartingRef.current || sessionStateRef.current === 'stopped') {
        return;
      }
      e.preventDefault();
      e.stopPropagation();

      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 320 : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      const now = performance.now();
      const acc = wheelAccumRef.current;

      if (now - acc.lastAt > 300) {
        acc.x = 0;
        acc.y = 0;
      }
      acc.lastAt = now;

      if (Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dx) > 0) {
        if ((acc.x > 0 && dx < 0) || (acc.x < 0 && dx > 0)) {
          acc.x = 0;
        }
        acc.x += dx;
        let steps = 0;
        while (Math.abs(acc.x) >= STEP_THRESHOLD_PX && steps < MAX_STEPS_PER_EVENT) {
          const btn: MicroEmuButton = acc.x > 0 ? 'RIGHT' : 'LEFT';
          acc.x -= Math.sign(acc.x) * STEP_THRESHOLD_PX;
          sendSocket({ type: 'keyDown', key: btn });
          sendSocket({ type: 'keyUp', key: btn });
          steps += 1;
        }
        if (steps >= MAX_STEPS_PER_EVENT) {
          acc.x = 0;
        }
      } else if (Math.abs(dy) > 0) {
        if ((acc.y > 0 && dy < 0) || (acc.y < 0 && dy > 0)) {
          acc.y = 0;
        }
        acc.y += dy;
        let steps = 0;
        while (Math.abs(acc.y) >= STEP_THRESHOLD_PX && steps < MAX_STEPS_PER_EVENT) {
          const btn: MicroEmuButton = acc.y > 0 ? 'DOWN' : 'UP';
          acc.y -= Math.sign(acc.y) * STEP_THRESHOLD_PX;
          sendSocket({ type: 'keyDown', key: btn });
          sendSocket({ type: 'keyUp', key: btn });
          steps += 1;
        }
        if (steps >= MAX_STEPS_PER_EVENT) {
          acc.y = 0;
        }
      }
    };

    canvas.addEventListener('wheel', onCanvasWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onCanvasWheel);
    };
  }, [session.sessionId]);

  const sendSocket = (payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const releaseAllActiveInputs = () => {
    const allButtons = new Set<MicroEmuButton>([
      ...virtualKeysRef.current,
      ...physicalKeysRef.current,
    ]);
    if (virtualKeysRef.current.size > 0) {
      virtualKeysRef.current.clear();
      setVirtualPressedKeys(new Set());
    }
    if (physicalKeysRef.current.size > 0) {
      physicalKeysRef.current.clear();
      setPhysicalPressedKeys(new Set());
    }
    for (const btn of allButtons) {
      sendSocket({ type: 'keyUp', key: btn });
    }
    if (activePhysicalCharsRef.current.size > 0) {
      for (const ch of Array.from(activePhysicalCharsRef.current)) {
        sendSocket({ type: 'charUp', char: ch });
      }
      activePhysicalCharsRef.current.clear();
    }
    if (pointerActiveRef.current) {
      pointerActiveRef.current = false;
      const coords = lastPointerCoordsRef.current;
      lastPointerCoordsRef.current = null;
      if (coords) {
        sendSocket({ type: 'pointerUp', ...coords });
      }
    }
  };

  // Independent virtual (on-screen) & physical key press/release handlers
  const handleVirtualKeyDown = (button: MicroEmuButton) => {
    if (virtualKeysRef.current.has(button)) return;
    virtualKeysRef.current.add(button);
    setVirtualPressedKeys(new Set(virtualKeysRef.current));
    if (!physicalKeysRef.current.has(button)) {
      sendSocket({ type: 'keyDown', key: button });
    }
  };

  const handleVirtualKeyUp = (button: MicroEmuButton) => {
    if (!virtualKeysRef.current.has(button)) return;
    virtualKeysRef.current.delete(button);
    setVirtualPressedKeys(new Set(virtualKeysRef.current));
    if (!physicalKeysRef.current.has(button)) {
      sendSocket({ type: 'keyUp', key: button });
    }
  };

  const handlePhysicalNavDown = (button: MicroEmuButton) => {
    if (physicalKeysRef.current.has(button)) return;
    physicalKeysRef.current.add(button);
    setPhysicalPressedKeys(new Set(physicalKeysRef.current));
    if (!virtualKeysRef.current.has(button)) {
      sendSocket({ type: 'keyDown', key: button });
    }
  };

  const handlePhysicalNavUp = (button: MicroEmuButton) => {
    if (!physicalKeysRef.current.has(button)) return;
    physicalKeysRef.current.delete(button);
    setPhysicalPressedKeys(new Set(physicalKeysRef.current));
    if (!virtualKeysRef.current.has(button)) {
      sendSocket({ type: 'keyUp', key: button });
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Never conflict with mobile OS virtual keyboard hidden input or screen size numeric inputs
      if (
        e.target === hiddenInputRef.current ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const navButton = NAV_KEY_FROM_KEYBOARD[e.key];
      if (navButton !== undefined) {
        e.preventDefault();
        if (!e.repeat) {
          handlePhysicalNavDown(navButton);
        }
        return;
      }

      if (e.key === 'Backspace') {
        e.preventDefault();
        sendSocket({ type: 'specialKey', key: 'BACK_SPACE' });
        return;
      }

      if (e.key === 'Delete') {
        e.preventDefault();
        sendSocket({ type: 'specialKey', key: 'DELETE' });
        return;
      }

      // Direct text & digit input (no multi-tap, works for letters, digits 0-9, spaces, symbols)
      if (!e.isComposing && e.key !== 'Process' && e.key.length === 1) {
        e.preventDefault();
        if (!e.repeat) {
          activePhysicalCharsRef.current.add(e.key);
          sendSocket({ type: 'charDown', char: e.key });
        } else {
          // Allow key repeat when holding a text key
          sendSocket({ type: 'charDown', char: e.key });
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (
        e.target === hiddenInputRef.current ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }

      const navButton = NAV_KEY_FROM_KEYBOARD[e.key];
      if (navButton !== undefined) {
        e.preventDefault();
        handlePhysicalNavUp(navButton);
        return;
      }

      if (e.key.length === 1 && activePhysicalCharsRef.current.delete(e.key)) {
        e.preventDefault();
        sendSocket({ type: 'charUp', char: e.key });
      }
    };

    const onWindowBlur = () => {
      for (const btn of Array.from(physicalKeysRef.current)) {
        handlePhysicalNavUp(btn);
      }
      for (const ch of Array.from(activePhysicalCharsRef.current)) {
        sendSocket({ type: 'charUp', char: ch });
      }
      activePhysicalCharsRef.current.clear();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, []);

  const closeMobileKeyboard = (fromPopState = false) => {
    const input = hiddenInputRef.current;
    if (input && document.activeElement === input) {
      input.blur();
    }
    kbViewportShrankRef.current = false;
    setMobileKeyboardOpen(false);
    if (kbHistoryPushedRef.current) {
      kbHistoryPushedRef.current = false;
      if (!fromPopState) {
        try {
          window.history.back();
        } catch {
          // Ignore history error
        }
      }
    }
  };

  useEffect(() => {
    if (!mobileKeyboardOpen) return;

    const onOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && mobileKeyboardBtnRef.current?.contains(target)) {
        return;
      }
      if (target && target === hiddenInputRef.current) {
        return;
      }
      closeMobileKeyboard(false);
    };

    const onPopState = () => {
      closeMobileKeyboard(true);
    };

    const vv = window.visualViewport;
    const baselineHeight = window.innerHeight;
    const onVisualViewportResize = () => {
      if (!vv) return;
      const diff = Math.max(window.innerHeight, baselineHeight) - vv.height;
      if (diff > 100) {
        kbViewportShrankRef.current = true;
      } else if (kbViewportShrankRef.current && diff < 50) {
        closeMobileKeyboard(false);
      }
    };

    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('popstate', onPopState);
    vv?.addEventListener('resize', onVisualViewportResize);

    return () => {
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('popstate', onPopState);
      vv?.removeEventListener('resize', onVisualViewportResize);
    };
  }, [mobileKeyboardOpen]);

  const handleToggleMobileKeyboard = () => {
    // Only open native virtual keyboard on mobile/touch devices; desktop does nothing
    if (!isMobileTouchDevice()) {
      return;
    }
    const input = hiddenInputRef.current;
    if (!input) return;
    if (mobileKeyboardOpen || document.activeElement === input) {
      closeMobileKeyboard(false);
    } else {
      if (!kbHistoryPushedRef.current) {
        try {
          window.history.pushState({ microemuMobileKb: true }, '');
          kbHistoryPushedRef.current = true;
        } catch {
          // Ignore history error
        }
      }
      kbViewportShrankRef.current = false;
      input.value = '';
      input.focus({ preventScroll: true });
      setMobileKeyboardOpen(true);
    }
  };

  const updateSizePopupPosition = () => {
    const btn = sizeTriggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const top = Math.round(rect.bottom + 8);
    const centeredLeft = Math.round(rect.left + rect.width / 2 - SCREEN_SIZE_POPUP_WIDTH / 2);
    const maxLeft = Math.max(12, window.innerWidth - SCREEN_SIZE_POPUP_WIDTH - 12);
    const left = Math.max(12, Math.min(maxLeft, centeredLeft));
    setSizePopupCoords({ top, left });
  };

  useEffect(() => {
    if (!sizePopupOpen) return;
    updateSizePopupPosition();

    const onOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (sizeTriggerRef.current?.contains(target) || sizePopupRef.current?.contains(target)) {
        return;
      }
      setSizePopupOpen(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSizePopupOpen(false);
      }
    };

    const onWindowResize = () => {
      updateSizePopupPosition();
    };

    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onWindowResize);
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onWindowResize);
    };
  }, [sizePopupOpen]);

  const handleToggleSizePopup = () => {
    if (sizePopupOpen) {
      setSizePopupOpen(false);
      return;
    }
    setWidthInput(String(screenSizeRef.current.width));
    setHeightInput(String(screenSizeRef.current.height));
    updateSizePopupPosition();
    setSizePopupOpen(true);
    window.setTimeout(() => {
      widthInputRef.current?.focus();
      widthInputRef.current?.select();
    }, 0);
  };

  const handleApplyScreenSize = (e: React.FormEvent) => {
    e.preventDefault();
    const nextWidth = clampScreenDimension(Number(widthInput), screenSizeRef.current.width);
    const nextHeight = clampScreenDimension(Number(heightInput), screenSizeRef.current.height);
    const nextSize = { width: nextWidth, height: nextHeight };
    screenSizeRef.current = nextSize;
    setScreenSize(nextSize);
    setWidthInput(String(nextWidth));
    setHeightInput(String(nextHeight));
    saveStoredScreenSize(session.sessionId, nextSize);
    setSizePopupOpen(false);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      pendingResizeRef.current = null;
      ws.send(JSON.stringify({ type: 'resize', width: nextWidth, height: nextHeight }));
    } else {
      pendingResizeRef.current = nextSize;
    }
  };

  const handleRestart = () => {
    if (isRestartingRef.current) return;
    releaseAllActiveInputs();
    cachedSessionFrames.delete(session.sessionId);
    hasFrameRef.current = false;
    lastFrameCanvasRef.current = null;
    frameTimesRef.current = [];
    setStreamFps(0);
    isRestartingRef.current = true;
    setIsRestarting(true);
    setStatus((prev) => ({
      ...prev,
      state: 'loading',
      activeScreenTitle: displaySessionName,
      warningDetail: undefined,
    }));
    sendSocket({
      type: 'restart',
      width: screenSizeRef.current.width,
      height: screenSizeRef.current.height,
    });
  };

  const handleBack = () => {
    // Release any held keys and close WebSocket viewer; keep Java emulator running in background on server
    kbHistoryPushedRef.current = false;
    releaseAllActiveInputs();
    wsRef.current?.close();
    onBackHome();
  };

  const handleStop = async () => {
    if (isStopping) return;
    setIsStopping(true);
    kbHistoryPushedRef.current = false;
    releaseAllActiveInputs();
    let stopped = false;
    try {
      stopped = await onStopSession(session.sessionId);
    } finally {
      setIsStopping(false);
    }
    if (stopped) {
      cachedSessionFrames.delete(session.sessionId);
      wsRef.current?.close();
      onBackHome();
    }
  };

  const getCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const currentSize = screenSizeRef.current;
    const x = Math.max(0, Math.min(currentSize.width - 1, ((e.clientX - rect.left) / rect.width) * currentSize.width));
    const y = Math.max(0, Math.min(currentSize.height - 1, ((e.clientY - rect.top) / rect.height) * currentSize.height));
    return { x, y };
  };

  const bindTouchKey = (button: MicroEmuButton) => ({
    onPointerDown: (e: React.PointerEvent) => {
      e.preventDefault();
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      handleVirtualKeyDown(button);
    },
    onPointerUp: (e: React.PointerEvent) => {
      e.preventDefault();
      handleVirtualKeyUp(button);
    },
    onPointerCancel: () => handleVirtualKeyUp(button),
  });

  const isPressed = (button: MicroEmuButton) =>
    virtualPressedKeys.has(button) || physicalPressedKeys.has(button);

  const statusText =
    status.state === 'loading'
      ? 'Đang kết nối'
      : status.state === 'running'
        ? 'Đang chạy ngầm'
        : status.state === 'error'
          ? 'Lỗi phiên'
          : 'Đã dừng';

  return (
    <div className="min-h-screen flex flex-col night-sky-bg text-slate-100">
      {/* Hidden input used strictly on mobile phones to invoke OS virtual keyboard directly */}
      <input
        ref={hiddenInputRef}
        type="text"
        aria-hidden="true"
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        onFocus={() => setMobileKeyboardOpen(true)}
        onBlur={() => {
          kbViewportShrankRef.current = false;
          setMobileKeyboardOpen(false);
          if (kbHistoryPushedRef.current) {
            kbHistoryPushedRef.current = false;
            try {
              window.history.back();
            } catch {
              // Ignore history error
            }
          }
        }}
        onBeforeInput={(e) => {
          const nativeEvt = e.nativeEvent as InputEvent;
          if (nativeEvt.inputType === 'deleteContentBackward') {
            handledDeleteBeforeInputRef.current = true;
            sendSocket({ type: 'specialKey', key: 'BACK_SPACE' });
          } else if (nativeEvt.inputType === 'insertLineBreak') {
            sendSocket({ type: 'keyDown', key: 'SELECT' });
            sendSocket({ type: 'keyUp', key: 'SELECT' });
          }
        }}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          isComposingRef.current = false;
          const committed = e.data || e.currentTarget.value;
          if (committed) {
            justCommittedCompositionRef.current = true;
            sendSocket({ type: 'textInput', text: committed });
          }
          e.currentTarget.value = '';
        }}
        onInput={(e) => {
          if (isComposingRef.current) return;
          if (justCommittedCompositionRef.current) {
            justCommittedCompositionRef.current = false;
            e.currentTarget.value = '';
            return;
          }
          const val = e.currentTarget.value;
          if (val) {
            sendSocket({ type: 'textInput', text: val });
          }
          e.currentTarget.value = '';
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Backspace') {
            if (handledDeleteBeforeInputRef.current) {
              handledDeleteBeforeInputRef.current = false;
              return;
            }
            sendSocket({ type: 'specialKey', key: 'BACK_SPACE' });
          } else if (e.key === 'Enter') {
            e.preventDefault();
            sendSocket({ type: 'keyDown', key: 'SELECT' });
            sendSocket({ type: 'keyUp', key: 'SELECT' });
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            const btn = NAV_KEY_FROM_KEYBOARD[e.key];
            if (btn) {
              e.preventDefault();
              sendSocket({ type: 'keyDown', key: btn });
              sendSocket({ type: 'keyUp', key: btn });
            }
          }
        }}
        onKeyUp={(e) => {
          e.stopPropagation();
        }}
        className="fixed top-0 left-0 w-px h-px opacity-0 pointer-events-none text-[16px]"
      />

      {/* Control Header */}
      <header className="relative z-30 border-b border-slate-800/80 bg-[#0A1024]/80 backdrop-blur-md">
        <div className="max-w-5xl mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-2 sm:gap-3">
          <button
            type="button"
            onClick={handleBack}
            aria-label="Quay lại trang chủ"
            title="Quay lại trang chủ"
            className="inline-flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 rounded-lg border border-slate-700/90 bg-[#101936] text-slate-200 hover:bg-[#19264F] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors shrink-0 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-2 text-sm min-w-0 flex-1 md:flex-initial">
            <span
              className={`font-semibold truncate ${
                status.state === 'stopped' ? 'text-slate-400' : 'text-[#f2fc8d]'
              }`}
            >
              {displaySessionName}
            </span>
            <span className="hidden md:inline text-slate-600" aria-hidden="true">·</span>
            <span className="relative inline-flex items-center font-mono text-xs font-bold text-[#d0ab2e] tabular-nums whitespace-nowrap shrink-0">
              <button
                ref={sizeTriggerRef}
                type="button"
                onClick={handleToggleSizePopup}
                aria-expanded={sizePopupOpen}
                aria-label={`Tùy chỉnh kích thước màn hình (${screenSize.width}×${screenSize.height})`}
                title="Tùy chỉnh kích thước màn hình"
                className="inline-flex items-center justify-center rounded-md px-1.5 py-1 md:py-0.5 hover:bg-slate-800/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors cursor-pointer"
              >
                <Scaling className="w-4 h-4 md:hidden" />
                <span className="hidden md:inline">
                  {screenSize.width}×{screenSize.height}
                </span>
              </button>

              {sizePopupOpen &&
                createPortal(
                  <div
                    ref={sizePopupRef}
                    role="dialog"
                    aria-label="Kích thước màn hình giả lập"
                    style={{
                      top: `${sizePopupCoords.top}px`,
                      left: `${sizePopupCoords.left}px`,
                      width: `${SCREEN_SIZE_POPUP_WIDTH}px`,
                    }}
                    className="fixed z-50 rounded-xl border border-slate-700/90 bg-[#0D152E] p-3 shadow-2xl"
                  >
                    <form onSubmit={handleApplyScreenSize} className="space-y-2.5">
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1">
                          <span className="block text-[11px] font-medium text-slate-400">Ngang</span>
                          <input
                            ref={widthInputRef}
                            type="number"
                            inputMode="numeric"
                            min={MIN_SCREEN_DIMENSION}
                            max={MAX_SCREEN_DIMENSION}
                            value={widthInput}
                            onChange={(e) => setWidthInput(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#060918] text-slate-100 font-mono text-xs tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-400"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="block text-[11px] font-medium text-slate-400">Dọc</span>
                          <input
                            type="number"
                            inputMode="numeric"
                            min={MIN_SCREEN_DIMENSION}
                            max={MAX_SCREEN_DIMENSION}
                            value={heightInput}
                            onChange={(e) => setHeightInput(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-700 bg-[#060918] text-slate-100 font-mono text-xs tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-400"
                          />
                        </label>
                      </div>
                      <button
                        type="submit"
                        className="w-full px-3 py-1.5 min-h-[34px] rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors cursor-pointer"
                      >
                        Áp dụng
                      </button>
                    </form>
                  </div>,
                  document.body
                )}
            </span>
            <span className="hidden md:inline text-slate-600" aria-hidden="true">·</span>
            <span
              className={`hidden md:inline text-xs font-medium whitespace-nowrap ${
                status.state === 'running'
                  ? 'text-emerald-400'
                  : status.state === 'error'
                    ? 'text-rose-400'
                    : 'text-slate-400'
              }`}
            >
              {statusText}
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <span
              aria-label="Tốc độ khung hình hiện tại"
              title="Tốc độ khung hình truyền tải"
              className="font-mono font-bold text-[14px] text-[#eba5dd] tabular-nums whitespace-nowrap pr-0.5 sm:pr-1"
            >
              {streamFps} FPS
            </span>
            <button
              ref={mobileKeyboardBtnRef}
              type="button"
              onClick={handleToggleMobileKeyboard}
              aria-label="Bật bàn phím điện thoại"
              title="Bật bàn phím điện thoại"
              className={`inline-flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 rounded-lg border transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
                mobileKeyboardOpen
                  ? 'border-blue-500 bg-blue-600 text-white'
                  : 'border-slate-700/90 bg-[#131E40] text-slate-100 hover:bg-[#1B2A57]'
              }`}
            >
              <Keyboard className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={isRestarting}
              onClick={handleRestart}
              aria-label="Khởi động lại"
              title="Khởi động lại"
              className="inline-flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 rounded-lg border border-slate-700/90 bg-[#131E40] text-slate-100 hover:bg-[#1B2A57] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 transition-colors shrink-0 disabled:opacity-60 cursor-pointer"
            >
              <RotateCcw className={`w-4 h-4 ${isRestarting ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              disabled={isStopping}
              onClick={() => void handleStop()}
              aria-label="Dừng phiên"
              title="Dừng phiên"
              className="inline-flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 rounded-lg border border-rose-500/35 bg-[#121933] text-rose-300 hover:bg-rose-950/60 hover:border-rose-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 transition-colors shrink-0 disabled:opacity-60 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Emulator Stage */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 pt-1 pb-4 flex flex-col items-center justify-start gap-2">
        {status.state === 'error' && status.warningDetail && (
          <div
            role="alert"
            className="w-full max-w-sm rounded-lg border border-rose-500/35 bg-rose-950/60 px-3.5 py-2.5 text-xs font-mono text-rose-200 break-words"
          >
            {status.warningDetail}
          </div>
        )}

        {/* Emulator Screen & Controls */}
        <section
          aria-label="Thiết bị giả lập MicroEmulator"
          className="flex flex-col items-center gap-2.5 select-none shrink-0"
        >
          {/* LCD Screen (352x416 Antialiased canvas) */}
          <div className="relative rounded-lg overflow-hidden border border-slate-700/90 bg-black shadow-lg shadow-black/50">
            <canvas
              ref={canvasRef}
              width={screenSize.width}
              height={screenSize.height}
              style={{
                width: `min(${screenSize.width}px, calc(100vw - 2rem))`,
                aspectRatio: `${screenSize.width} / ${screenSize.height}`,
                height: 'auto',
              }}
              onPointerDown={(e) => {
                if (isRestarting || status.state === 'stopped') return;
                e.preventDefault();
                try {
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                } catch {
                  // Ignore unsupported pointer capture
                }
                pointerActiveRef.current = true;
                const coords = getCanvasCoords(e);
                lastPointerCoordsRef.current = coords;
                sendSocket({ type: 'pointerDown', ...coords });
              }}
              onPointerMove={(e) => {
                if (!pointerActiveRef.current) return;
                const coords = getCanvasCoords(e);
                const prev = lastPointerCoordsRef.current;
                if (
                  prev &&
                  Math.round(coords.x) === Math.round(prev.x) &&
                  Math.round(coords.y) === Math.round(prev.y)
                ) {
                  return;
                }
                lastPointerCoordsRef.current = coords;
                sendSocket({ type: 'pointerMove', ...coords });
              }}
              onPointerUp={(e) => {
                if (!pointerActiveRef.current) return;
                pointerActiveRef.current = false;
                lastPointerCoordsRef.current = null;
                try {
                  if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // Ignore release error
                }
                const coords = getCanvasCoords(e);
                sendSocket({ type: 'pointerUp', ...coords });
              }}
              onPointerCancel={(e) => {
                if (!pointerActiveRef.current) return;
                pointerActiveRef.current = false;
                const coords = lastPointerCoordsRef.current;
                lastPointerCoordsRef.current = null;
                try {
                  if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // Ignore release error
                }
                if (coords) {
                  sendSocket({ type: 'pointerUp', ...coords });
                }
              }}
              className="block cursor-default touch-none"
            />

            {isRestarting && (
              <div
                role="status"
                aria-live="polite"
                className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[#060918]/80 backdrop-blur-[2px] px-4 text-center"
              >
                <Loader2 className="w-6 h-6 text-blue-400 animate-spin" />
                <span className="text-sm font-medium text-slate-100">
                  Đang khởi động lại...
                </span>
              </div>
            )}

            {!isRestarting && isWaitingNetwork && status.state === 'running' && (
              <div
                role="status"
                aria-live="polite"
                className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[#060918]/75 backdrop-blur-[2px] px-4 text-center pointer-events-none"
              >
                <Loader2 className="w-6 h-6 text-blue-400 animate-spin" />
                <span className="text-sm font-medium text-slate-100">
                  Đang đợi mạng...
                </span>
              </div>
            )}
          </div>

          {/* Basic Keypad */}
          <div className="w-[240px]">
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                {...bindTouchKey('SOFT1')}
                className={`h-11 rounded-lg border text-[20px] font-medium transition-transform active:scale-[0.96] cursor-pointer whitespace-nowrap px-1 ${
                  isPressed('SOFT1')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#26cfb8] border-slate-700/90 text-[#a41c8e] hover:bg-[#1A2752]'
                }`}
              >
                L
              </button>
              <button
                type="button"
                aria-label="Lên"
                {...bindTouchKey('UP')}
                className={`h-11 rounded-lg border flex items-center justify-center transition-transform active:scale-[0.96] cursor-pointer ${
                  isPressed('UP')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#101936] border-slate-700/90 text-slate-100 hover:bg-[#1A2752]'
                }`}
              >
                <ArrowUp className="w-4 h-4" />
              </button>
              <button
                type="button"
                {...bindTouchKey('SOFT2')}
                className={`h-11 rounded-lg border text-[20px] font-medium transition-transform active:scale-[0.96] cursor-pointer whitespace-nowrap px-1 ${
                  isPressed('SOFT2')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#838f68] border-slate-700/90 text-[#a5f1f1] hover:bg-[#1A2752]'
                }`}
              >
                R
              </button>

              <button
                type="button"
                aria-label="Trái"
                {...bindTouchKey('LEFT')}
                className={`h-11 rounded-lg border flex items-center justify-center transition-transform active:scale-[0.96] cursor-pointer ${
                  isPressed('LEFT')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#101936] border-slate-700/90 text-slate-100 hover:bg-[#1A2752]'
                }`}
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label="OK"
                {...bindTouchKey('SELECT')}
                className={`h-11 rounded-lg border text-xs font-semibold transition-transform active:scale-[0.96] cursor-pointer ${
                  isPressed('SELECT')
                    ? 'bg-blue-500 border-blue-400 text-white'
                    : 'bg-blue-600 border-blue-500 text-white hover:bg-blue-500'
                }`}
              >
                OK
              </button>
              <button
                type="button"
                aria-label="Phải"
                {...bindTouchKey('RIGHT')}
                className={`h-11 rounded-lg border flex items-center justify-center transition-transform active:scale-[0.96] cursor-pointer ${
                  isPressed('RIGHT')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#101936] border-slate-700/90 text-slate-100 hover:bg-[#1A2752]'
                }`}
              >
                <ArrowRight className="w-4 h-4" />
              </button>

              <button
                type="button"
                aria-label="Phím sao"
                title="Phím *"
                {...bindTouchKey('KEY_STAR')}
                className={`h-11 rounded-lg border text-base font-semibold flex items-center justify-center transition-transform active:scale-[0.96] cursor-pointer touch-none ${
                  isPressed('KEY_STAR')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#101936] border-slate-700/90 text-slate-100 hover:bg-[#1A2752]'
                }`}
              >
                *
              </button>
              <button
                type="button"
                aria-label="Xuống"
                {...bindTouchKey('DOWN')}
                className={`h-11 rounded-lg border flex items-center justify-center transition-transform active:scale-[0.96] cursor-pointer touch-none ${
                  isPressed('DOWN')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#101936] border-slate-700/90 text-slate-100 hover:bg-[#1A2752]'
                }`}
              >
                <ArrowDown className="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label="Phím thăng"
                title="Phím #"
                {...bindTouchKey('KEY_POUND')}
                className={`h-11 rounded-lg border text-base font-semibold flex items-center justify-center transition-transform active:scale-[0.96] cursor-pointer touch-none ${
                  isPressed('KEY_POUND')
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#101936] border-slate-700/90 text-slate-100 hover:bg-[#1A2752]'
                }`}
              >
                #
              </button>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
};

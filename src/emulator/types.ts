export const SCREEN_WIDTH = 352;
export const SCREEN_HEIGHT = 416;

export type MicroEmuButton =
  | 'UP'
  | 'DOWN'
  | 'LEFT'
  | 'RIGHT'
  | 'SELECT'
  | 'SOFT1'
  | 'SOFT2'
  | 'KEY_NUM0'
  | 'KEY_NUM1'
  | 'KEY_NUM2'
  | 'KEY_NUM3'
  | 'KEY_NUM4'
  | 'KEY_NUM5'
  | 'KEY_NUM6'
  | 'KEY_NUM7'
  | 'KEY_NUM8'
  | 'KEY_NUM9'
  | 'KEY_STAR'
  | 'KEY_POUND';

export enum MicroEmuKey {
  UP = -1,
  DOWN = -2,
  LEFT = -3,
  RIGHT = -4,
  FIRE = -5,
  SOFT1 = -6,
  SOFT2 = -7,
  CLEAR = -8,
  KEY_NUM0 = 48,
  KEY_NUM1 = 49,
  KEY_NUM2 = 50,
  KEY_NUM3 = 51,
  KEY_NUM4 = 52,
  KEY_NUM5 = 53,
  KEY_NUM6 = 54,
  KEY_NUM7 = 55,
  KEY_NUM8 = 56,
  KEY_NUM9 = 57,
  KEY_STAR = 42,
  KEY_POUND = 35,
}

export enum GameAction {
  UP = 1,
  LEFT = 2,
  RIGHT = 5,
  DOWN = 6,
  FIRE = 8,
  GAME_A = 9,
  GAME_B = 10,
  GAME_C = 11,
  GAME_D = 12,
}

export interface MidletDescriptor {
  name: string;
  icon: string;
  className: string;
}

export interface StoredGame {
  id: string;
  name: string;
  vendor: string;
  version: string;
  mainClass: string;
  fileName: string;
  fileSize: number;
  iconDataUrl: string | null;
  uploadedAt: number;
  classCount: number;
  midlets: MidletDescriptor[];
}

export interface EmulatorSessionInfo {
  sessionId: string;
  gameId: string;
  gameName: string;
  sessionName?: string | null;
  startedAt: number;
  elapsedMs: number;
  status: 'running' | 'stopped' | 'error';
  lastErrorLog: string | null;
  viewerCount: number;
  ramBytes?: number | null;
  networkConnected?: boolean;
  screenWidth?: number;
  screenHeight?: number;
}

export interface EmulatorStatusInfo {
  state: 'idle' | 'loading' | 'running' | 'paused' | 'stopped' | 'error' | 'compatibility_fallback';
  activeScreenTitle?: string;
  warningDetail?: string;
}

export interface SystemStats {
  cpuPercent: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
}

import {
  getClassName,
  getMemberRef,
  getUtf8,
  parseClassFile,
  type ParsedClassFile,
} from './classFileParser';
import type { ParsedJar } from './jarParser';
import {
  GameAction,
  MicroEmuKey,
  SCREEN_HEIGHT,
  SCREEN_WIDTH,
  type EmulatorStatusInfo,
} from './types';

interface JavaObject {
  __class: string;
  __fields: Record<string, unknown>;
  __native?: unknown;
}

interface ExecutionFrame {
  cls: ParsedClassFile;
  methodName: string;
  descriptor: string;
  code: Uint8Array;
  locals: unknown[];
  stack: unknown[];
  pc: number;
  exceptionTable: Array<{
    startPc: number;
    endPc: number;
    handlerPc: number;
    catchType: number;
  }>;
}

interface VmThread {
  id: number;
  frames: ExecutionFrame[];
  sleepUntil: number;
  stopped: boolean;
  timerId: number | null;
}

interface NativeCommand {
  label: string;
  longLabel: string;
  commandType: number;
  priority: number;
  obj: JavaObject;
}

interface NativeGraphicsState {
  ctx: CanvasRenderingContext2D;
  color: number;
  translateX: number;
  translateY: number;
  clipX: number;
  clipY: number;
  clipW: number;
  clipH: number;
  fontObj: JavaObject;
  strokeStyle: number;
}

interface NativeImage {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  mutable: boolean;
}

interface NativeDisplayable {
  kind: 'canvas' | 'list' | 'form' | 'alert';
  obj: JavaObject;
  title: string;
  commands: NativeCommand[];
  listener: JavaObject | null;
  // For high-level List / Form / Alert
  items: string[];
  selectedIndex: number;
  bodyText: string;
}

function isJavaObject(v: unknown): v is JavaObject {
  return typeof v === 'object' && v !== null && '__class' in v;
}

function parseDescriptorArgs(desc: string): { args: string[]; ret: string } {
  const args: string[] = [];
  let i = 1; // skip '('
  while (i < desc.length && desc[i] !== ')') {
    const start = i;
    while (desc[i] === '[') i++;
    if (desc[i] === 'L') {
      const semi = desc.indexOf(';', i);
      i = semi === -1 ? desc.length : semi + 1;
    } else {
      i++;
    }
    args.push(desc.slice(start, i));
  }
  const closeIdx = desc.indexOf(')');
  const ret = closeIdx >= 0 ? desc.slice(closeIdx + 1) : 'V';
  return { args, ret };
}

function defaultFieldValue(desc: string): unknown {
  switch (desc[0]) {
    case 'B':
    case 'C':
    case 'S':
    case 'I':
    case 'Z':
    case 'F':
    case 'D':
      return 0;
    case 'J':
      return 0n;
    default:
      return null;
  }
}

export class MicroEmulatorCore {
  private jar: ParsedJar;
  private gameId: string;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private onStatusChange: (status: EmulatorStatusInfo) => void;

  private classes = new Map<string, ParsedClassFile>();
  private staticFields = new Map<string, Record<string, unknown>>();
  private initializedClasses = new Set<string>();
  private imageCache = new Map<string, NativeImage>();

  private midletObj: JavaObject | null = null;
  private currentDisplayable: NativeDisplayable | null = null;
  private displayObj: JavaObject | null = null;
  private threads = new Set<VmThread>();
  private nextThreadId = 1;
  private destroyed = false;
  private repaintScheduled = false;
  private repaintTimerId: number | null = null;
  private pressedKeyBits = 0;

  private audioCtx: AudioContext | null = null;
  private fallbackState: {
    active: boolean;
    reason: string;
    menuIndex: number;
    view: 'menu' | 'info' | 'keys';
  } | null = null;

  constructor(
    jar: ParsedJar,
    gameId: string,
    canvas: HTMLCanvasElement,
    onStatusChange: (status: EmulatorStatusInfo) => void
  ) {
    this.jar = jar;
    this.gameId = gameId;
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Không thể khởi tạo Canvas 2D cho màn hình 240×320.');
    }
    this.ctx = context;
    this.ctx.imageSmoothingEnabled = false;
    this.onStatusChange = onStatusChange;
  }

  public async start(): Promise<void> {
    this.destroyed = false;
    this.fallbackState = null;
    this.onStatusChange({ state: 'loading' });
    this.drawBootScreen();

    try {
      await this.preloadImages();

      const mainClassInternal = this.jar.mainClass.replace(/\./g, '/');
      if (!mainClassInternal) {
        this.activateCompatibilityFallback('Không tìm thấy thuộc tính MIDlet-1 hoặc Main-Class trong MANIFEST.MF.');
        return;
      }

      const cls = this.loadClass(mainClassInternal);
      if (!cls) {
        this.activateCompatibilityFallback(`Không tìm thấy lớp khởi động ${this.jar.mainClass} trong tệp .jar.`);
        return;
      }

      this.midletObj = this.instantiateObject(mainClassInternal);
      const initOk = this.runMethodSync(mainClassInternal, '<init>', '()V', [this.midletObj]);
      if (!initOk) return;

      const startOk = this.runMethodSync(mainClassInternal, 'startApp', '()V', [this.midletObj]);
      if (!startOk) return;

      this.onStatusChange({
        state: 'running',
        activeScreenTitle: this.currentDisplayable?.title || this.jar.name,
      });

      this.scheduleRepaint();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activateCompatibilityFallback(msg);
    }
  }

  public destroy(): void {
    this.destroyed = true;
    for (const t of this.threads) {
      t.stopped = true;
      if (t.timerId !== null) {
        window.clearTimeout(t.timerId);
      }
    }
    this.threads.clear();
    if (this.repaintTimerId !== null) {
      window.clearTimeout(this.repaintTimerId);
      this.repaintTimerId = null;
    }
    this.repaintScheduled = false;

    if (this.midletObj && !this.fallbackState?.active) {
      try {
        this.runMethodSync(this.midletObj.__class, 'destroyApp', '(Z)V', [this.midletObj, 1]);
      } catch {
        // Ignore teardown exceptions
      }
    }
    this.onStatusChange({ state: 'stopped' });
  }

  public async restart(): Promise<void> {
    this.destroy();
    this.classes.clear();
    this.staticFields.clear();
    this.initializedClasses.clear();
    this.midletObj = null;
    this.currentDisplayable = null;
    this.displayObj = null;
    this.pressedKeyBits = 0;
    await this.start();
  }

  public pressKey(keyCode: number): void {
    this.updateKeyStateBit(keyCode, true);

    if (this.fallbackState?.active) {
      this.handleFallbackKey(keyCode);
      return;
    }

    const disp = this.currentDisplayable;
    if (!disp) return;

    if (keyCode === MicroEmuKey.SOFT1 || keyCode === MicroEmuKey.SOFT2) {
      if (disp.commands.length > 0 && disp.listener) {
        const sorted = [...disp.commands].sort((a, b) => a.priority - b.priority);
        const cmd = keyCode === MicroEmuKey.SOFT1 ? sorted[0] : sorted[1] ?? sorted[0];
        if (cmd) {
          this.invokeCallback(disp.listener.__class, 'commandAction', '(Ljavax/microedition/lcdui/Command;Ljavax/microedition/lcdui/Displayable;)V', [
            disp.listener,
            cmd.obj,
            disp.obj,
          ]);
          return;
        }
      }
    }

    if (disp.kind === 'canvas') {
      this.invokeCallback(disp.obj.__class, 'keyPressed', '(I)V', [disp.obj, keyCode]);
    } else if (disp.kind === 'list') {
      const action = this.getGameAction(keyCode);
      if (action === GameAction.UP && disp.items.length > 0) {
        disp.selectedIndex = (disp.selectedIndex - 1 + disp.items.length) % disp.items.length;
        this.scheduleRepaint();
      } else if (action === GameAction.DOWN && disp.items.length > 0) {
        disp.selectedIndex = (disp.selectedIndex + 1) % disp.items.length;
        this.scheduleRepaint();
      } else if (action === GameAction.FIRE && disp.listener) {
        const selectCmd = disp.commands[0]?.obj ?? this.createCommandObject('Chọn', 1, 0);
        this.invokeCallback(disp.listener.__class, 'commandAction', '(Ljavax/microedition/lcdui/Command;Ljavax/microedition/lcdui/Displayable;)V', [
          disp.listener,
          selectCmd,
          disp.obj,
        ]);
      }
    }
  }

  public releaseKey(keyCode: number): void {
    this.updateKeyStateBit(keyCode, false);
    if (this.fallbackState?.active) return;

    const disp = this.currentDisplayable;
    if (disp && disp.kind === 'canvas') {
      this.invokeCallback(disp.obj.__class, 'keyReleased', '(I)V', [disp.obj, keyCode]);
    }
  }

  private updateKeyStateBit(keyCode: number, pressed: boolean): void {
    const action = this.getGameAction(keyCode);
    let bit = 0;
    if (action === GameAction.UP) bit = 1 << 1;
    else if (action === GameAction.DOWN) bit = 1 << 6;
    else if (action === GameAction.LEFT) bit = 1 << 2;
    else if (action === GameAction.RIGHT) bit = 1 << 5;
    else if (action === GameAction.FIRE) bit = 1 << 8;
    else if (action === GameAction.GAME_A) bit = 1 << 9;
    else if (action === GameAction.GAME_B) bit = 1 << 10;
    else if (action === GameAction.GAME_C) bit = 1 << 11;
    else if (action === GameAction.GAME_D) bit = 1 << 12;

    if (bit !== 0) {
      if (pressed) {
        this.pressedKeyBits |= bit;
      } else {
        this.pressedKeyBits &= ~bit;
      }
    }
  }

  private getGameAction(keyCode: number): number {
    switch (keyCode) {
      case MicroEmuKey.UP:
      case MicroEmuKey.KEY_NUM2:
        return GameAction.UP;
      case MicroEmuKey.DOWN:
      case MicroEmuKey.KEY_NUM8:
        return GameAction.DOWN;
      case MicroEmuKey.LEFT:
      case MicroEmuKey.KEY_NUM4:
        return GameAction.LEFT;
      case MicroEmuKey.RIGHT:
      case MicroEmuKey.KEY_NUM6:
        return GameAction.RIGHT;
      case MicroEmuKey.FIRE:
      case MicroEmuKey.KEY_NUM5:
        return GameAction.FIRE;
      case MicroEmuKey.KEY_NUM1:
        return GameAction.GAME_A;
      case MicroEmuKey.KEY_NUM3:
        return GameAction.GAME_B;
      case MicroEmuKey.KEY_NUM7:
        return GameAction.GAME_C;
      case MicroEmuKey.KEY_NUM9:
        return GameAction.GAME_D;
      default:
        return 0;
    }
  }

  private async preloadImages(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [path, bytes] of this.jar.entries.entries()) {
      if (/\.(png|jpg|jpeg|gif)$/i.test(path)) {
        promises.push(
          this.decodeImageBytes(bytes, path).then((img) => {
            if (img) {
              this.imageCache.set(path, img);
              this.imageCache.set('/' + path, img);
            }
          })
        );
      }
    }
    await Promise.all(promises);
  }

  private decodeImageBytes(bytes: Uint8Array, path = 'image.png'): Promise<NativeImage | null> {
    return new Promise((resolve) => {
      const lower = path.toLowerCase();
      const mime =
        lower.endsWith('.jpg') || lower.endsWith('.jpeg')
          ? 'image/jpeg'
          : lower.endsWith('.gif')
            ? 'image/gif'
            : 'image/png';
      const copy = new Uint8Array(bytes.length);
      copy.set(bytes);
      const blob = new Blob([copy], { type: mime });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.width || 16;
        c.height = img.height || 16;
        const g = c.getContext('2d');
        if (g) {
          g.imageSmoothingEnabled = false;
          g.drawImage(img, 0, 0);
        }
        URL.revokeObjectURL(url);
        if (g) {
          resolve({ canvas: c, ctx: g, width: c.width, height: c.height, mutable: false });
        } else {
          resolve(null);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  private drawBootScreen(): void {
    this.ctx.fillStyle = '#09090B';
    this.ctx.fillRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);
    this.ctx.fillStyle = '#E4E4E7';
    this.ctx.font = '600 13px "Plus Jakarta Sans", sans-serif';
    this.ctx.textAlign = 'center';
    this.ctx.fillText(this.jar.name, SCREEN_WIDTH / 2, 146);
    this.ctx.fillStyle = '#71717A';
    this.ctx.font = '11px "JetBrains Mono", monospace';
    this.ctx.fillText('Đang nạp MIDlet...', SCREEN_WIDTH / 2, 170);
    this.ctx.textAlign = 'left';
  }

  private activateCompatibilityFallback(reason: string): void {
    for (const t of this.threads) {
      t.stopped = true;
      if (t.timerId !== null) window.clearTimeout(t.timerId);
    }
    this.threads.clear();

    this.fallbackState = {
      active: true,
      reason,
      menuIndex: 0,
      view: 'menu',
    };

    this.onStatusChange({
      state: 'compatibility_fallback',
      activeScreenTitle: this.jar.name,
      warningDetail: reason,
    });
    this.renderFallbackScreen();
  }

  private handleFallbackKey(keyCode: number): void {
    if (!this.fallbackState) return;
    const action = this.getGameAction(keyCode);

    if (this.fallbackState.view === 'menu') {
      if (action === GameAction.UP) {
        this.fallbackState.menuIndex = (this.fallbackState.menuIndex + 2) % 3;
      } else if (action === GameAction.DOWN) {
        this.fallbackState.menuIndex = (this.fallbackState.menuIndex + 1) % 3;
      } else if (action === GameAction.FIRE || keyCode === MicroEmuKey.SOFT1) {
        if (this.fallbackState.menuIndex === 0) {
          void this.restart();
          return;
        } else if (this.fallbackState.menuIndex === 1) {
          this.fallbackState.view = 'info';
        } else {
          this.fallbackState.view = 'keys';
        }
      }
    } else if (keyCode === MicroEmuKey.SOFT2 || action === GameAction.FIRE || keyCode === MicroEmuKey.CLEAR) {
      this.fallbackState.view = 'menu';
    }
    this.renderFallbackScreen();
  }

  private renderFallbackScreen(): void {
    if (!this.fallbackState) return;
    const ctx = this.ctx;
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);

    // Header
    ctx.fillStyle = '#1F2937';
    ctx.fillRect(0, 0, SCREEN_WIDTH, 34);
    ctx.fillStyle = '#F9FAFB';
    ctx.font = '600 12px "Plus Jakarta Sans", sans-serif';
    ctx.fillText(this.jar.name.slice(0, 26), 10, 21);

    if (this.fallbackState.view === 'menu') {
      ctx.fillStyle = '#9CA3AF';
      ctx.font = '11px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('Chế độ kiểm tra MIDP 2.0', 10, 54);

      this.drawWrappedText(this.fallbackState.reason, 10, 74, 220, 14, '#FBBF24');

      const menuItems = ['Thử khởi động lại MIDlet', 'Thông tin gói .jar', 'Kiểm tra phím bấm'];
      const startY = 175;
      menuItems.forEach((label, idx) => {
        const y = startY + idx * 30;
        const selected = this.fallbackState?.menuIndex === idx;
        ctx.fillStyle = selected ? '#2563EB' : '#1F2937';
        ctx.fillRect(10, y, 220, 24);
        ctx.fillStyle = '#FFFFFF';
        ctx.font = selected ? '600 11px "Plus Jakarta Sans", sans-serif' : '11px "Plus Jakarta Sans", sans-serif';
        ctx.fillText((selected ? '> ' : '  ') + label, 16, y + 16);
      });

      this.drawSoftkeyBar('Chọn', '');
    } else if (this.fallbackState.view === 'info') {
      ctx.fillStyle = '#E5E7EB';
      ctx.font = '600 11px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('Chi tiết tệp JAR', 10, 56);
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.fillStyle = '#9CA3AF';
      ctx.fillText(`Tên: ${this.jar.name.slice(0, 24)}`, 10, 78);
      ctx.fillText(`Hãng: ${this.jar.vendor.slice(0, 22)}`, 10, 96);
      ctx.fillText(`Phiên bản: ${this.jar.version}`, 10, 114);
      ctx.fillText(`Lớp chính:`, 10, 132);
      ctx.fillStyle = '#60A5FA';
      ctx.fillText(this.jar.mainClass.slice(0, 30), 10, 148);
      ctx.fillStyle = '#9CA3AF';
      ctx.fillText(`Số lớp (.class): ${this.jar.classCount}`, 10, 170);
      ctx.fillText(`Tài nguyên: ${this.jar.entries.size}`, 10, 188);
      this.drawSoftkeyBar('', 'Quay lại');
    } else {
      ctx.fillStyle = '#E5E7EB';
      ctx.font = '600 11px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('Bàn phím hoạt động bình thường', 10, 56);
      ctx.fillStyle = '#9CA3AF';
      ctx.font = '11px "Plus Jakarta Sans", sans-serif';
      ctx.fillText('Nhấn các phím mũi tên hoặc phím số', 10, 80);
      ctx.fillText('trên màn hình để kiểm tra tín hiệu.', 10, 96);
      ctx.fillStyle = '#60A5FA';
      ctx.font = '12px "JetBrains Mono", monospace';
      ctx.fillText(`Bit phím: 0x${this.pressedKeyBits.toString(16).padStart(4, '0')}`, 10, 134);
      this.drawSoftkeyBar('', 'Quay lại');
    }
  }

  private drawWrappedText(
    text: string,
    x: number,
    y: number,
    maxWidth: number,
    lineHeight: number,
    color: string
  ): void {
    const ctx = this.ctx;
    ctx.fillStyle = color;
    ctx.font = '10px "JetBrains Mono", monospace';
    const words = text.split(/\s+/);
    let line = '';
    let currY = y;
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) {
        ctx.fillText(line, x, currY);
        line = word;
        currY += lineHeight;
        if (currY > 158) break;
      } else {
        line = test;
      }
    }
    if (line && currY <= 158) {
      ctx.fillText(line, x, currY);
    }
  }

  private drawSoftkeyBar(left: string, right: string): void {
    const ctx = this.ctx;
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, SCREEN_HEIGHT - 24, SCREEN_WIDTH, 24);
    ctx.strokeStyle = '#334155';
    ctx.beginPath();
    ctx.moveTo(0, SCREEN_HEIGHT - 24);
    ctx.lineTo(SCREEN_WIDTH, SCREEN_HEIGHT - 24);
    ctx.stroke();

    ctx.fillStyle = '#F8FAFC';
    ctx.font = '600 11px "Plus Jakarta Sans", sans-serif';
    if (left) {
      ctx.textAlign = 'left';
      ctx.fillText(left, 8, SCREEN_HEIGHT - 8);
    }
    if (right) {
      ctx.textAlign = 'right';
      ctx.fillText(right, SCREEN_WIDTH - 8, SCREEN_HEIGHT - 8);
    }
    ctx.textAlign = 'left';
  }

  private loadClass(internalName: string): ParsedClassFile | null {
    const normalized = this.normalizeClassName(internalName);
    const cached = this.classes.get(normalized);
    if (cached) return cached;

    const path = `${normalized}.class`;
    const bytes = this.jar.entries.get(path);
    if (!bytes) return null;

    const parsed = parseClassFile(bytes);
    this.classes.set(normalized, parsed);
    this.ensureClassInitialized(normalized, parsed);
    return parsed;
  }

  private normalizeClassName(name: string): string {
    const cleaned = name.replace(/\./g, '/');
    if (cleaned === 'com/nokia/mid/ui/FullCanvas') {
      return 'javax/microedition/lcdui/Canvas';
    }
    return cleaned;
  }

  private ensureClassInitialized(name: string, cls: ParsedClassFile): void {
    if (this.initializedClasses.has(name)) return;
    this.initializedClasses.add(name);

    const statics: Record<string, unknown> = {};
    for (const f of cls.fields) {
      if ((f.accessFlags & 0x0008) !== 0) {
        statics[f.name] = f.constantValue !== undefined ? f.constantValue : defaultFieldValue(f.descriptor);
      }
    }
    this.staticFields.set(name, statics);

    if (cls.superClass && this.jar.entries.has(`${cls.superClass}.class`)) {
      this.loadClass(cls.superClass);
    }

    const clinit = cls.methods.find((m) => m.name === '<clinit>' && m.descriptor === '()V');
    if (clinit && clinit.code) {
      this.runMethodSync(name, '<clinit>', '()V', []);
    }
  }

  private instantiateObject(className: string): JavaObject {
    const fields: Record<string, unknown> = {};
    let curr: string | null = className;
    while (curr) {
      const cls = this.loadClass(curr);
      if (!cls) break;
      for (const f of cls.fields) {
        if ((f.accessFlags & 0x0008) === 0 && !(f.name in fields)) {
          fields[f.name] = defaultFieldValue(f.descriptor);
        }
      }
      curr = cls.superClass || null;
    }

    if (this.isSubclassOf(className, 'javax/microedition/lcdui/Canvas')) {
      const disp: NativeDisplayable = {
        kind: 'canvas',
        obj: null as unknown as JavaObject,
        title: this.jar.name,
        commands: [],
        listener: null,
        items: [],
        selectedIndex: 0,
        bodyText: '',
      };
      const obj: JavaObject = { __class: className, __fields: fields, __native: disp };
      disp.obj = obj;
      return obj;
    }

    return { __class: className, __fields: fields };
  }

  private isSubclassOf(className: string, target: string): boolean {
    let curr: string | null = className;
    let guard = 0;
    while (curr && guard++ < 20) {
      if (curr === target) return true;
      if (curr === 'javax/microedition/lcdui/game/GameCanvas' && target === 'javax/microedition/lcdui/Canvas') {
        return true;
      }
      const cls: ParsedClassFile | null = this.classes.get(curr) || this.loadClass(curr);
      if (!cls) {
        if (curr === 'javax/microedition/lcdui/game/GameCanvas') return target === 'javax/microedition/lcdui/Canvas';
        return false;
      }
      curr = cls.superClass || null;
    }
    return false;
  }

  private resolveVirtualMethod(
    startClass: string,
    name: string,
    descriptor: string
  ): { cls: ParsedClassFile; code: NonNullable<ParsedClassFile['methods'][number]['code']> } | null {
    let curr: string | null = startClass;
    let guard = 0;
    while (curr && guard++ < 24) {
      const cls = this.loadClass(curr);
      if (!cls) break;
      const m = cls.methods.find((item) => item.name === name && item.descriptor === descriptor);
      if (m && m.code) {
        return { cls, code: m.code };
      }
      curr = cls.superClass || null;
    }
    return null;
  }

  private invokeCallback(className: string, name: string, descriptor: string, args: unknown[]): void {
    try {
      this.runMethodSync(className, name, descriptor, args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activateCompatibilityFallback(msg);
    }
  }

  private runMethodSync(className: string, name: string, descriptor: string, args: unknown[]): boolean {
    const resolved = this.resolveVirtualMethod(className, name, descriptor);
    if (!resolved) {
      return true;
    }

    const thread: VmThread = {
      id: this.nextThreadId++,
      frames: [
        {
          cls: resolved.cls,
          methodName: name,
          descriptor,
          code: resolved.code.code,
          locals: this.buildLocals(resolved.code.maxLocals, args),
          stack: [],
          pc: 0,
          exceptionTable: resolved.code.exceptionTable,
        },
      ],
      sleepUntil: 0,
      stopped: false,
      timerId: null,
    };

    const result = this.executeThreadSlice(thread, 150000);
    if (result === 'YIELD') {
      this.threads.add(thread);
      const delay = Math.max(0, thread.sleepUntil - performance.now());
      thread.timerId = window.setTimeout(() => this.continueThread(thread), delay);
    }
    return !this.fallbackState?.active;
  }

  private continueThread(thread: VmThread): void {
    if (this.destroyed || thread.stopped || this.fallbackState?.active) {
      this.threads.delete(thread);
      return;
    }

    try {
      const res = this.executeThreadSlice(thread, 40000);
      if (res === 'DONE') {
        this.threads.delete(thread);
      } else if (res === 'YIELD') {
        const delay = Math.max(0, thread.sleepUntil - performance.now());
        thread.timerId = window.setTimeout(() => this.continueThread(thread), delay);
      }
    } catch (err) {
      this.threads.delete(thread);
      const msg = err instanceof Error ? err.message : String(err);
      this.activateCompatibilityFallback(msg);
    }
  }

  private buildLocals(maxLocals: number, args: unknown[]): unknown[] {
    const locals = new Array(Math.max(maxLocals, args.length + 2)).fill(0);
    let idx = 0;
    for (const a of args) {
      locals[idx++] = a;
    }
    return locals;
  }

  private scheduleRepaint(): void {
    if (this.destroyed || this.fallbackState?.active || this.repaintScheduled) return;
    this.repaintScheduled = true;
    this.repaintTimerId = window.setTimeout(() => {
      this.repaintScheduled = false;
      this.renderCurrentDisplayable();
    }, 16);
  }

  private renderCurrentDisplayable(): void {
    if (this.destroyed || this.fallbackState?.active) return;
    const disp = this.currentDisplayable;
    if (!disp) return;

    if (disp.kind === 'canvas') {
      const gObj = this.createGraphicsObject(this.ctx, SCREEN_WIDTH, SCREEN_HEIGHT);
      this.invokeCallback(disp.obj.__class, 'paint', '(Ljavax/microedition/lcdui/Graphics;)V', [
        disp.obj,
        gObj,
      ]);
      if (disp.commands.length > 0) {
        const sorted = [...disp.commands].sort((a, b) => a.priority - b.priority);
        this.drawSoftkeyBar(sorted[0]?.label || '', sorted[1]?.label || '');
      }
    } else if (disp.kind === 'list') {
      const ctx = this.ctx;
      ctx.fillStyle = '#F8FAFC';
      ctx.fillRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(0, 0, SCREEN_WIDTH, 30);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '600 12px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(disp.title || this.jar.name, 10, 19);

      disp.items.forEach((item, idx) => {
        const y = 38 + idx * 28;
        const active = idx === disp.selectedIndex;
        if (active) {
          ctx.fillStyle = '#2563EB';
          ctx.fillRect(6, y, SCREEN_WIDTH - 12, 24);
        }
        ctx.fillStyle = active ? '#FFFFFF' : '#0F172A';
        ctx.font = '12px "Plus Jakarta Sans", sans-serif';
        ctx.fillText(item, 14, y + 16);
      });

      const sorted = [...disp.commands].sort((a, b) => a.priority - b.priority);
      this.drawSoftkeyBar(sorted[0]?.label || 'Chọn', sorted[1]?.label || '');
    } else if (disp.kind === 'form' || disp.kind === 'alert') {
      const ctx = this.ctx;
      ctx.fillStyle = '#F8FAFC';
      ctx.fillRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(0, 0, SCREEN_WIDTH, 30);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '600 12px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(disp.title || this.jar.name, 10, 19);

      let currY = 50;
      const lines = [disp.bodyText, ...disp.items].filter(Boolean);
      ctx.fillStyle = '#0F172A';
      ctx.font = '12px "Plus Jakarta Sans", sans-serif';
      for (const l of lines) {
        ctx.fillText(l.slice(0, 32), 10, currY);
        currY += 20;
      }

      const sorted = [...disp.commands].sort((a, b) => a.priority - b.priority);
      this.drawSoftkeyBar(sorted[0]?.label || 'OK', sorted[1]?.label || '');
    }
  }

  private createGraphicsObject(ctx: CanvasRenderingContext2D, w: number, h: number): JavaObject {
    const fontObj: JavaObject = {
      __class: 'javax/microedition/lcdui/Font',
      __fields: { face: 0, style: 0, size: 0 },
    };
    const state: NativeGraphicsState = {
      ctx,
      color: 0x000000,
      translateX: 0,
      translateY: 0,
      clipX: 0,
      clipY: 0,
      clipW: w,
      clipH: h,
      fontObj,
      strokeStyle: 0,
    };
    return {
      __class: 'javax/microedition/lcdui/Graphics',
      __fields: {},
      __native: state,
    };
  }

  private createCommandObject(label: string, commandType: number, priority: number): JavaObject {
    const obj: JavaObject = {
      __class: 'javax/microedition/lcdui/Command',
      __fields: { label, commandType, priority },
    };
    const nativeCmd: NativeCommand = {
      label,
      longLabel: label,
      commandType,
      priority,
      obj,
    };
    obj.__native = nativeCmd;
    return obj;
  }

  private executeThreadSlice(thread: VmThread, maxSteps: number): 'DONE' | 'YIELD' {
    let steps = 0;

    while (thread.frames.length > 0 && !thread.stopped && !this.destroyed) {
      if (steps++ >= maxSteps) {
        thread.sleepUntil = performance.now();
        return 'YIELD';
      }

      const frame = thread.frames[thread.frames.length - 1];
      const code = frame.code;
      const stack = frame.stack;
      const locals = frame.locals;
      const cp = frame.cls.constantPool;

      if (frame.pc >= code.length) {
        thread.frames.pop();
        continue;
      }

      const op = code[frame.pc++];

      const readI8 = () => {
        const v = code[frame.pc++];
        return v > 127 ? v - 256 : v;
      };
      const readU16 = () => {
        const v = (code[frame.pc] << 8) | code[frame.pc + 1];
        frame.pc += 2;
        return v;
      };
      const readI16 = () => {
        const v = readU16();
        return v > 32767 ? v - 65536 : v;
      };
      const readI32 = () => {
        const v =
          (code[frame.pc] << 24) |
          (code[frame.pc + 1] << 16) |
          (code[frame.pc + 2] << 8) |
          code[frame.pc + 3];
        frame.pc += 4;
        return v | 0;
      };

      switch (op) {
        case 0x00: // nop
          break;
        case 0x01: // aconst_null
          stack.push(null);
          break;
        case 0x02: // iconst_m1
          stack.push(-1);
          break;
        case 0x03:
        case 0x04:
        case 0x05:
        case 0x06:
        case 0x07:
        case 0x08: // iconst_0..5
          stack.push(op - 0x03);
          break;
        case 0x09: // lconst_0
          stack.push(0n);
          break;
        case 0x0a: // lconst_1
          stack.push(1n);
          break;
        case 0x0b: // fconst_0
        case 0x0c: // fconst_1
        case 0x0d: // fconst_2
          stack.push(op - 0x0b);
          break;
        case 0x0e: // dconst_0
        case 0x0f: // dconst_1
          stack.push(op - 0x0e);
          break;
        case 0x10: // bipush
          stack.push(readI8());
          break;
        case 0x11: // sipush
          stack.push(readI16());
          break;
        case 0x12: // ldc
          this.pushConstant(cp, code[frame.pc++], stack);
          break;
        case 0x13: // ldc_w
        case 0x14: // ldc2_w
          this.pushConstant(cp, readU16(), stack);
          break;
        case 0x15: // iload
        case 0x16: // lload
        case 0x17: // fload
        case 0x18: // dload
        case 0x19: // aload
          stack.push(locals[code[frame.pc++]]);
          break;
        case 0x1a:
        case 0x1b:
        case 0x1c:
        case 0x1d: // iload_0..3
          stack.push(locals[op - 0x1a]);
          break;
        case 0x1e:
        case 0x1f:
        case 0x20:
        case 0x21: // lload_0..3
          stack.push(locals[op - 0x1e]);
          break;
        case 0x22:
        case 0x23:
        case 0x24:
        case 0x25: // fload_0..3
          stack.push(locals[op - 0x22]);
          break;
        case 0x26:
        case 0x27:
        case 0x28:
        case 0x29: // dload_0..3
          stack.push(locals[op - 0x26]);
          break;
        case 0x2a:
        case 0x2b:
        case 0x2c:
        case 0x2d: // aload_0..3
          stack.push(locals[op - 0x2a]);
          break;
        case 0x2e: // iaload
        case 0x2f: // laload
        case 0x30: // faload
        case 0x31: // daload
        case 0x32: // aaload
        case 0x33: // baload
        case 0x34: // caload
        case 0x35: // saload
        {
          const index = Number(stack.pop());
          const arr = stack.pop() as Record<number, unknown>;
          stack.push(arr ? arr[index] : 0);
          break;
        }
        case 0x36: // istore
        case 0x37: // lstore
        case 0x38: // fstore
        case 0x39: // dstore
        case 0x3a: // astore
          locals[code[frame.pc++]] = stack.pop();
          break;
        case 0x3b:
        case 0x3c:
        case 0x3d:
        case 0x3e: // istore_0..3
          locals[op - 0x3b] = stack.pop();
          break;
        case 0x3f:
        case 0x40:
        case 0x41:
        case 0x42: // lstore_0..3
          locals[op - 0x3f] = stack.pop();
          break;
        case 0x43:
        case 0x44:
        case 0x45:
        case 0x46: // fstore_0..3
          locals[op - 0x43] = stack.pop();
          break;
        case 0x47:
        case 0x48:
        case 0x49:
        case 0x4a: // dstore_0..3
          locals[op - 0x47] = stack.pop();
          break;
        case 0x4b:
        case 0x4c:
        case 0x4d:
        case 0x4e: // astore_0..3
          locals[op - 0x4b] = stack.pop();
          break;
        case 0x4f: // iastore
        case 0x50: // lastore
        case 0x51: // fastore
        case 0x52: // dastore
        case 0x53: // aastore
        case 0x54: // bastore
        case 0x55: // castore
        case 0x56: // sastore
        {
          const val = stack.pop();
          const index = Number(stack.pop());
          const arr = stack.pop() as Record<number, unknown>;
          if (arr) arr[index] = val;
          break;
        }
        case 0x57: // pop
          stack.pop();
          break;
        case 0x58: // pop2
          stack.pop();
          if (stack.length > 0) stack.pop();
          break;
        case 0x59: // dup
          stack.push(stack[stack.length - 1]);
          break;
        case 0x5a: { // dup_x1
          const v1 = stack.pop();
          const v2 = stack.pop();
          stack.push(v1, v2, v1);
          break;
        }
        case 0x5c: { // dup2
          const v1 = stack[stack.length - 1];
          const v2 = stack[stack.length - 2];
          stack.push(v2, v1);
          break;
        }
        case 0x5f: { // swap
          const v1 = stack.pop();
          const v2 = stack.pop();
          stack.push(v1, v2);
          break;
        }
        case 0x60: { // iadd
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push((a + b) | 0);
          break;
        }
        case 0x61: { // ladd
          const b = BigInt(stack.pop() as bigint | number);
          const a = BigInt(stack.pop() as bigint | number);
          stack.push(a + b);
          break;
        }
        case 0x62: // fadd
        case 0x63: { // dadd
          const b = Number(stack.pop());
          const a = Number(stack.pop());
          stack.push(a + b);
          break;
        }
        case 0x64: { // isub
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push((a - b) | 0);
          break;
        }
        case 0x65: { // lsub
          const b = BigInt(stack.pop() as bigint | number);
          const a = BigInt(stack.pop() as bigint | number);
          stack.push(a - b);
          break;
        }
        case 0x66: // fsub
        case 0x67: { // dsub
          const b = Number(stack.pop());
          const a = Number(stack.pop());
          stack.push(a - b);
          break;
        }
        case 0x68: { // imul
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push(Math.imul(a, b));
          break;
        }
        case 0x69: { // lmul
          const b = BigInt(stack.pop() as bigint | number);
          const a = BigInt(stack.pop() as bigint | number);
          stack.push(a * b);
          break;
        }
        case 0x6a: // fmul
        case 0x6b: { // dmul
          const b = Number(stack.pop());
          const a = Number(stack.pop());
          stack.push(a * b);
          break;
        }
        case 0x6c: { // idiv
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push(b === 0 ? 0 : (a / b) | 0);
          break;
        }
        case 0x6d: { // ldiv
          const b = BigInt(stack.pop() as bigint | number);
          const a = BigInt(stack.pop() as bigint | number);
          stack.push(b === 0n ? 0n : a / b);
          break;
        }
        case 0x6e: // fdiv
        case 0x6f: { // ddiv
          const b = Number(stack.pop());
          const a = Number(stack.pop());
          stack.push(a / b);
          break;
        }
        case 0x70: { // irem
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push(b === 0 ? 0 : (a % b) | 0);
          break;
        }
        case 0x74: // ineg
          stack.push(-(Number(stack.pop()) | 0) | 0);
          break;
        case 0x76: // fneg
        case 0x77: // dneg
          stack.push(-Number(stack.pop()));
          break;
        case 0x78: { // ishl
          const s = Number(stack.pop()) & 0x1f;
          const v = Number(stack.pop()) | 0;
          stack.push((v << s) | 0);
          break;
        }
        case 0x7a: { // ishr
          const s = Number(stack.pop()) & 0x1f;
          const v = Number(stack.pop()) | 0;
          stack.push((v >> s) | 0);
          break;
        }
        case 0x7c: { // iushr
          const s = Number(stack.pop()) & 0x1f;
          const v = Number(stack.pop()) | 0;
          stack.push((v >>> s) | 0);
          break;
        }
        case 0x7e: { // iand
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push(a & b);
          break;
        }
        case 0x80: { // ior
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push(a | b);
          break;
        }
        case 0x82: { // ixor
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          stack.push(a ^ b);
          break;
        }
        case 0x84: { // iinc
          const idx = code[frame.pc++];
          const inc = readI8();
          locals[idx] = ((Number(locals[idx]) | 0) + inc) | 0;
          break;
        }
        case 0x85: // i2l
          stack.push(BigInt(Number(stack.pop()) | 0));
          break;
        case 0x86: // i2f
        case 0x87: // i2d
          stack.push(Number(stack.pop()));
          break;
        case 0x88: // l2i
          stack.push(Number(stack.pop()) | 0);
          break;
        case 0x8b: // f2i
        case 0x8e: // d2i
          stack.push(Math.trunc(Number(stack.pop())) | 0);
          break;
        case 0x91: // i2b
          stack.push(((Number(stack.pop()) << 24) >> 24) | 0);
          break;
        case 0x92: // i2c
          stack.push(Number(stack.pop()) & 0xffff);
          break;
        case 0x93: // i2s
          stack.push(((Number(stack.pop()) << 16) >> 16) | 0);
          break;
        case 0x94: { // lcmp
          const b = BigInt(stack.pop() as bigint | number);
          const a = BigInt(stack.pop() as bigint | number);
          stack.push(a > b ? 1 : a < b ? -1 : 0);
          break;
        }
        case 0x95:
        case 0x96:
        case 0x97:
        case 0x98: { // fcmp / dcmp
          const b = Number(stack.pop());
          const a = Number(stack.pop());
          stack.push(a > b ? 1 : a < b ? -1 : 0);
          break;
        }
        case 0x99:
        case 0x9a:
        case 0x9b:
        case 0x9c:
        case 0x9d:
        case 0x9e: { // ifeq..ifle
          const basePc = frame.pc - 1;
          const offset = readI16();
          const val = Number(stack.pop()) | 0;
          const cond =
            (op === 0x99 && val === 0) ||
            (op === 0x9a && val !== 0) ||
            (op === 0x9b && val < 0) ||
            (op === 0x9c && val >= 0) ||
            (op === 0x9d && val > 0) ||
            (op === 0x9e && val <= 0);
          if (cond) frame.pc = basePc + offset;
          break;
        }
        case 0x9f:
        case 0xa0:
        case 0xa1:
        case 0xa2:
        case 0xa3:
        case 0xa4: { // if_icmpeq..if_icmple
          const basePc = frame.pc - 1;
          const offset = readI16();
          const b = Number(stack.pop()) | 0;
          const a = Number(stack.pop()) | 0;
          const cond =
            (op === 0x9f && a === b) ||
            (op === 0xa0 && a !== b) ||
            (op === 0xa1 && a < b) ||
            (op === 0xa2 && a >= b) ||
            (op === 0xa3 && a > b) ||
            (op === 0xa4 && a <= b);
          if (cond) frame.pc = basePc + offset;
          break;
        }
        case 0xa5:
        case 0xa6: { // if_acmpeq / if_acmpne
          const basePc = frame.pc - 1;
          const offset = readI16();
          const b = stack.pop();
          const a = stack.pop();
          const cond = op === 0xa5 ? a === b : a !== b;
          if (cond) frame.pc = basePc + offset;
          break;
        }
        case 0xa7: { // goto
          const basePc = frame.pc - 1;
          const offset = readI16();
          frame.pc = basePc + offset;
          break;
        }
        case 0xaa: { // tableswitch
          const basePc = frame.pc - 1;
          while (frame.pc % 4 !== 0) frame.pc++;
          const def = readI32();
          const low = readI32();
          const high = readI32();
          const key = Number(stack.pop()) | 0;
          let target = def;
          for (let k = low; k <= high; k++) {
            const off = readI32();
            if (k === key) target = off;
          }
          frame.pc = basePc + target;
          break;
        }
        case 0xab: { // lookupswitch
          const basePc = frame.pc - 1;
          while (frame.pc % 4 !== 0) frame.pc++;
          const def = readI32();
          const npairs = readI32();
          const key = Number(stack.pop()) | 0;
          let target = def;
          for (let k = 0; k < npairs; k++) {
            const match = readI32();
            const off = readI32();
            if (match === key) target = off;
          }
          frame.pc = basePc + target;
          break;
        }
        case 0xac:
        case 0xad:
        case 0xae:
        case 0xaf:
        case 0xb0: { // ireturn..areturn
          const retVal = stack.pop();
          thread.frames.pop();
          if (thread.frames.length > 0) {
            thread.frames[thread.frames.length - 1].stack.push(retVal);
          }
          break;
        }
        case 0xb1: // return
          thread.frames.pop();
          break;
        case 0xb2: { // getstatic
          const ref = getMemberRef(cp, readU16());
          const clsName = this.normalizeClassName(ref.className);
          if (this.jar.entries.has(`${clsName}.class`)) {
            this.loadClass(clsName);
          }
          const val = this.getStaticField(clsName, ref.name);
          stack.push(val);
          break;
        }
        case 0xb3: { // putstatic
          const ref = getMemberRef(cp, readU16());
          const clsName = this.normalizeClassName(ref.className);
          const val = stack.pop();
          let map = this.staticFields.get(clsName);
          if (!map) {
            map = {};
            this.staticFields.set(clsName, map);
          }
          map[ref.name] = val;
          break;
        }
        case 0xb4: { // getfield
          const ref = getMemberRef(cp, readU16());
          const obj = stack.pop();
          if (isJavaObject(obj)) {
            stack.push(obj.__fields[ref.name] ?? defaultFieldValue(ref.descriptor));
          } else {
            stack.push(defaultFieldValue(ref.descriptor));
          }
          break;
        }
        case 0xb5: { // putfield
          const ref = getMemberRef(cp, readU16());
          const val = stack.pop();
          const obj = stack.pop();
          if (isJavaObject(obj)) {
            obj.__fields[ref.name] = val;
          }
          break;
        }
        case 0xb6: // invokevirtual
        case 0xb7: // invokespecial
        case 0xb8: // invokestatic
        case 0xb9: { // invokeinterface
          const ref = getMemberRef(cp, readU16());
          if (op === 0xb9) {
            frame.pc += 2; // count + 0
          }
          const isStatic = op === 0xb8;
          const parsed = parseDescriptorArgs(ref.descriptor);
          const args: unknown[] = new Array(parsed.args.length);
          for (let i = parsed.args.length - 1; i >= 0; i--) {
            args[i] = stack.pop();
          }
          const targetObj = isStatic ? null : stack.pop();
          const targetClass = isStatic
            ? this.normalizeClassName(ref.className)
            : isJavaObject(targetObj) && op !== 0xb7
              ? targetObj.__class
              : this.normalizeClassName(ref.className);

          const nativeResult = this.tryInvokeNative(
            targetClass,
            ref.className,
            ref.name,
            ref.descriptor,
            isStatic ? args : [targetObj, ...args],
            thread,
            stack,
            parsed.ret
          );

          if (nativeResult === 'YIELD') {
            return 'YIELD';
          }
          if (nativeResult === 'HANDLED') {
            break;
          }

          const resolved = this.resolveVirtualMethod(targetClass, ref.name, ref.descriptor);
          if (resolved) {
            const callArgs = isStatic ? args : [targetObj, ...args];
            thread.frames.push({
              cls: resolved.cls,
              methodName: ref.name,
              descriptor: ref.descriptor,
              code: resolved.code.code,
              locals: this.buildLocals(resolved.code.maxLocals, callArgs),
              stack: [],
              pc: 0,
              exceptionTable: resolved.code.exceptionTable,
            });
          } else {
            // Fallback for unimplemented J2ME APIs
            const reqClass = this.normalizeClassName(ref.className);
            if (!reqClass.startsWith('java/') && !reqClass.startsWith('javax/microedition/')) {
              throw new Error(`Thiếu phương thức ${reqClass}.${ref.name}${ref.descriptor}`);
            }
            if (reqClass.startsWith('javax/microedition/m3g')) {
              throw new Error(`Chưa hỗ trợ API đồ họa 3D (${reqClass}.${ref.name})`);
            }
            if (parsed.ret !== 'V') {
              stack.push(defaultFieldValue(parsed.ret));
            }
          }
          break;
        }
        case 0xbb: { // new
          const clsName = this.normalizeClassName(getClassName(cp, readU16()));
          if (this.jar.entries.has(`${clsName}.class`)) {
            stack.push(this.instantiateObject(clsName));
          } else {
            stack.push(this.instantiateBuiltinObject(clsName));
          }
          break;
        }
        case 0xbc: { // newarray
          const atype = code[frame.pc++];
          const count = Math.max(0, Number(stack.pop()) | 0);
          if (atype === 8) stack.push(new Int8Array(count));
          else if (atype === 10) stack.push(new Int32Array(count));
          else stack.push(new Array(count).fill(0));
          break;
        }
        case 0xbd: { // anewarray
          readU16();
          const count = Math.max(0, Number(stack.pop()) | 0);
          stack.push(new Array(count).fill(null));
          break;
        }
        case 0xbe: { // arraylength
          const arr = stack.pop() as { length?: number } | null;
          stack.push(arr?.length ?? 0);
          break;
        }
        case 0xc0: { // checkcast
          readU16();
          break;
        }
        case 0xc1: { // instanceof
          const targetName = this.normalizeClassName(getClassName(cp, readU16()));
          const obj = stack.pop();
          stack.push(isJavaObject(obj) && this.isSubclassOf(obj.__class, targetName) ? 1 : 0);
          break;
        }
        case 0xc2: // monitorenter
        case 0xc3: // monitorexit
          stack.pop();
          break;
        case 0xc5: { // multianewarray
          readU16();
          const dims = code[frame.pc++];
          const counts: number[] = [];
          for (let d = 0; d < dims; d++) counts.unshift(Number(stack.pop()) | 0);
          const buildMulti = (depth: number): unknown[] => {
            const len = Math.max(0, counts[depth] || 0);
            if (depth === counts.length - 1) return new Array(len).fill(0);
            return Array.from({ length: len }, () => buildMulti(depth + 1));
          };
          stack.push(buildMulti(0));
          break;
        }
        case 0xc6: // ifnull
        case 0xc7: { // ifnonnull
          const basePc = frame.pc - 1;
          const offset = readI16();
          const obj = stack.pop();
          const cond = op === 0xc6 ? obj === null || obj === undefined : obj !== null && obj !== undefined;
          if (cond) frame.pc = basePc + offset;
          break;
        }
        case 0xc8: { // goto_w
          const basePc = frame.pc - 1;
          const offset = readI32();
          frame.pc = basePc + offset;
          break;
        }
        default:
          throw new Error(`Opcode JVM chưa được hỗ trợ: 0x${op.toString(16)}`);
      }
    }

    return 'DONE';
  }

  private pushConstant(cp: ParsedClassFile['constantPool'], idx: number, stack: unknown[]): void {
    const entry = cp[idx];
    if (!entry) {
      stack.push(null);
      return;
    }
    if (entry.tag === 3 || entry.tag === 4 || entry.tag === 5 || entry.tag === 6) {
      stack.push(entry.value);
    } else if (entry.tag === 8) {
      stack.push(getUtf8(cp, entry.stringIndex));
    } else if (entry.tag === 7) {
      stack.push({ __class: 'java/lang/Class', __fields: { name: getUtf8(cp, entry.nameIndex) } });
    } else {
      stack.push(null);
    }
  }

  private getStaticField(clsName: string, fieldName: string): unknown {
    if (clsName === 'javax/microedition/lcdui/Canvas' || clsName === 'com/nokia/mid/ui/FullCanvas') {
      const map: Record<string, number> = {
        UP: GameAction.UP,
        DOWN: GameAction.DOWN,
        LEFT: GameAction.LEFT,
        RIGHT: GameAction.RIGHT,
        FIRE: GameAction.FIRE,
        GAME_A: GameAction.GAME_A,
        GAME_B: GameAction.GAME_B,
        GAME_C: GameAction.GAME_C,
        GAME_D: GameAction.GAME_D,
        KEY_NUM0: 48,
        KEY_NUM1: 49,
        KEY_NUM2: 50,
        KEY_NUM3: 51,
        KEY_NUM4: 52,
        KEY_NUM5: 53,
        KEY_NUM6: 54,
        KEY_NUM7: 55,
        KEY_NUM8: 56,
        KEY_NUM9: 57,
        KEY_STAR: 42,
        KEY_POUND: 35,
      };
      if (fieldName in map) return map[fieldName];
    }
    if (clsName === 'javax/microedition/lcdui/Graphics') {
      const gMap: Record<string, number> = {
        HCENTER: 1,
        VCENTER: 2,
        LEFT: 4,
        RIGHT: 8,
        TOP: 16,
        BOTTOM: 32,
        BASELINE: 64,
        SOLID: 0,
        DOTTED: 1,
      };
      if (fieldName in gMap) return gMap[fieldName];
    }
    return this.staticFields.get(clsName)?.[fieldName] ?? 0;
  }

  private instantiateBuiltinObject(clsName: string): JavaObject {
    if (clsName === 'java/util/Random') {
      return { __class: clsName, __fields: {}, __native: Math.random };
    }
    if (clsName === 'java/util/Vector') {
      return { __class: clsName, __fields: {}, __native: [] as unknown[] };
    }
    if (clsName === 'java/util/Hashtable') {
      return { __class: clsName, __fields: {}, __native: new Map<unknown, unknown>() };
    }
    if (clsName === 'java/lang/StringBuffer' || clsName === 'java/lang/StringBuilder') {
      return { __class: clsName, __fields: {}, __native: '' };
    }
    if (clsName === 'javax/microedition/lcdui/Command') {
      return this.createCommandObject('OK', 1, 1);
    }
    if (clsName === 'javax/microedition/lcdui/List') {
      const disp: NativeDisplayable = {
        kind: 'list',
        obj: null as unknown as JavaObject,
        title: this.jar.name,
        commands: [],
        listener: null,
        items: [],
        selectedIndex: 0,
        bodyText: '',
      };
      const obj: JavaObject = { __class: clsName, __fields: {}, __native: disp };
      disp.obj = obj;
      return obj;
    }
    if (clsName === 'javax/microedition/lcdui/Form' || clsName === 'javax/microedition/lcdui/Alert') {
      const disp: NativeDisplayable = {
        kind: clsName.endsWith('Alert') ? 'alert' : 'form',
        obj: null as unknown as JavaObject,
        title: this.jar.name,
        commands: [],
        listener: null,
        items: [],
        selectedIndex: 0,
        bodyText: '',
      };
      const obj: JavaObject = { __class: clsName, __fields: {}, __native: disp };
      disp.obj = obj;
      return obj;
    }
    return { __class: clsName, __fields: {} };
  }

  private tryInvokeNative(
    runtimeClass: string,
    declaredClass: string,
    methodName: string,
    descriptor: string,
    args: unknown[],
    thread: VmThread,
    stack: unknown[],
    retType: string
  ): 'HANDLED' | 'YIELD' | 'NONE' {
    const pushRet = (val: unknown) => {
      if (retType !== 'V') stack.push(val);
    };

    // 1. java.lang.Object
    if (declaredClass === 'java/lang/Object' && methodName === '<init>') {
      return 'HANDLED';
    }

    // 2. java.lang.System
    if (declaredClass === 'java/lang/System') {
      if (methodName === 'currentTimeMillis') {
        pushRet(BigInt(Date.now()));
        return 'HANDLED';
      }
      if (methodName === 'arraycopy') {
        const src = args[0] as unknown[];
        const srcPos = Number(args[1]);
        const dst = args[2] as unknown[];
        const dstPos = Number(args[3]);
        const len = Number(args[4]);
        if (src && dst) {
          for (let i = 0; i < len; i++) {
            dst[dstPos + i] = src[srcPos + i];
          }
        }
        return 'HANDLED';
      }
      if (methodName === 'gc') {
        return 'HANDLED';
      }
    }

    // 3. java.lang.Math
    if (declaredClass === 'java/lang/Math') {
      if (methodName === 'abs') {
        pushRet(Math.abs(Number(args[0])));
        return 'HANDLED';
      }
      if (methodName === 'min') {
        pushRet(Math.min(Number(args[0]), Number(args[1])));
        return 'HANDLED';
      }
      if (methodName === 'max') {
        pushRet(Math.max(Number(args[0]), Number(args[1])));
        return 'HANDLED';
      }
      if (methodName === 'sin') {
        pushRet(Math.sin(Number(args[0])));
        return 'HANDLED';
      }
      if (methodName === 'cos') {
        pushRet(Math.cos(Number(args[0])));
        return 'HANDLED';
      }
      if (methodName === 'sqrt') {
        pushRet(Math.sqrt(Number(args[0])));
        return 'HANDLED';
      }
    }

    // 4. java.lang.Thread
    if (declaredClass === 'java/lang/Thread') {
      if (methodName === '<init>') {
        const self = args[0] as JavaObject;
        self.__fields.target = args[1] ?? self;
        return 'HANDLED';
      }
      if (methodName === 'sleep') {
        const ms = Number(args[0]);
        thread.sleepUntil = performance.now() + Math.max(1, ms);
        return 'YIELD';
      }
      if (methodName === 'start') {
        const self = args[0] as JavaObject;
        const target = (self.__fields.target as JavaObject) || self;
        const newThread: VmThread = {
          id: this.nextThreadId++,
          frames: [],
          sleepUntil: 0,
          stopped: false,
          timerId: null,
        };
        const resolved = this.resolveVirtualMethod(target.__class, 'run', '()V');
        if (resolved) {
          newThread.frames.push({
            cls: resolved.cls,
            methodName: 'run',
            descriptor: '()V',
            code: resolved.code.code,
            locals: this.buildLocals(resolved.code.maxLocals, [target]),
            stack: [],
            pc: 0,
            exceptionTable: resolved.code.exceptionTable,
          });
          this.threads.add(newThread);
          newThread.timerId = window.setTimeout(() => this.continueThread(newThread), 0);
        }
        return 'HANDLED';
      }
      if (methodName === 'yield') {
        thread.sleepUntil = performance.now();
        return 'YIELD';
      }
    }

    // 5. java.lang.String / StringBuffer / StringBuilder
    if (declaredClass === 'java/lang/String') {
      if (methodName === 'valueOf') {
        pushRet(String(args[0] ?? 'null'));
        return 'HANDLED';
      }
      const selfStr = typeof args[0] === 'string' ? args[0] : String(args[0] ?? '');
      if (methodName === 'length') {
        pushRet(selfStr.length);
        return 'HANDLED';
      }
      if (methodName === 'charAt') {
        pushRet(selfStr.charCodeAt(Number(args[1])));
        return 'HANDLED';
      }
      if (methodName === 'equals') {
        pushRet(selfStr === args[1] ? 1 : 0);
        return 'HANDLED';
      }
      if (methodName === 'substring') {
        const start = Number(args[1]);
        const end = args.length > 2 ? Number(args[2]) : undefined;
        pushRet(selfStr.substring(start, end));
        return 'HANDLED';
      }
      if (methodName === 'indexOf') {
        const needle = typeof args[1] === 'number' ? String.fromCharCode(args[1]) : String(args[1]);
        pushRet(selfStr.indexOf(needle, args[2] !== undefined ? Number(args[2]) : 0));
        return 'HANDLED';
      }
    }

    if (declaredClass === 'java/lang/StringBuffer' || declaredClass === 'java/lang/StringBuilder') {
      const self = args[0] as JavaObject;
      if (methodName === '<init>') {
        self.__native = typeof args[1] === 'string' ? args[1] : '';
        return 'HANDLED';
      }
      if (methodName === 'append') {
        self.__native = `${self.__native ?? ''}${args[1] ?? 'null'}`;
        pushRet(self);
        return 'HANDLED';
      }
      if (methodName === 'toString') {
        pushRet(String(self.__native ?? ''));
        return 'HANDLED';
      }
    }

    // 6. java.util.Random / Vector / Hashtable
    if (declaredClass === 'java/util/Random') {
      if (methodName === '<init>') return 'HANDLED';
      if (methodName === 'nextInt') {
        if (descriptor === '(I)I') {
          const bound = Math.max(1, Number(args[1]) | 0);
          pushRet(Math.floor(Math.random() * bound));
        } else {
          pushRet((Math.random() * 0x7fffffff) | 0);
        }
        return 'HANDLED';
      }
    }

    if (declaredClass === 'java/util/Vector') {
      const self = args[0] as JavaObject;
      const arr = (self.__native as unknown[]) || (self.__native = []);
      if (methodName === '<init>') return 'HANDLED';
      if (methodName === 'addElement') {
        arr.push(args[1]);
        return 'HANDLED';
      }
      if (methodName === 'elementAt') {
        pushRet(arr[Number(args[1])] ?? null);
        return 'HANDLED';
      }
      if (methodName === 'size') {
        pushRet(arr.length);
        return 'HANDLED';
      }
      if (methodName === 'removeAllElements') {
        arr.length = 0;
        return 'HANDLED';
      }
      if (methodName === 'removeElementAt') {
        arr.splice(Number(args[1]), 1);
        return 'HANDLED';
      }
    }

    // 7. javax.microedition.midlet.MIDlet
    if (declaredClass === 'javax/microedition/midlet/MIDlet' || (methodName === '<init>' && runtimeClass === this.midletObj?.__class)) {
      if (methodName === '<init>' && runtimeClass === declaredClass) return 'HANDLED';
      if (methodName === 'notifyDestroyed') {
        this.destroy();
        return 'HANDLED';
      }
      if (methodName === 'getAppProperty') {
        const key = String(args[1] ?? '');
        pushRet(this.jar.manifest[key] ?? null);
        return 'HANDLED';
      }
    }

    // 8. javax.microedition.lcdui.Display
    if (declaredClass === 'javax/microedition/lcdui/Display') {
      if (methodName === 'getDisplay') {
        if (!this.displayObj) {
          this.displayObj = { __class: 'javax/microedition/lcdui/Display', __fields: {} };
        }
        pushRet(this.displayObj);
        return 'HANDLED';
      }
      if (methodName === 'setCurrent') {
        const dispObj = args[1] as JavaObject | null;
        if (dispObj && dispObj.__native) {
          this.currentDisplayable = dispObj.__native as NativeDisplayable;
          this.onStatusChange({
            state: 'running',
            activeScreenTitle: this.currentDisplayable.title || this.jar.name,
          });
          this.scheduleRepaint();
        }
        return 'HANDLED';
      }
      if (methodName === 'getCurrent') {
        pushRet(this.currentDisplayable?.obj ?? null);
        return 'HANDLED';
      }
    }

    // 9. Canvas / GameCanvas / Displayable
    if (
      declaredClass === 'javax/microedition/lcdui/Canvas' ||
      declaredClass === 'javax/microedition/lcdui/game/GameCanvas' ||
      declaredClass === 'javax/microedition/lcdui/Displayable' ||
      declaredClass === 'com/nokia/mid/ui/FullCanvas' ||
      declaredClass === 'javax/microedition/lcdui/List' ||
      declaredClass === 'javax/microedition/lcdui/Form' ||
      declaredClass === 'javax/microedition/lcdui/Alert'
    ) {
      const self = args[0] as JavaObject;
      if (methodName === '<init>') return 'HANDLED';
      if (methodName === 'getWidth') {
        pushRet(SCREEN_WIDTH);
        return 'HANDLED';
      }
      if (methodName === 'getHeight') {
        pushRet(SCREEN_HEIGHT);
        return 'HANDLED';
      }
      if (methodName === 'repaint' || methodName === 'serviceRepaints' || methodName === 'flushGraphics') {
        this.scheduleRepaint();
        return 'HANDLED';
      }
      if (methodName === 'getGameAction') {
        pushRet(this.getGameAction(Number(args[1])));
        return 'HANDLED';
      }
      if (methodName === 'getKeyStates') {
        pushRet(this.pressedKeyBits);
        return 'HANDLED';
      }
      if (methodName === 'setFullScreenMode') {
        return 'HANDLED';
      }
      if (methodName === 'setTitle' && self?.__native) {
        (self.__native as NativeDisplayable).title = String(args[1] ?? '');
        return 'HANDLED';
      }
      if (methodName === 'addCommand' && self?.__native) {
        const cmdObj = args[1] as JavaObject;
        const disp = self.__native as NativeDisplayable;
        if (cmdObj?.__native) {
          disp.commands.push(cmdObj.__native as NativeCommand);
        }
        return 'HANDLED';
      }
      if (methodName === 'setCommandListener' && self?.__native) {
        (self.__native as NativeDisplayable).listener = (args[1] as JavaObject) ?? null;
        return 'HANDLED';
      }
      if (methodName === 'append' && self?.__native) {
        const disp = self.__native as NativeDisplayable;
        disp.items.push(String(args[1] ?? ''));
        pushRet(disp.items.length - 1);
        return 'HANDLED';
      }
      if (methodName === 'getSelectedIndex' && self?.__native) {
        pushRet((self.__native as NativeDisplayable).selectedIndex);
        return 'HANDLED';
      }
    }

    // 10. Command
    if (declaredClass === 'javax/microedition/lcdui/Command' && methodName === '<init>') {
      const self = args[0] as JavaObject;
      const label = String(args[1] ?? 'OK');
      const commandType = Number(args[2] ?? 1);
      const priority = Number(args[3] ?? 1);
      const cmd: NativeCommand = { label, longLabel: label, commandType, priority, obj: self };
      self.__native = cmd;
      return 'HANDLED';
    }

    // 11. Graphics
    if (declaredClass === 'javax/microedition/lcdui/Graphics') {
      const self = args[0] as JavaObject;
      const g = self.__native as NativeGraphicsState | undefined;
      if (!g) {
        pushRet(0);
        return 'HANDLED';
      }
      const ctx = g.ctx;
      const toCssColor = (rgb: number) =>
        `rgb(${(rgb >> 16) & 0xff}, ${(rgb >> 8) & 0xff}, ${rgb & 0xff})`;

      if (methodName === 'setColor') {
        if (descriptor === '(III)V') {
          g.color = ((Number(args[1]) & 0xff) << 16) | ((Number(args[2]) & 0xff) << 8) | (Number(args[3]) & 0xff);
        } else {
          g.color = Number(args[1]) & 0xffffff;
        }
        const css = toCssColor(g.color);
        ctx.fillStyle = css;
        ctx.strokeStyle = css;
        return 'HANDLED';
      }
      if (methodName === 'getColor') {
        pushRet(g.color);
        return 'HANDLED';
      }
      if (methodName === 'fillRect') {
        ctx.fillStyle = toCssColor(g.color);
        ctx.fillRect(
          g.translateX + Number(args[1]),
          g.translateY + Number(args[2]),
          Number(args[3]),
          Number(args[4])
        );
        return 'HANDLED';
      }
      if (methodName === 'drawRect') {
        ctx.strokeStyle = toCssColor(g.color);
        ctx.strokeRect(
          g.translateX + Number(args[1]) + 0.5,
          g.translateY + Number(args[2]) + 0.5,
          Number(args[3]),
          Number(args[4])
        );
        return 'HANDLED';
      }
      if (methodName === 'fillRoundRect' || methodName === 'drawRoundRect') {
        const x = g.translateX + Number(args[1]);
        const y = g.translateY + Number(args[2]);
        const w = Number(args[3]);
        const h = Number(args[4]);
        const r = Math.min(Number(args[5]) / 2, w / 2, h / 2);
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, Math.max(0, r));
        if (methodName === 'fillRoundRect') {
          ctx.fillStyle = toCssColor(g.color);
          ctx.fill();
        } else {
          ctx.strokeStyle = toCssColor(g.color);
          ctx.stroke();
        }
        return 'HANDLED';
      }
      if (methodName === 'drawLine') {
        ctx.strokeStyle = toCssColor(g.color);
        ctx.beginPath();
        ctx.moveTo(g.translateX + Number(args[1]) + 0.5, g.translateY + Number(args[2]) + 0.5);
        ctx.lineTo(g.translateX + Number(args[3]) + 0.5, g.translateY + Number(args[4]) + 0.5);
        ctx.stroke();
        return 'HANDLED';
      }
      if (methodName === 'fillArc' || methodName === 'drawArc') {
        const x = g.translateX + Number(args[1]);
        const y = g.translateY + Number(args[2]);
        const w = Number(args[3]);
        const h = Number(args[4]);
        const startDeg = Number(args[5]);
        const arcDeg = Number(args[6]);
        ctx.beginPath();
        if (methodName === 'fillArc') {
          ctx.moveTo(x + w / 2, y + h / 2);
        }
        ctx.ellipse(
          x + w / 2,
          y + h / 2,
          Math.max(0.5, w / 2),
          Math.max(0.5, h / 2),
          0,
          (-startDeg * Math.PI) / 180,
          (-(startDeg + arcDeg) * Math.PI) / 180,
          arcDeg >= 0
        );
        if (methodName === 'fillArc') {
          ctx.closePath();
          ctx.fillStyle = toCssColor(g.color);
          ctx.fill();
        } else {
          ctx.strokeStyle = toCssColor(g.color);
          ctx.stroke();
        }
        return 'HANDLED';
      }
      if (methodName === 'fillTriangle') {
        ctx.fillStyle = toCssColor(g.color);
        ctx.beginPath();
        ctx.moveTo(g.translateX + Number(args[1]), g.translateY + Number(args[2]));
        ctx.lineTo(g.translateX + Number(args[3]), g.translateY + Number(args[4]));
        ctx.lineTo(g.translateX + Number(args[5]), g.translateY + Number(args[6]));
        ctx.closePath();
        ctx.fill();
        return 'HANDLED';
      }
      if (methodName === 'setFont') {
        if (isJavaObject(args[1])) {
          g.fontObj = args[1];
        }
        return 'HANDLED';
      }
      if (methodName === 'getFont') {
        pushRet(g.fontObj);
        return 'HANDLED';
      }
      if (methodName === 'drawString') {
        const str = String(args[1] ?? '');
        const x = g.translateX + Number(args[2]);
        const y = g.translateY + Number(args[3]);
        const anchor = Number(args[4]);
        this.applyFont(ctx, g.fontObj);
        ctx.fillStyle = toCssColor(g.color);

        if ((anchor & 1) !== 0) ctx.textAlign = 'center';
        else if ((anchor & 8) !== 0) ctx.textAlign = 'right';
        else ctx.textAlign = 'left';

        if ((anchor & 32) !== 0) ctx.textBaseline = 'bottom';
        else if ((anchor & 2) !== 0) ctx.textBaseline = 'middle';
        else ctx.textBaseline = 'top';

        ctx.fillText(str, x, y);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        return 'HANDLED';
      }
      if (methodName === 'drawImage') {
        const imgObj = args[1] as JavaObject | null;
        const nativeImg = imgObj?.__native as NativeImage | undefined;
        if (nativeImg) {
          let x = g.translateX + Number(args[2]);
          let y = g.translateY + Number(args[3]);
          const anchor = Number(args[4]);
          if ((anchor & 1) !== 0) x -= Math.floor(nativeImg.width / 2);
          else if ((anchor & 8) !== 0) x -= nativeImg.width;
          if ((anchor & 2) !== 0) y -= Math.floor(nativeImg.height / 2);
          else if ((anchor & 32) !== 0) y -= nativeImg.height;
          ctx.drawImage(nativeImg.canvas, x, y);
        }
        return 'HANDLED';
      }
      if (methodName === 'translate') {
        g.translateX += Number(args[1]);
        g.translateY += Number(args[2]);
        return 'HANDLED';
      }
      if (methodName === 'setClip') {
        g.clipX = Number(args[1]);
        g.clipY = Number(args[2]);
        g.clipW = Number(args[3]);
        g.clipH = Number(args[4]);
        return 'HANDLED';
      }
      if (methodName === 'getClipX') {
        pushRet(g.clipX);
        return 'HANDLED';
      }
      if (methodName === 'getClipY') {
        pushRet(g.clipY);
        return 'HANDLED';
      }
      if (methodName === 'getClipWidth') {
        pushRet(g.clipW);
        return 'HANDLED';
      }
      if (methodName === 'getClipHeight') {
        pushRet(g.clipH);
        return 'HANDLED';
      }
    }

    // 12. Font
    if (declaredClass === 'javax/microedition/lcdui/Font') {
      if (methodName === 'getFont' || methodName === 'getDefaultFont') {
        pushRet({
          __class: 'javax/microedition/lcdui/Font',
          __fields: { face: Number(args[0] ?? 0), style: Number(args[1] ?? 0), size: Number(args[2] ?? 0) },
        });
        return 'HANDLED';
      }
      if (methodName === 'getHeight') {
        const size = Number((args[0] as JavaObject)?.__fields?.size ?? 0);
        pushRet(size === 16 ? 18 : size === 8 ? 12 : 14);
        return 'HANDLED';
      }
      if (methodName === 'stringWidth') {
        this.applyFont(this.ctx, args[0] as JavaObject);
        pushRet(Math.ceil(this.ctx.measureText(String(args[1] ?? '')).width));
        return 'HANDLED';
      }
    }

    // 13. Image
    if (declaredClass === 'javax/microedition/lcdui/Image') {
      if (methodName === 'createImage') {
        if (descriptor === '(Ljava/lang/String;)Ljavax/microedition/lcdui/Image;') {
          const path = String(args[0] ?? '');
          const cached = this.imageCache.get(path) || this.imageCache.get(path.replace(/^\/+/, ''));
          pushRet({ __class: 'javax/microedition/lcdui/Image', __fields: {}, __native: cached ?? null });
          return 'HANDLED';
        }
        if (descriptor === '(II)Ljavax/microedition/lcdui/Image;') {
          const w = Math.max(1, Number(args[0]));
          const h = Math.max(1, Number(args[1]));
          const c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          const g = c.getContext('2d')!;
          const nativeImg: NativeImage = { canvas: c, ctx: g, width: w, height: h, mutable: true };
          pushRet({ __class: 'javax/microedition/lcdui/Image', __fields: {}, __native: nativeImg });
          return 'HANDLED';
        }
      }
      const selfImg = (args[0] as JavaObject)?.__native as NativeImage | undefined;
      if (methodName === 'getWidth') {
        pushRet(selfImg?.width ?? 16);
        return 'HANDLED';
      }
      if (methodName === 'getHeight') {
        pushRet(selfImg?.height ?? 16);
        return 'HANDLED';
      }
      if (methodName === 'getGraphics' && selfImg) {
        pushRet(this.createGraphicsObject(selfImg.ctx, selfImg.width, selfImg.height));
        return 'HANDLED';
      }
    }

    // 14. RecordStore (RMS persistence in localStorage)
    if (declaredClass === 'javax/microedition/rms/RecordStore') {
      if (methodName === 'openRecordStore') {
        const storeName = String(args[0] ?? 'default');
        pushRet({
          __class: 'javax/microedition/rms/RecordStore',
          __fields: { storeName },
        });
        return 'HANDLED';
      }
      const self = args[0] as JavaObject;
      const key = `microemu_rms_${this.gameId}_${self?.__fields?.storeName ?? 'default'}`;
      if (methodName === 'getNumRecords') {
        const raw = localStorage.getItem(key);
        const list: number[][] = raw ? JSON.parse(raw) : [];
        pushRet(list.length);
        return 'HANDLED';
      }
      if (methodName === 'getRecord') {
        const recordId = Number(args[1]) - 1;
        const raw = localStorage.getItem(key);
        const list: number[][] = raw ? JSON.parse(raw) : [];
        const data = list[recordId] || [];
        pushRet(new Int8Array(data));
        return 'HANDLED';
      }
      if (methodName === 'addRecord') {
        const bytes = args[1] as Int8Array;
        const offset = Number(args[2]);
        const len = Number(args[3]);
        const raw = localStorage.getItem(key);
        const list: number[][] = raw ? JSON.parse(raw) : [];
        list.push(Array.from(bytes.subarray(offset, offset + len)));
        localStorage.setItem(key, JSON.stringify(list));
        pushRet(list.length);
        return 'HANDLED';
      }
      if (methodName === 'setRecord') {
        const recordId = Number(args[1]) - 1;
        const bytes = args[2] as Int8Array;
        const offset = Number(args[3]);
        const len = Number(args[4]);
        const raw = localStorage.getItem(key);
        const list: number[][] = raw ? JSON.parse(raw) : [];
        list[recordId] = Array.from(bytes.subarray(offset, offset + len));
        localStorage.setItem(key, JSON.stringify(list));
        return 'HANDLED';
      }
      if (methodName === 'closeRecordStore') {
        return 'HANDLED';
      }
    }

    // 15. Audio Tone (javax.microedition.media.Manager.playTone)
    if (declaredClass === 'javax/microedition/media/Manager' && methodName === 'playTone') {
      const note = Number(args[0] ?? 69);
      const duration = Number(args[1] ?? 80);
      this.playMidiTone(note, duration);
      return 'HANDLED';
    }

    return 'NONE';
  }

  private applyFont(ctx: CanvasRenderingContext2D, fontObj: JavaObject | undefined): void {
    const sizeCode = Number(fontObj?.__fields?.size ?? 0);
    const styleCode = Number(fontObj?.__fields?.style ?? 0);
    const px = sizeCode === 16 ? 15 : sizeCode === 8 ? 10 : 12;
    const bold = (styleCode & 1) !== 0 ? '700 ' : '500 ';
    ctx.font = `${bold}${px}px "Plus Jakarta Sans", sans-serif`;
  }

  private playMidiTone(note: number, durationMs: number): void {
    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext();
      }
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume();
      }
      const freq = 440 * Math.pow(2, (note - 69) / 12);
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = 'square';
      osc.frequency.value = freq;
      gain.gain.value = 0.04;
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      const now = this.audioCtx.currentTime;
      osc.start(now);
      osc.stop(now + Math.min(0.4, Math.max(0.03, durationMs / 1000)));
    } catch {
      // Ignore audio restrictions
    }
  }
}

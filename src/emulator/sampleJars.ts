import { zipSync } from 'fflate';

/**
 * Tiny JVM .class binary assembler for generating genuine J2ME MIDlet .jar archives.
 */
class ByteBuf {
  private data: number[] = [];

  u1(v: number): void {
    this.data.push(v & 0xff);
  }

  i1(v: number): void {
    this.data.push(v & 0xff);
  }

  u2(v: number): void {
    this.data.push((v >> 8) & 0xff, v & 0xff);
  }

  i2(v: number): void {
    this.data.push((v >> 8) & 0xff, v & 0xff);
  }

  u4(v: number): void {
    this.data.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }

  i4(v: number): void {
    this.u4(v);
  }

  bytes(arr: Uint8Array | number[]): void {
    for (let i = 0; i < arr.length; i++) {
      this.data.push(arr[i] & 0xff);
    }
  }

  get length(): number {
    return this.data.length;
  }

  patchI2(pos: number, val: number): void {
    this.data[pos] = (val >> 8) & 0xff;
    this.data[pos + 1] = val & 0xff;
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.data);
  }
}

class CodeBuilder {
  public buf = new ByteBuf();
  private labels = new Map<string, number>();
  private fixups: Array<{ opPc: number; argPos: number; label: string }> = [];

  label(name: string): void {
    this.labels.set(name, this.buf.length);
  }

  op(opcode: number): void {
    this.buf.u1(opcode);
  }

  bipush(v: number): void {
    this.buf.u1(0x10);
    this.buf.i1(v);
  }

  sipush(v: number): void {
    this.buf.u1(0x11);
    this.buf.i2(v);
  }

  iconst(v: number): void {
    if (v === -1) this.buf.u1(0x02);
    else if (v >= 0 && v <= 5) this.buf.u1(0x03 + v);
    else if (v >= -128 && v <= 127) this.bipush(v);
    else this.sipush(v);
  }

  ldc(cpIdx: number): void {
    if (cpIdx <= 255) {
      this.buf.u1(0x12);
      this.buf.u1(cpIdx);
    } else {
      this.buf.u1(0x13);
      this.buf.u2(cpIdx);
    }
  }

  iload(idx: number): void {
    if (idx <= 3) this.buf.u1(0x1a + idx);
    else {
      this.buf.u1(0x15);
      this.buf.u1(idx);
    }
  }

  istore(idx: number): void {
    if (idx <= 3) this.buf.u1(0x3b + idx);
    else {
      this.buf.u1(0x36);
      this.buf.u1(idx);
    }
  }

  aload(idx: number): void {
    if (idx <= 3) this.buf.u1(0x2a + idx);
    else {
      this.buf.u1(0x19);
      this.buf.u1(idx);
    }
  }

  astore(idx: number): void {
    if (idx <= 3) this.buf.u1(0x4b + idx);
    else {
      this.buf.u1(0x3a);
      this.buf.u1(idx);
    }
  }

  iinc(idx: number, delta: number): void {
    this.buf.u1(0x84);
    this.buf.u1(idx);
    this.buf.i1(delta);
  }

  jump(opcode: number, label: string): void {
    const opPc = this.buf.length;
    this.buf.u1(opcode);
    const argPos = this.buf.length;
    this.buf.i2(0);
    this.fixups.push({ opPc, argPos, label });
  }

  invoke(opcode: number, cpIdx: number): void {
    this.buf.u1(opcode);
    this.buf.u2(cpIdx);
  }

  fieldOp(opcode: number, cpIdx: number): void {
    this.buf.u1(opcode);
    this.buf.u2(cpIdx);
  }

  newObj(cpIdx: number): void {
    this.buf.u1(0xbb);
    this.buf.u2(cpIdx);
  }

  newIntArray(): void {
    this.buf.u1(0xbc);
    this.buf.u1(10);
  }

  build(): Uint8Array {
    for (const f of this.fixups) {
      const target = this.labels.get(f.label);
      if (target === undefined) {
        throw new Error(`Missing jump label: ${f.label}`);
      }
      this.buf.patchI2(f.argPos, target - f.opPc);
    }
    return this.buf.toUint8Array();
  }
}

class ClassAssembler {
  private cp: Array<{ tag: number; bytes: number[] }> = [];
  private utf8Map = new Map<string, number>();
  private classMap = new Map<string, number>();
  private strMap = new Map<string, number>();
  private natMap = new Map<string, number>();
  private memberMap = new Map<string, number>();

  private fields: Array<{ flags: number; nameIdx: number; descIdx: number }> = [];
  private methods: Array<{
    flags: number;
    nameIdx: number;
    descIdx: number;
    maxStack: number;
    maxLocals: number;
    code: Uint8Array;
  }> = [];

  private thisClassName: string;
  private superClassName: string;
  private interfaces: string[];

  constructor(thisClass: string, superClass: string, interfaces: string[] = []) {
    this.thisClassName = thisClass;
    this.superClassName = superClass;
    this.interfaces = interfaces;
  }

  utf8(str: string): number {
    const existing = this.utf8Map.get(str);
    if (existing) return existing;
    const encoded = Array.from(new TextEncoder().encode(str));
    const idx = this.cp.length + 1;
    this.cp.push({
      tag: 1,
      bytes: [(encoded.length >> 8) & 0xff, encoded.length & 0xff, ...encoded],
    });
    this.utf8Map.set(str, idx);
    return idx;
  }

  cls(name: string): number {
    const existing = this.classMap.get(name);
    if (existing) return existing;
    const nameIdx = this.utf8(name);
    const idx = this.cp.length + 1;
    this.cp.push({ tag: 7, bytes: [(nameIdx >> 8) & 0xff, nameIdx & 0xff] });
    this.classMap.set(name, idx);
    return idx;
  }

  strConst(val: string): number {
    const existing = this.strMap.get(val);
    if (existing) return existing;
    const strIdx = this.utf8(val);
    const idx = this.cp.length + 1;
    this.cp.push({ tag: 8, bytes: [(strIdx >> 8) & 0xff, strIdx & 0xff] });
    this.strMap.set(val, idx);
    return idx;
  }

  intConst(val: number): number {
    const idx = this.cp.length + 1;
    this.cp.push({
      tag: 3,
      bytes: [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff],
    });
    return idx;
  }

  private nat(name: string, desc: string): number {
    const key = `${name}:${desc}`;
    const existing = this.natMap.get(key);
    if (existing) return existing;
    const nIdx = this.utf8(name);
    const dIdx = this.utf8(desc);
    const idx = this.cp.length + 1;
    this.cp.push({
      tag: 12,
      bytes: [(nIdx >> 8) & 0xff, nIdx & 0xff, (dIdx >> 8) & 0xff, dIdx & 0xff],
    });
    this.natMap.set(key, idx);
    return idx;
  }

  fieldRef(clsName: string, name: string, desc: string): number {
    const key = `F:${clsName}.${name}:${desc}`;
    const existing = this.memberMap.get(key);
    if (existing) return existing;
    const cIdx = this.cls(clsName);
    const natIdx = this.nat(name, desc);
    const idx = this.cp.length + 1;
    this.cp.push({
      tag: 9,
      bytes: [(cIdx >> 8) & 0xff, cIdx & 0xff, (natIdx >> 8) & 0xff, natIdx & 0xff],
    });
    this.memberMap.set(key, idx);
    return idx;
  }

  methodRef(clsName: string, name: string, desc: string): number {
    const key = `M:${clsName}.${name}:${desc}`;
    const existing = this.memberMap.get(key);
    if (existing) return existing;
    const cIdx = this.cls(clsName);
    const natIdx = this.nat(name, desc);
    const idx = this.cp.length + 1;
    this.cp.push({
      tag: 10,
      bytes: [(cIdx >> 8) & 0xff, cIdx & 0xff, (natIdx >> 8) & 0xff, natIdx & 0xff],
    });
    this.memberMap.set(key, idx);
    return idx;
  }

  addField(name: string, desc: string, flags = 0x0002): void {
    this.fields.push({ flags, nameIdx: this.utf8(name), descIdx: this.utf8(desc) });
  }

  addMethod(
    name: string,
    desc: string,
    maxStack: number,
    maxLocals: number,
    buildFn: (cb: CodeBuilder) => void,
    flags = 0x0001
  ): void {
    const cb = new CodeBuilder();
    buildFn(cb);
    const code = cb.build();
    this.methods.push({
      flags,
      nameIdx: this.utf8(name),
      descIdx: this.utf8(desc),
      maxStack,
      maxLocals,
      code,
    });
  }

  toBytes(): Uint8Array {
    const thisIdx = this.cls(this.thisClassName);
    const superIdx = this.cls(this.superClassName);
    const ifaceIdxs = this.interfaces.map((i) => this.cls(i));
    const codeAttrNameIdx = this.utf8('Code');

    const out = new ByteBuf();
    out.u4(0xcafebabe);
    out.u2(0);
    out.u2(47);
    out.u2(this.cp.length + 1);
    for (const entry of this.cp) {
      out.u1(entry.tag);
      out.bytes(entry.bytes);
    }

    out.u2(0x0021); // public + super
    out.u2(thisIdx);
    out.u2(superIdx);

    out.u2(ifaceIdxs.length);
    for (const iIdx of ifaceIdxs) out.u2(iIdx);

    out.u2(this.fields.length);
    for (const f of this.fields) {
      out.u2(f.flags);
      out.u2(f.nameIdx);
      out.u2(f.descIdx);
      out.u2(0);
    }

    out.u2(this.methods.length);
    for (const m of this.methods) {
      out.u2(m.flags);
      out.u2(m.nameIdx);
      out.u2(m.descIdx);
      out.u2(1); // Code attr
      out.u2(codeAttrNameIdx);
      out.u4(12 + m.code.length);
      out.u2(m.maxStack);
      out.u2(m.maxLocals);
      out.u4(m.code.length);
      out.bytes(m.code);
      out.u2(0); // exception table
      out.u2(0); // sub attributes
    }

    out.u2(0); // class attributes
    return out.toUint8Array();
  }
}

function createSampleIconPng(bgHex: string, fgHex: string, pattern: number[][]): Uint8Array {
  const c = document.createElement('canvas');
  c.width = 24;
  c.height = 24;
  const ctx = c.getContext('2d');
  if (!ctx) return new Uint8Array(0);
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, 24, 24);
  ctx.fillStyle = fgHex;
  for (let y = 0; y < pattern.length; y++) {
    for (let x = 0; x < pattern[y].length; x++) {
      if (pattern[y][x]) {
        ctx.fillRect(3 + x * 3, 3 + y * 3, 3, 3);
      }
    }
  }
  const dataUrl = c.toDataURL('image/png');
  const base64 = dataUrl.split(',')[1] || '';
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Generates real Snake Classic J2ME MIDlet .jar archive
 */
export function buildSnakeSampleJar(): { fileName: string; bytes: Uint8Array } {
  const MIDLET = 'SnakeMIDlet';
  const CANVAS = 'SnakeCanvas';

  // 1. SnakeMIDlet.class
  const midlet = new ClassAssembler(MIDLET, 'javax/microedition/midlet/MIDlet');
  midlet.addField('canvas', `L${CANVAS};`);
  midlet.addMethod('<init>', '()V', 2, 1, (cb) => {
    cb.aload(0);
    cb.invoke(0xb7, midlet.methodRef('javax/microedition/midlet/MIDlet', '<init>', '()V'));
    cb.op(0xb1);
  });
  midlet.addMethod('startApp', '()V', 4, 1, (cb) => {
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.jump(0xc7, 'alreadyInit');
    cb.aload(0);
    cb.newObj(midlet.cls(CANVAS));
    cb.op(0x59);
    cb.aload(0);
    cb.invoke(0xb7, midlet.methodRef(CANVAS, '<init>', `(L${MIDLET};)V`));
    cb.fieldOp(0xb5, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.label('alreadyInit');
    cb.aload(0);
    cb.invoke(
      0xb8,
      midlet.methodRef(
        'javax/microedition/lcdui/Display',
        'getDisplay',
        '(Ljavax/microedition/midlet/MIDlet;)Ljavax/microedition/lcdui/Display;'
      )
    );
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.invoke(
      0xb6,
      midlet.methodRef(
        'javax/microedition/lcdui/Display',
        'setCurrent',
        '(Ljavax/microedition/lcdui/Displayable;)V'
      )
    );
    cb.op(0xb1);
  });
  midlet.addMethod('pauseApp', '()V', 1, 1, (cb) => cb.op(0xb1));
  midlet.addMethod('destroyApp', '(Z)V', 2, 2, (cb) => {
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.jump(0xc6, 'done');
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.iconst(0);
    cb.fieldOp(0xb5, midlet.fieldRef(CANVAS, 'running', 'Z'));
    cb.label('done');
    cb.op(0xb1);
  });

  // 2. SnakeCanvas.class (20x22 grid of 12px cells starting at y=32 -> fits 240x320)
  const sc = new ClassAssembler(CANVAS, 'javax/microedition/lcdui/Canvas', [
    'java/lang/Runnable',
    'javax/microedition/lcdui/CommandListener',
  ]);
  sc.addField('sx', '[I');
  sc.addField('sy', '[I');
  sc.addField('len', 'I');
  sc.addField('dir', 'I'); // 0=R, 1=D, 2=L, 3=U
  sc.addField('nextDir', 'I');
  sc.addField('fx', 'I');
  sc.addField('fy', 'I');
  sc.addField('score', 'I');
  sc.addField('gameOver', 'Z');
  sc.addField('running', 'Z');
  sc.addField('rng', 'Ljava/util/Random;');
  sc.addField('midlet', `L${MIDLET};`);
  sc.addField('resetCmd', 'Ljavax/microedition/lcdui/Command;');
  sc.addField('exitCmd', 'Ljavax/microedition/lcdui/Command;');

  const f = (n: string, d: string) => sc.fieldRef(CANVAS, n, d);
  const gRef = (n: string, d: string) => sc.methodRef('javax/microedition/lcdui/Graphics', n, d);

  // <init>(SnakeMIDlet)
  sc.addMethod('<init>', `(L${MIDLET};)V`, 6, 2, (cb) => {
    cb.aload(0);
    cb.invoke(0xb7, sc.methodRef('javax/microedition/lcdui/Canvas', '<init>', '()V'));
    cb.aload(0);
    cb.aload(1);
    cb.fieldOp(0xb5, f('midlet', `L${MIDLET};`));

    cb.aload(0);
    cb.newObj(sc.cls('java/util/Random'));
    cb.op(0x59);
    cb.invoke(0xb7, sc.methodRef('java/util/Random', '<init>', '()V'));
    cb.fieldOp(0xb5, f('rng', 'Ljava/util/Random;'));

    cb.aload(0);
    cb.sipush(400);
    cb.newIntArray();
    cb.fieldOp(0xb5, f('sx', '[I'));

    cb.aload(0);
    cb.sipush(400);
    cb.newIntArray();
    cb.fieldOp(0xb5, f('sy', '[I'));

    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'resetGame', '()V'));

    // Softkey Commands
    cb.aload(0);
    cb.newObj(sc.cls('javax/microedition/lcdui/Command'));
    cb.op(0x59);
    cb.ldc(sc.strConst('Chơi lại'));
    cb.iconst(1);
    cb.iconst(1);
    cb.invoke(0xb7, sc.methodRef('javax/microedition/lcdui/Command', '<init>', '(Ljava/lang/String;II)V'));
    cb.op(0x59);
    cb.aload(0);
    cb.op(0x5f);
    cb.fieldOp(0xb5, f('resetCmd', 'Ljavax/microedition/lcdui/Command;'));
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'addCommand', '(Ljavax/microedition/lcdui/Command;)V'));

    cb.aload(0);
    cb.newObj(sc.cls('javax/microedition/lcdui/Command'));
    cb.op(0x59);
    cb.ldc(sc.strConst('Tạm dừng'));
    cb.iconst(7);
    cb.iconst(2);
    cb.invoke(0xb7, sc.methodRef('javax/microedition/lcdui/Command', '<init>', '(Ljava/lang/String;II)V'));
    cb.op(0x59);
    cb.aload(0);
    cb.op(0x5f);
    cb.fieldOp(0xb5, f('exitCmd', 'Ljavax/microedition/lcdui/Command;'));
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'addCommand', '(Ljavax/microedition/lcdui/Command;)V'));

    cb.aload(0);
    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'setCommandListener', '(Ljavax/microedition/lcdui/CommandListener;)V'));

    cb.aload(0);
    cb.iconst(1);
    cb.fieldOp(0xb5, f('running', 'Z'));

    cb.newObj(sc.cls('java/lang/Thread'));
    cb.op(0x59);
    cb.aload(0);
    cb.invoke(0xb7, sc.methodRef('java/lang/Thread', '<init>', '(Ljava/lang/Runnable;)V'));
    cb.invoke(0xb6, sc.methodRef('java/lang/Thread', 'start', '()V'));
    cb.op(0xb1);
  });

  // resetGame()
  sc.addMethod('resetGame', '()V', 4, 1, (cb) => {
    cb.aload(0);
    cb.iconst(4);
    cb.fieldOp(0xb5, f('len', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('dir', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('nextDir', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('score', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('gameOver', 'Z'));

    // Initial 4 segments at x=10,9,8,7 y=10
    for (let i = 0; i < 4; i++) {
      cb.aload(0);
      cb.fieldOp(0xb4, f('sx', '[I'));
      cb.iconst(i);
      cb.bipush(10 - i);
      cb.op(0x4f); // iastore

      cb.aload(0);
      cb.fieldOp(0xb4, f('sy', '[I'));
      cb.iconst(i);
      cb.bipush(10);
      cb.op(0x4f);
    }

    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'spawnFood', '()V'));
    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'repaint', '()V'));
    cb.op(0xb1);
  });

  // spawnFood()
  sc.addMethod('spawnFood', '()V', 4, 1, (cb) => {
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('rng', 'Ljava/util/Random;'));
    cb.bipush(20);
    cb.invoke(0xb6, sc.methodRef('java/util/Random', 'nextInt', '(I)I'));
    cb.fieldOp(0xb5, f('fx', 'I'));

    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('rng', 'Ljava/util/Random;'));
    cb.bipush(21);
    cb.invoke(0xb6, sc.methodRef('java/util/Random', 'nextInt', '(I)I'));
    cb.fieldOp(0xb5, f('fy', 'I'));
    cb.op(0xb1);
  });

  // commandAction(Command, Displayable)
  sc.addMethod(
    'commandAction',
    '(Ljavax/microedition/lcdui/Command;Ljavax/microedition/lcdui/Displayable;)V',
    3,
    3,
    (cb) => {
      cb.aload(1);
      cb.aload(0);
      cb.fieldOp(0xb4, f('resetCmd', 'Ljavax/microedition/lcdui/Command;'));
      cb.jump(0xa6, 'notReset');
      cb.aload(0);
      cb.invoke(0xb6, sc.methodRef(CANVAS, 'resetGame', '()V'));
      cb.op(0xb1);
      cb.label('notReset');
      cb.aload(0);
      cb.aload(0);
      cb.fieldOp(0xb4, f('gameOver', 'Z'));
      cb.iconst(1);
      cb.op(0x82); // toggle
      cb.fieldOp(0xb5, f('gameOver', 'Z'));
      cb.aload(0);
      cb.invoke(0xb6, sc.methodRef(CANVAS, 'repaint', '()V'));
      cb.op(0xb1);
    }
  );

  // keyPressed(int keyCode) -> locals: 0=this, 1=keyCode, 2=action
  sc.addMethod('keyPressed', '(I)V', 4, 3, (cb) => {
    cb.aload(0);
    cb.iload(1);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'getGameAction', '(I)I'));
    cb.istore(2);

    // If gameOver & FIRE -> resetGame
    cb.aload(0);
    cb.fieldOp(0xb4, f('gameOver', 'Z'));
    cb.jump(0x99, 'notGameOver');
    cb.iload(2);
    cb.bipush(8); // FIRE
    cb.jump(0xa0, 'doneKeys');
    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'resetGame', '()V'));
    cb.op(0xb1);

    cb.label('notGameOver');
    // UP = 1 -> nextDir = 3 (if dir != 1)
    cb.iload(2);
    cb.iconst(1);
    cb.jump(0xa0, 'chkDown');
    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(1);
    cb.jump(0x9f, 'doneKeys');
    cb.aload(0);
    cb.iconst(3);
    cb.fieldOp(0xb5, f('nextDir', 'I'));
    cb.op(0xb1);

    cb.label('chkDown');
    // DOWN = 6 -> nextDir = 1 (if dir != 3)
    cb.iload(2);
    cb.bipush(6);
    cb.jump(0xa0, 'chkLeft');
    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(3);
    cb.jump(0x9f, 'doneKeys');
    cb.aload(0);
    cb.iconst(1);
    cb.fieldOp(0xb5, f('nextDir', 'I'));
    cb.op(0xb1);

    cb.label('chkLeft');
    // LEFT = 2 -> nextDir = 2 (if dir != 0)
    cb.iload(2);
    cb.iconst(2);
    cb.jump(0xa0, 'chkRight');
    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(0);
    cb.jump(0x9f, 'doneKeys');
    cb.aload(0);
    cb.iconst(2);
    cb.fieldOp(0xb5, f('nextDir', 'I'));
    cb.op(0xb1);

    cb.label('chkRight');
    // RIGHT = 5 -> nextDir = 0 (if dir != 2)
    cb.iload(2);
    cb.iconst(5);
    cb.jump(0xa0, 'doneKeys');
    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(2);
    cb.jump(0x9f, 'doneKeys');
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('nextDir', 'I'));

    cb.label('doneKeys');
    cb.op(0xb1);
  });

  // run() -> game loop
  sc.addMethod('run', '()V', 6, 4, (cb) => {
    cb.label('loop');
    cb.aload(0);
    cb.fieldOp(0xb4, f('running', 'Z'));
    cb.jump(0x99, 'exitRun');

    cb.aload(0);
    cb.fieldOp(0xb4, f('gameOver', 'Z'));
    cb.jump(0x9a, 'sleepStep');

    // dir = nextDir
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('nextDir', 'I'));
    cb.fieldOp(0xb5, f('dir', 'I'));

    // Shift body from i = len-1 down to 1
    cb.aload(0);
    cb.fieldOp(0xb4, f('len', 'I'));
    cb.iconst(1);
    cb.op(0x64); // isub
    cb.istore(1); // i

    cb.label('shiftLoop');
    cb.iload(1);
    cb.iconst(0);
    cb.jump(0xa4, 'moveHead');
    cb.aload(0);
    cb.fieldOp(0xb4, f('sx', '[I'));
    cb.iload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('sx', '[I'));
    cb.iload(1);
    cb.iconst(1);
    cb.op(0x64);
    cb.op(0x2e); // iaload
    cb.op(0x4f); // iastore

    cb.aload(0);
    cb.fieldOp(0xb4, f('sy', '[I'));
    cb.iload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('sy', '[I'));
    cb.iload(1);
    cb.iconst(1);
    cb.op(0x64);
    cb.op(0x2e);
    cb.op(0x4f);

    cb.iinc(1, -1);
    cb.jump(0xa7, 'shiftLoop');

    // Move head: nx = sx[0], ny = sy[0]
    cb.label('moveHead');
    cb.aload(0);
    cb.fieldOp(0xb4, f('sx', '[I'));
    cb.iconst(0);
    cb.op(0x2e);
    cb.istore(2); // nx

    cb.aload(0);
    cb.fieldOp(0xb4, f('sy', '[I'));
    cb.iconst(0);
    cb.op(0x2e);
    cb.istore(3); // ny

    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(0);
    cb.jump(0xa0, 'dir1');
    cb.iinc(2, 1);
    cb.jump(0xa7, 'wrapCheck');

    cb.label('dir1');
    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(1);
    cb.jump(0xa0, 'dir2');
    cb.iinc(3, 1);
    cb.jump(0xa7, 'wrapCheck');

    cb.label('dir2');
    cb.aload(0);
    cb.fieldOp(0xb4, f('dir', 'I'));
    cb.iconst(2);
    cb.jump(0xa0, 'dir3');
    cb.iinc(2, -1);
    cb.jump(0xa7, 'wrapCheck');

    cb.label('dir3');
    cb.iinc(3, -1);

    // Wall collision (0..19, 0..20)
    cb.label('wrapCheck');
    cb.iload(2);
    cb.jump(0x9b, 'hitWall');
    cb.iload(2);
    cb.bipush(20);
    cb.jump(0xa2, 'hitWall');
    cb.iload(3);
    cb.jump(0x9b, 'hitWall');
    cb.iload(3);
    cb.bipush(21);
    cb.jump(0xa2, 'hitWall');
    cb.jump(0xa7, 'selfCheck');

    cb.label('hitWall');
    cb.aload(0);
    cb.iconst(1);
    cb.fieldOp(0xb5, f('gameOver', 'Z'));
    cb.bipush(48);
    cb.bipush(120);
    cb.bipush(40);
    cb.invoke(0xb8, sc.methodRef('javax/microedition/media/Manager', 'playTone', '(III)V'));
    cb.jump(0xa7, 'repaintStep');

    // Self collision
    cb.label('selfCheck');
    cb.iconst(1);
    cb.istore(1);
    cb.label('selfLoop');
    cb.iload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('len', 'I'));
    cb.jump(0xa2, 'commitHead');
    cb.aload(0);
    cb.fieldOp(0xb4, f('sx', '[I'));
    cb.iload(1);
    cb.op(0x2e);
    cb.iload(2);
    cb.jump(0xa0, 'selfNext');
    cb.aload(0);
    cb.fieldOp(0xb4, f('sy', '[I'));
    cb.iload(1);
    cb.op(0x2e);
    cb.iload(3);
    cb.jump(0x9f, 'hitWall');
    cb.label('selfNext');
    cb.iinc(1, 1);
    cb.jump(0xa7, 'selfLoop');

    // Commit sx[0] = nx, sy[0] = ny
    cb.label('commitHead');
    cb.aload(0);
    cb.fieldOp(0xb4, f('sx', '[I'));
    cb.iconst(0);
    cb.iload(2);
    cb.op(0x4f);
    cb.aload(0);
    cb.fieldOp(0xb4, f('sy', '[I'));
    cb.iconst(0);
    cb.iload(3);
    cb.op(0x4f);

    // Check eat food
    cb.iload(2);
    cb.aload(0);
    cb.fieldOp(0xb4, f('fx', 'I'));
    cb.jump(0xa0, 'repaintStep');
    cb.iload(3);
    cb.aload(0);
    cb.fieldOp(0xb4, f('fy', 'I'));
    cb.jump(0xa0, 'repaintStep');

    // Eat food: score += 10, len++, spawnFood()
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('score', 'I'));
    cb.bipush(10);
    cb.op(0x60);
    cb.fieldOp(0xb5, f('score', 'I'));

    cb.aload(0);
    cb.fieldOp(0xb4, f('len', 'I'));
    cb.sipush(380);
    cb.jump(0xa2, 'skipGrow');
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('len', 'I'));
    cb.iconst(1);
    cb.op(0x60);
    cb.fieldOp(0xb5, f('len', 'I'));
    cb.label('skipGrow');

    cb.bipush(84);
    cb.bipush(60);
    cb.bipush(50);
    cb.invoke(0xb8, sc.methodRef('javax/microedition/media/Manager', 'playTone', '(III)V'));
    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'spawnFood', '()V'));

    cb.label('repaintStep');
    cb.aload(0);
    cb.invoke(0xb6, sc.methodRef(CANVAS, 'repaint', '()V'));

    cb.label('sleepStep');
    cb.ldc(sc.intConst(130));
    cb.op(0x85); // i2l
    cb.invoke(0xb8, sc.methodRef('java/lang/Thread', 'sleep', '(J)V'));
    cb.jump(0xa7, 'loop');

    cb.label('exitRun');
    cb.op(0xb1);
  });

  // paint(Graphics g) -> locals: 0=this, 1=g, 2=i
  sc.addMethod('paint', '(Ljavax/microedition/lcdui/Graphics;)V', 7, 3, (cb) => {
    // Background #0F172A
    cb.aload(1);
    cb.ldc(sc.intConst(0x0f172a));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.iconst(0);
    cb.iconst(0);
    cb.sipush(240);
    cb.sipush(320);
    cb.invoke(0xb6, gRef('fillRect', '(IIII)V'));

    // Header bar #1E293B
    cb.aload(1);
    cb.ldc(sc.intConst(0x1e293b));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.iconst(0);
    cb.iconst(0);
    cb.sipush(240);
    cb.bipush(32);
    cb.invoke(0xb6, gRef('fillRect', '(IIII)V'));

    // Title & Score string
    cb.aload(1);
    cb.ldc(sc.intConst(0xf8fafc));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.ldc(sc.strConst('Rắn Săn Mồi'));
    cb.bipush(10);
    cb.bipush(9);
    cb.bipush(20); // TOP|LEFT
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    cb.aload(1);
    cb.newObj(sc.cls('java/lang/StringBuffer'));
    cb.op(0x59);
    cb.ldc(sc.strConst('Điểm: '));
    cb.invoke(0xb7, sc.methodRef('java/lang/StringBuffer', '<init>', '(Ljava/lang/String;)V'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('score', 'I'));
    cb.invoke(0xb6, sc.methodRef('java/lang/StringBuffer', 'append', '(I)Ljava/lang/StringBuffer;'));
    cb.invoke(0xb6, sc.methodRef('java/lang/StringBuffer', 'toString', '()Ljava/lang/String;'));
    cb.sipush(230);
    cb.bipush(9);
    cb.bipush(24); // TOP|RIGHT
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    // Grid border
    cb.aload(1);
    cb.ldc(sc.intConst(0x334155));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.iconst(0);
    cb.bipush(32);
    cb.sipush(239);
    cb.sipush(253);
    cb.invoke(0xb6, gRef('drawRect', '(IIII)V'));

    // Food #EF4444
    cb.aload(1);
    cb.ldc(sc.intConst(0xef4444));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('fx', 'I'));
    cb.bipush(12);
    cb.op(0x68);
    cb.iconst(2);
    cb.op(0x60);
    cb.aload(0);
    cb.fieldOp(0xb4, f('fy', 'I'));
    cb.bipush(12);
    cb.op(0x68);
    cb.bipush(34);
    cb.op(0x60);
    cb.bipush(8);
    cb.bipush(8);
    cb.bipush(4);
    cb.bipush(4);
    cb.invoke(0xb6, gRef('fillRoundRect', '(IIIIII)V'));

    // Snake segments
    cb.iconst(0);
    cb.istore(2);
    cb.label('drawLoop');
    cb.iload(2);
    cb.aload(0);
    cb.fieldOp(0xb4, f('len', 'I'));
    cb.jump(0xa2, 'afterSnake');

    cb.aload(1);
    cb.iload(2);
    cb.jump(0x9a, 'bodyColor');
    cb.ldc(sc.intConst(0x34d399));
    cb.jump(0xa7, 'setSegColor');
    cb.label('bodyColor');
    cb.ldc(sc.intConst(0x10b981));
    cb.label('setSegColor');
    cb.invoke(0xb6, gRef('setColor', '(I)V'));

    cb.aload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('sx', '[I'));
    cb.iload(2);
    cb.op(0x2e);
    cb.bipush(12);
    cb.op(0x68);
    cb.iconst(1);
    cb.op(0x60);

    cb.aload(0);
    cb.fieldOp(0xb4, f('sy', '[I'));
    cb.iload(2);
    cb.op(0x2e);
    cb.bipush(12);
    cb.op(0x68);
    cb.bipush(33);
    cb.op(0x60);

    cb.bipush(10);
    cb.bipush(10);
    cb.invoke(0xb6, gRef('fillRect', '(IIII)V'));

    cb.iinc(2, 1);
    cb.jump(0xa7, 'drawLoop');

    cb.label('afterSnake');
    cb.aload(0);
    cb.fieldOp(0xb4, f('gameOver', 'Z'));
    cb.jump(0x99, 'endPaint');

    // Game Over overlay card
    cb.aload(1);
    cb.ldc(sc.intConst(0x1e293b));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.bipush(30);
    cb.bipush(120);
    cb.sipush(180);
    cb.bipush(76);
    cb.invoke(0xb6, gRef('fillRect', '(IIII)V'));

    cb.aload(1);
    cb.ldc(sc.intConst(0xf8fafc));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.ldc(sc.strConst('Tạm dừng / Kết thúc'));
    cb.bipush(120);
    cb.sipush(136);
    cb.bipush(17); // TOP|HCENTER
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    cb.aload(1);
    cb.ldc(sc.intConst(0x94a3b8));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.ldc(sc.strConst('Nhấn OK để chơi lại'));
    cb.bipush(120);
    cb.sipush(162);
    cb.bipush(17);
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    cb.label('endPaint');
    cb.op(0xb1);
  });

  const manifest = [
    'Manifest-Version: 1.0',
    'MIDlet-Name: Rắn Săn Mồi',
    'MIDlet-Version: 1.0.0',
    'MIDlet-Vendor: MicroEmu Sample',
    `MIDlet-1: Rắn Săn Mồi, /icon.png, ${MIDLET}`,
    'MicroEdition-Profile: MIDP-2.0',
    'MicroEdition-Configuration: CLDC-1.1',
    '',
  ].join('\r\n');

  const iconBytes = createSampleIconPng('#0F172A', '#10B981', [
    [0, 0, 0, 0, 0, 0],
    [0, 1, 1, 1, 0, 0],
    [0, 1, 0, 0, 0, 0],
    [0, 1, 1, 1, 1, 0],
    [0, 0, 0, 0, 1, 0],
    [0, 0, 0, 0, 0, 0],
  ]);

  const enc = new TextEncoder();
  const jarBytes = zipSync({
    'META-INF/MANIFEST.MF': enc.encode(manifest),
    'icon.png': iconBytes,
    [`${MIDLET}.class`]: midlet.toBytes(),
    [`${CANVAS}.class`]: sc.toBytes(),
  });

  return { fileName: 'ran-san-moi.jar', bytes: jarBytes };
}

/**
 * Generates real Paddle Bounce J2ME MIDlet .jar archive
 */
export function buildBounceSampleJar(): { fileName: string; bytes: Uint8Array } {
  const MIDLET = 'BounceMIDlet';
  const CANVAS = 'BounceCanvas';

  const midlet = new ClassAssembler(MIDLET, 'javax/microedition/midlet/MIDlet');
  midlet.addField('canvas', `L${CANVAS};`);
  midlet.addMethod('<init>', '()V', 2, 1, (cb) => {
    cb.aload(0);
    cb.invoke(0xb7, midlet.methodRef('javax/microedition/midlet/MIDlet', '<init>', '()V'));
    cb.op(0xb1);
  });
  midlet.addMethod('startApp', '()V', 4, 1, (cb) => {
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.jump(0xc7, 'initDone');
    cb.aload(0);
    cb.newObj(midlet.cls(CANVAS));
    cb.op(0x59);
    cb.invoke(0xb7, midlet.methodRef(CANVAS, '<init>', '()V'));
    cb.fieldOp(0xb5, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.label('initDone');
    cb.aload(0);
    cb.invoke(
      0xb8,
      midlet.methodRef(
        'javax/microedition/lcdui/Display',
        'getDisplay',
        '(Ljavax/microedition/midlet/MIDlet;)Ljavax/microedition/lcdui/Display;'
      )
    );
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.invoke(
      0xb6,
      midlet.methodRef(
        'javax/microedition/lcdui/Display',
        'setCurrent',
        '(Ljavax/microedition/lcdui/Displayable;)V'
      )
    );
    cb.op(0xb1);
  });
  midlet.addMethod('pauseApp', '()V', 1, 1, (cb) => cb.op(0xb1));
  midlet.addMethod('destroyApp', '(Z)V', 2, 2, (cb) => {
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.jump(0xc6, 'done');
    cb.aload(0);
    cb.fieldOp(0xb4, midlet.fieldRef(MIDLET, 'canvas', `L${CANVAS};`));
    cb.iconst(0);
    cb.fieldOp(0xb5, midlet.fieldRef(CANVAS, 'running', 'Z'));
    cb.label('done');
    cb.op(0xb1);
  });

  const bc = new ClassAssembler(CANVAS, 'javax/microedition/lcdui/Canvas', [
    'java/lang/Runnable',
    'javax/microedition/lcdui/CommandListener',
  ]);
  bc.addField('px', 'I');
  bc.addField('moveDir', 'I');
  bc.addField('bx', 'I');
  bc.addField('by', 'I');
  bc.addField('vx', 'I');
  bc.addField('vy', 'I');
  bc.addField('score', 'I');
  bc.addField('over', 'Z');
  bc.addField('running', 'Z');

  const f = (n: string, d: string) => bc.fieldRef(CANVAS, n, d);
  const gRef = (n: string, d: string) => bc.methodRef('javax/microedition/lcdui/Graphics', n, d);

  bc.addMethod('<init>', '()V', 6, 1, (cb) => {
    cb.aload(0);
    cb.invoke(0xb7, bc.methodRef('javax/microedition/lcdui/Canvas', '<init>', '()V'));
    cb.aload(0);
    cb.invoke(0xb6, bc.methodRef(CANVAS, 'reset', '()V'));

    cb.aload(0);
    cb.newObj(bc.cls('javax/microedition/lcdui/Command'));
    cb.op(0x59);
    cb.ldc(bc.strConst('Đặt lại'));
    cb.iconst(1);
    cb.iconst(1);
    cb.invoke(0xb7, bc.methodRef('javax/microedition/lcdui/Command', '<init>', '(Ljava/lang/String;II)V'));
    cb.invoke(0xb6, bc.methodRef(CANVAS, 'addCommand', '(Ljavax/microedition/lcdui/Command;)V'));

    cb.aload(0);
    cb.aload(0);
    cb.invoke(0xb6, bc.methodRef(CANVAS, 'setCommandListener', '(Ljavax/microedition/lcdui/CommandListener;)V'));

    cb.aload(0);
    cb.iconst(1);
    cb.fieldOp(0xb5, f('running', 'Z'));

    cb.newObj(bc.cls('java/lang/Thread'));
    cb.op(0x59);
    cb.aload(0);
    cb.invoke(0xb7, bc.methodRef('java/lang/Thread', '<init>', '(Ljava/lang/Runnable;)V'));
    cb.invoke(0xb6, bc.methodRef('java/lang/Thread', 'start', '()V'));
    cb.op(0xb1);
  });

  bc.addMethod('reset', '()V', 3, 1, (cb) => {
    cb.aload(0);
    cb.bipush(92);
    cb.fieldOp(0xb5, f('px', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('moveDir', 'I'));
    cb.aload(0);
    cb.bipush(116);
    cb.fieldOp(0xb5, f('bx', 'I'));
    cb.aload(0);
    cb.bipush(100);
    cb.fieldOp(0xb5, f('by', 'I'));
    cb.aload(0);
    cb.iconst(4);
    cb.fieldOp(0xb5, f('vx', 'I'));
    cb.aload(0);
    cb.iconst(4);
    cb.fieldOp(0xb5, f('vy', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('score', 'I'));
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('over', 'Z'));
    cb.op(0xb1);
  });

  bc.addMethod(
    'commandAction',
    '(Ljavax/microedition/lcdui/Command;Ljavax/microedition/lcdui/Displayable;)V',
    2,
    3,
    (cb) => {
      cb.aload(0);
      cb.invoke(0xb6, bc.methodRef(CANVAS, 'reset', '()V'));
      cb.aload(0);
      cb.invoke(0xb6, bc.methodRef(CANVAS, 'repaint', '()V'));
      cb.op(0xb1);
    }
  );

  bc.addMethod('keyPressed', '(I)V', 3, 3, (cb) => {
    cb.aload(0);
    cb.iload(1);
    cb.invoke(0xb6, bc.methodRef(CANVAS, 'getGameAction', '(I)I'));
    cb.istore(2);

    cb.aload(0);
    cb.fieldOp(0xb4, f('over', 'Z'));
    cb.jump(0x99, 'notOver');
    cb.iload(2);
    cb.bipush(8);
    cb.jump(0xa0, 'doneKey');
    cb.aload(0);
    cb.invoke(0xb6, bc.methodRef(CANVAS, 'reset', '()V'));
    cb.op(0xb1);

    cb.label('notOver');
    cb.iload(2);
    cb.iconst(2); // LEFT
    cb.jump(0xa0, 'chkR');
    cb.aload(0);
    cb.bipush(-7);
    cb.fieldOp(0xb5, f('moveDir', 'I'));
    cb.op(0xb1);

    cb.label('chkR');
    cb.iload(2);
    cb.iconst(5); // RIGHT
    cb.jump(0xa0, 'doneKey');
    cb.aload(0);
    cb.bipush(7);
    cb.fieldOp(0xb5, f('moveDir', 'I'));

    cb.label('doneKey');
    cb.op(0xb1);
  });

  bc.addMethod('keyReleased', '(I)V', 2, 2, (cb) => {
    cb.aload(0);
    cb.iconst(0);
    cb.fieldOp(0xb5, f('moveDir', 'I'));
    cb.op(0xb1);
  });

  bc.addMethod('run', '()V', 5, 2, (cb) => {
    cb.label('loop');
    cb.aload(0);
    cb.fieldOp(0xb4, f('running', 'Z'));
    cb.jump(0x99, 'end');

    cb.aload(0);
    cb.fieldOp(0xb4, f('over', 'Z'));
    cb.jump(0x9a, 'wait');

    // px += moveDir
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('px', 'I'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('moveDir', 'I'));
    cb.op(0x60);
    cb.fieldOp(0xb5, f('px', 'I'));

    // Clamp px [6 .. 178]
    cb.aload(0);
    cb.fieldOp(0xb4, f('px', 'I'));
    cb.bipush(6);
    cb.jump(0xa2, 'chkMaxP');
    cb.aload(0);
    cb.bipush(6);
    cb.fieldOp(0xb5, f('px', 'I'));
    cb.label('chkMaxP');
    cb.aload(0);
    cb.fieldOp(0xb4, f('px', 'I'));
    cb.sipush(178);
    cb.jump(0xa4, 'moveBall');
    cb.aload(0);
    cb.sipush(178);
    cb.fieldOp(0xb5, f('px', 'I'));

    // Move ball
    cb.label('moveBall');
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('bx', 'I'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('vx', 'I'));
    cb.op(0x60);
    cb.fieldOp(0xb5, f('bx', 'I'));

    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('by', 'I'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('vy', 'I'));
    cb.op(0x60);
    cb.fieldOp(0xb5, f('by', 'I'));

    // Bounce left/right
    cb.aload(0);
    cb.fieldOp(0xb4, f('bx', 'I'));
    cb.iconst(4);
    cb.jump(0xa3, 'chkRightWall');
    cb.aload(0);
    cb.iconst(4);
    cb.fieldOp(0xb5, f('bx', 'I'));
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('vx', 'I'));
    cb.op(0x74);
    cb.fieldOp(0xb5, f('vx', 'I'));

    cb.label('chkRightWall');
    cb.aload(0);
    cb.fieldOp(0xb4, f('bx', 'I'));
    cb.sipush(226);
    cb.jump(0xa1, 'chkTopWall');
    cb.aload(0);
    cb.sipush(226);
    cb.fieldOp(0xb5, f('bx', 'I'));
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('vx', 'I'));
    cb.op(0x74);
    cb.fieldOp(0xb5, f('vx', 'I'));

    // Bounce top (y=36)
    cb.label('chkTopWall');
    cb.aload(0);
    cb.fieldOp(0xb4, f('by', 'I'));
    cb.bipush(36);
    cb.jump(0xa3, 'chkPaddle');
    cb.aload(0);
    cb.bipush(36);
    cb.fieldOp(0xb5, f('by', 'I'));
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('vy', 'I'));
    cb.op(0x74);
    cb.fieldOp(0xb5, f('vy', 'I'));

    // Paddle hit y >= 262 && y <= 274
    cb.label('chkPaddle');
    cb.aload(0);
    cb.fieldOp(0xb4, f('vy', 'I'));
    cb.jump(0x9e, 'chkBottom');
    cb.aload(0);
    cb.fieldOp(0xb4, f('by', 'I'));
    cb.sipush(256);
    cb.jump(0xa1, 'chkBottom');
    cb.aload(0);
    cb.fieldOp(0xb4, f('by', 'I'));
    cb.sipush(276);
    cb.jump(0xa3, 'chkBottom');

    cb.aload(0);
    cb.fieldOp(0xb4, f('bx', 'I'));
    cb.bipush(8);
    cb.op(0x60);
    cb.aload(0);
    cb.fieldOp(0xb4, f('px', 'I'));
    cb.jump(0xa1, 'chkBottom');

    cb.aload(0);
    cb.fieldOp(0xb4, f('bx', 'I'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('px', 'I'));
    cb.bipush(58);
    cb.op(0x60);
    cb.jump(0xa3, 'chkBottom');

    // Hit paddle!
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('vy', 'I'));
    cb.op(0x74);
    cb.fieldOp(0xb5, f('vy', 'I'));
    cb.aload(0);
    cb.aload(0);
    cb.fieldOp(0xb4, f('score', 'I'));
    cb.iconst(1);
    cb.op(0x60);
    cb.fieldOp(0xb5, f('score', 'I'));
    cb.bipush(78);
    cb.bipush(50);
    cb.bipush(45);
    cb.invoke(0xb8, bc.methodRef('javax/microedition/media/Manager', 'playTone', '(III)V'));

    // Miss bottom (y > 292)
    cb.label('chkBottom');
    cb.aload(0);
    cb.fieldOp(0xb4, f('by', 'I'));
    cb.sipush(292);
    cb.jump(0xa4, 'draw');
    cb.aload(0);
    cb.iconst(1);
    cb.fieldOp(0xb5, f('over', 'Z'));
    cb.bipush(44);
    cb.bipush(140);
    cb.bipush(45);
    cb.invoke(0xb8, bc.methodRef('javax/microedition/media/Manager', 'playTone', '(III)V'));

    cb.label('draw');
    cb.aload(0);
    cb.invoke(0xb6, bc.methodRef(CANVAS, 'repaint', '()V'));

    cb.label('wait');
    cb.bipush(28);
    cb.op(0x85);
    cb.invoke(0xb8, bc.methodRef('java/lang/Thread', 'sleep', '(J)V'));
    cb.jump(0xa7, 'loop');

    cb.label('end');
    cb.op(0xb1);
  });

  bc.addMethod('paint', '(Ljavax/microedition/lcdui/Graphics;)V', 7, 2, (cb) => {
    cb.aload(1);
    cb.ldc(scInt(bc, 0x09090b));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.iconst(0);
    cb.iconst(0);
    cb.sipush(240);
    cb.sipush(320);
    cb.invoke(0xb6, gRef('fillRect', '(IIII)V'));

    cb.aload(1);
    cb.ldc(scInt(bc, 0x18181b));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.iconst(0);
    cb.iconst(0);
    cb.sipush(240);
    cb.bipush(32);
    cb.invoke(0xb6, gRef('fillRect', '(IIII)V'));

    cb.aload(1);
    cb.ldc(scInt(bc, 0xf4f4f5));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.ldc(bc.strConst('Hứng Bóng'));
    cb.bipush(10);
    cb.bipush(9);
    cb.bipush(20);
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    cb.aload(1);
    cb.newObj(bc.cls('java/lang/StringBuffer'));
    cb.op(0x59);
    cb.ldc(bc.strConst('Điểm: '));
    cb.invoke(0xb7, bc.methodRef('java/lang/StringBuffer', '<init>', '(Ljava/lang/String;)V'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('score', 'I'));
    cb.invoke(0xb6, bc.methodRef('java/lang/StringBuffer', 'append', '(I)Ljava/lang/StringBuffer;'));
    cb.invoke(0xb6, bc.methodRef('java/lang/StringBuffer', 'toString', '()Ljava/lang/String;'));
    cb.sipush(230);
    cb.bipush(9);
    cb.bipush(24);
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    // Paddle
    cb.aload(1);
    cb.ldc(scInt(bc, 0x3b82f6));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('px', 'I'));
    cb.sipush(268);
    cb.bipush(56);
    cb.bipush(10);
    cb.bipush(5);
    cb.bipush(5);
    cb.invoke(0xb6, gRef('fillRoundRect', '(IIIIII)V'));

    // Ball
    cb.aload(1);
    cb.ldc(scInt(bc, 0xfbbf24));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.aload(0);
    cb.fieldOp(0xb4, f('bx', 'I'));
    cb.aload(0);
    cb.fieldOp(0xb4, f('by', 'I'));
    cb.bipush(10);
    cb.bipush(10);
    cb.iconst(0);
    cb.sipush(360);
    cb.invoke(0xb6, gRef('fillArc', '(IIIIII)V'));

    cb.aload(0);
    cb.fieldOp(0xb4, f('over', 'Z'));
    cb.jump(0x99, 'endP');

    cb.aload(1);
    cb.ldc(scInt(bc, 0xf8fafc));
    cb.invoke(0xb6, gRef('setColor', '(I)V'));
    cb.aload(1);
    cb.ldc(bc.strConst('Rơi bóng! Nhấn OK chơi lại'));
    cb.bipush(120);
    cb.sipush(150);
    cb.bipush(17);
    cb.invoke(0xb6, gRef('drawString', '(Ljava/lang/String;III)V'));

    cb.label('endP');
    cb.op(0xb1);
  });

  const manifest = [
    'Manifest-Version: 1.0',
    'MIDlet-Name: Hứng Bóng',
    'MIDlet-Version: 1.0.0',
    'MIDlet-Vendor: MicroEmu Sample',
    `MIDlet-1: Hứng Bóng, /icon.png, ${MIDLET}`,
    'MicroEdition-Profile: MIDP-2.0',
    'MicroEdition-Configuration: CLDC-1.1',
    '',
  ].join('\r\n');

  const iconBytes = createSampleIconPng('#18181B', '#3B82F6', [
    [0, 0, 0, 0, 0, 0],
    [0, 0, 1, 1, 0, 0],
    [0, 0, 1, 1, 0, 0],
    [0, 0, 0, 0, 0, 0],
    [1, 1, 1, 1, 1, 1],
    [0, 0, 0, 0, 0, 0],
  ]);

  const enc = new TextEncoder();
  const jarBytes = zipSync({
    'META-INF/MANIFEST.MF': enc.encode(manifest),
    'icon.png': iconBytes,
    [`${MIDLET}.class`]: midlet.toBytes(),
    [`${CANVAS}.class`]: bc.toBytes(),
  });

  return { fileName: 'hung-bong.jar', bytes: jarBytes };
}

function scInt(assembler: ClassAssembler, v: number): number {
  return assembler.intConst(v);
}

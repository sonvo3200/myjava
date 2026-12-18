export type ConstantPoolEntry =
  | { tag: 1; value: string }
  | { tag: 3; value: number }
  | { tag: 4; value: number }
  | { tag: 5; value: bigint }
  | { tag: 6; value: number }
  | { tag: 7; nameIndex: number }
  | { tag: 8; stringIndex: number }
  | { tag: 9 | 10 | 11; classIndex: number; nameAndTypeIndex: number }
  | { tag: 12; nameIndex: number; descriptorIndex: number }
  | { tag: 15; referenceKind: number; referenceIndex: number }
  | { tag: 16; descriptorIndex: number }
  | { tag: 18; bootstrapMethodAttrIndex: number; nameAndTypeIndex: number }
  | null;

export interface ExceptionHandler {
  startPc: number;
  endPc: number;
  handlerPc: number;
  catchType: number;
}

export interface CodeAttribute {
  maxStack: number;
  maxLocals: number;
  code: Uint8Array;
  exceptionTable: ExceptionHandler[];
}

export interface ClassFieldInfo {
  accessFlags: number;
  name: string;
  descriptor: string;
  constantValue?: number | bigint | string;
}

export interface ClassMethodInfo {
  accessFlags: number;
  name: string;
  descriptor: string;
  code: CodeAttribute | null;
}

export interface ParsedClassFile {
  minorVersion: number;
  majorVersion: number;
  constantPool: ConstantPoolEntry[];
  accessFlags: number;
  thisClass: string;
  superClass: string;
  interfaces: string[];
  fields: ClassFieldInfo[];
  methods: ClassMethodInfo[];
}

class BinaryReader {
  private view: DataView;
  private bytes: Uint8Array;
  public offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u1(): number {
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  u2(): number {
    const v = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return v;
  }

  u4(): number {
    const v = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }

  i4(): number {
    const v = this.view.getInt32(this.offset, false);
    this.offset += 4;
    return v;
  }

  f4(): number {
    const v = this.view.getFloat32(this.offset, false);
    this.offset += 4;
    return v;
  }

  i8(): bigint {
    const v = this.view.getBigInt64(this.offset, false);
    this.offset += 8;
    return v;
  }

  f8(): number {
    const v = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return v;
  }

  slice(length: number): Uint8Array {
    const s = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return s;
  }

  skip(length: number): void {
    this.offset += length;
  }

  readModifiedUtf8(length: number): string {
    const raw = this.slice(length);
    return new TextDecoder('utf-8').decode(raw);
  }
}

export function getUtf8(cp: ConstantPoolEntry[], index: number): string {
  const entry = cp[index];
  if (entry && entry.tag === 1) {
    return entry.value;
  }
  return '';
}

export function getClassName(cp: ConstantPoolEntry[], index: number): string {
  if (index === 0) return '';
  const entry = cp[index];
  if (entry && entry.tag === 7) {
    return getUtf8(cp, entry.nameIndex);
  }
  return '';
}

export function getNameAndType(
  cp: ConstantPoolEntry[],
  index: number
): { name: string; descriptor: string } {
  const entry = cp[index];
  if (entry && entry.tag === 12) {
    return {
      name: getUtf8(cp, entry.nameIndex),
      descriptor: getUtf8(cp, entry.descriptorIndex),
    };
  }
  return { name: '', descriptor: '' };
}

export function getMemberRef(
  cp: ConstantPoolEntry[],
  index: number
): { className: string; name: string; descriptor: string } {
  const entry = cp[index];
  if (entry && (entry.tag === 9 || entry.tag === 10 || entry.tag === 11)) {
    const className = getClassName(cp, entry.classIndex);
    const nat = getNameAndType(cp, entry.nameAndTypeIndex);
    return { className, ...nat };
  }
  return { className: '', name: '', descriptor: '' };
}

export function parseClassFile(bytes: Uint8Array): ParsedClassFile {
  const r = new BinaryReader(bytes);
  const magic = r.u4();
  if (magic !== 0xcafebabe) {
    throw new Error('Invalid Java class file magic header');
  }

  const minorVersion = r.u2();
  const majorVersion = r.u2();
  const cpCount = r.u2();
  const constantPool: ConstantPoolEntry[] = new Array(cpCount).fill(null);

  for (let i = 1; i < cpCount; i++) {
    const tag = r.u1();
    switch (tag) {
      case 1: {
        const len = r.u2();
        constantPool[i] = { tag: 1, value: r.readModifiedUtf8(len) };
        break;
      }
      case 3:
        constantPool[i] = { tag: 3, value: r.i4() };
        break;
      case 4:
        constantPool[i] = { tag: 4, value: r.f4() };
        break;
      case 5:
        constantPool[i] = { tag: 5, value: r.i8() };
        i++;
        break;
      case 6:
        constantPool[i] = { tag: 6, value: r.f8() };
        i++;
        break;
      case 7:
        constantPool[i] = { tag: 7, nameIndex: r.u2() };
        break;
      case 8:
        constantPool[i] = { tag: 8, stringIndex: r.u2() };
        break;
      case 9:
      case 10:
      case 11:
        constantPool[i] = { tag, classIndex: r.u2(), nameAndTypeIndex: r.u2() };
        break;
      case 12:
        constantPool[i] = { tag: 12, nameIndex: r.u2(), descriptorIndex: r.u2() };
        break;
      case 15:
        constantPool[i] = { tag: 15, referenceKind: r.u1(), referenceIndex: r.u2() };
        break;
      case 16:
        constantPool[i] = { tag: 16, descriptorIndex: r.u2() };
        break;
      case 18:
        constantPool[i] = {
          tag: 18,
          bootstrapMethodAttrIndex: r.u2(),
          nameAndTypeIndex: r.u2(),
        };
        break;
      default:
        throw new Error(`Unsupported constant pool tag: ${tag}`);
    }
  }

  const accessFlags = r.u2();
  const thisClass = getClassName(constantPool, r.u2());
  const superClass = getClassName(constantPool, r.u2());

  const ifaceCount = r.u2();
  const interfaces: string[] = [];
  for (let i = 0; i < ifaceCount; i++) {
    interfaces.push(getClassName(constantPool, r.u2()));
  }

  const fieldCount = r.u2();
  const fields: ClassFieldInfo[] = [];
  for (let i = 0; i < fieldCount; i++) {
    const fFlags = r.u2();
    const fName = getUtf8(constantPool, r.u2());
    const fDesc = getUtf8(constantPool, r.u2());
    const attrCount = r.u2();
    let constantValue: number | bigint | string | undefined;

    for (let a = 0; a < attrCount; a++) {
      const attrName = getUtf8(constantPool, r.u2());
      const attrLen = r.u4();
      if (attrName === 'ConstantValue' && attrLen === 2) {
        const cvIdx = r.u2();
        const entry = constantPool[cvIdx];
        if (entry) {
          if (entry.tag === 3 || entry.tag === 4 || entry.tag === 5 || entry.tag === 6) {
            constantValue = entry.value;
          } else if (entry.tag === 8) {
            constantValue = getUtf8(constantPool, entry.stringIndex);
          }
        }
      } else {
        r.skip(attrLen);
      }
    }

    fields.push({ accessFlags: fFlags, name: fName, descriptor: fDesc, constantValue });
  }

  const methodCount = r.u2();
  const methods: ClassMethodInfo[] = [];
  for (let i = 0; i < methodCount; i++) {
    const mFlags = r.u2();
    const mName = getUtf8(constantPool, r.u2());
    const mDesc = getUtf8(constantPool, r.u2());
    const attrCount = r.u2();
    let code: CodeAttribute | null = null;

    for (let a = 0; a < attrCount; a++) {
      const attrName = getUtf8(constantPool, r.u2());
      const attrLen = r.u4();
      if (attrName === 'Code') {
        const maxStack = r.u2();
        const maxLocals = r.u2();
        const codeLen = r.u4();
        const codeBytes = r.slice(codeLen);
        const exLen = r.u2();
        const exceptionTable: ExceptionHandler[] = [];
        for (let e = 0; e < exLen; e++) {
          exceptionTable.push({
            startPc: r.u2(),
            endPc: r.u2(),
            handlerPc: r.u2(),
            catchType: r.u2(),
          });
        }
        const subAttrCount = r.u2();
        for (let sa = 0; sa < subAttrCount; sa++) {
          r.u2();
          const saLen = r.u4();
          r.skip(saLen);
        }
        code = { maxStack, maxLocals, code: codeBytes, exceptionTable };
      } else {
        r.skip(attrLen);
      }
    }

    methods.push({ accessFlags: mFlags, name: mName, descriptor: mDesc, code });
  }

  return {
    minorVersion,
    majorVersion,
    constantPool,
    accessFlags,
    thisClass,
    superClass,
    interfaces,
    fields,
    methods,
  };
}

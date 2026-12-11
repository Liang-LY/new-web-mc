import type { ModEntry } from './fml.js';

const MOD_DESCRIPTORS = new Set([
  'Lnet/minecraftforge/fml/common/Mod;',
  'Lcpw/mods/fml/common/Mod;',
]);
const MOD_DESCRIPTOR_SUFFIX = '/fml/common/Mod;';
export const MOD_DESCRIPTOR_BUF = Buffer.from(MOD_DESCRIPTOR_SUFFIX, 'utf8');
const MAX_ANNOTATION_DEPTH = 32;

class ClassReader {
  offset: number;
  constructor(private readonly bytes: Buffer, offset = 0, private readonly limit = bytes.length) {
    this.offset = offset;
  }
  private need(size: number) {
    if (!Number.isSafeInteger(size) || size < 0 || this.offset + size > this.limit) throw new Error('Truncated class file');
  }
  u1() { this.need(1); return this.bytes[this.offset++]!; }
  u2() { this.need(2); const value = this.bytes.readUInt16BE(this.offset); this.offset += 2; return value; }
  u4() { this.need(4); const value = this.bytes.readUInt32BE(this.offset); this.offset += 4; return value; }
  skip(size: number) { this.need(size); this.offset += size; }
}

type Constant = { tag: number; text?: string; start?: number; length?: number; index?: number } | null;

function utf8(bytes: Buffer, pool: Constant[], index: number, depth = 0): string {
  if (depth > 8) throw new Error('Invalid constant-pool string');
  const item = pool[index];
  if (item?.tag === 1) {
    if (item.text !== undefined) return item.text;
    if (item.start !== undefined && item.length !== undefined) {
      return (item.text = bytes.toString('utf8', item.start, item.start + item.length));
    }
  }
  if (item?.tag === 8 && item.index !== undefined) return utf8(bytes, pool, item.index, depth + 1);
  throw new Error('Invalid constant-pool string');
}

function readAnnotation(bytes: Buffer, reader: ClassReader, pool: Constant[], depth: number): { descriptor: string; values: Map<string, unknown> } {
  if (depth > MAX_ANNOTATION_DEPTH) throw new Error('Annotation nesting limit exceeded');
  const descriptor = utf8(bytes, pool, reader.u2());
  const pairCount = reader.u2();
  if (pairCount > 4096) throw new Error('Annotation pair limit exceeded');
  const values = new Map<string, unknown>();
  for (let i = 0; i < pairCount; i++) values.set(utf8(bytes, pool, reader.u2()), readElementValue(bytes, reader, pool, depth + 1));
  return { descriptor, values };
}

function readElementValue(bytes: Buffer, reader: ClassReader, pool: Constant[], depth: number): unknown {
  if (depth > MAX_ANNOTATION_DEPTH) throw new Error('Annotation nesting limit exceeded');
  const tag = String.fromCharCode(reader.u1());
  if (tag === 's') return utf8(bytes, pool, reader.u2());
  if ('BCDFIJSZ'.includes(tag) || tag === 'c') { reader.u2(); return undefined; }
  if (tag === 'e') { reader.skip(4); return undefined; }
  if (tag === '@') { readAnnotation(bytes, reader, pool, depth + 1); return undefined; }
  if (tag === '[') {
    const count = reader.u2();
    if (count > 4096) throw new Error('Annotation array limit exceeded');
    for (let i = 0; i < count; i++) readElementValue(bytes, reader, pool, depth + 1);
    return undefined;
  }
  throw new Error(`Unknown annotation element tag ${tag}`);
}

function skipAttributes(reader: ClassReader) {
  const count = reader.u2();
  for (let i = 0; i < count; i++) { reader.u2(); reader.skip(reader.u4()); }
}

function skipMembers(reader: ClassReader) {
  const count = reader.u2();
  for (let i = 0; i < count; i++) { reader.skip(6); skipAttributes(reader); }
}

/** Extract class-level Forge @Mod values from class bytes; no class is loaded or executed. */
export function parseModAnnotationClassFile(bytes: Buffer): ModEntry[] {
  try {
    if (bytes.length < 10 + MOD_DESCRIPTOR_BUF.length) return [];
    const reader = new ClassReader(bytes);
    if (reader.u4() !== 0xcafebabe) return [];
    // Pure ASCII descriptor is byte-identical in JVMS §4.4.7 Modified UTF-8 constant-pool entries; skip 99.95% of classes with zero allocations
    if (!bytes.includes(MOD_DESCRIPTOR_BUF, 8)) return [];
    reader.skip(4);
    const count = reader.u2();
    const pool: Constant[] = new Array(count).fill(null);
    for (let i = 1; i < count; i++) {
      const tag = reader.u1();
      if (tag === 1) {
        const length = reader.u2(), start = reader.offset;
        reader.skip(length);
        pool[i] = { tag, start, length };
      } else if (tag === 3 || tag === 4) { reader.skip(4); pool[i] = { tag }; }
      else if (tag === 5 || tag === 6) { reader.skip(8); pool[i] = { tag }; i++; }
      else if (tag === 7 || tag === 8 || tag === 16 || tag === 19 || tag === 20) pool[i] = { tag, index: reader.u2() };
      else if (tag === 9 || tag === 10 || tag === 11 || tag === 12 || tag === 17 || tag === 18) { reader.skip(4); pool[i] = { tag }; }
      else if (tag === 15) { reader.skip(3); pool[i] = { tag }; }
      else throw new Error(`Unknown constant-pool tag ${tag}`);
    }
    reader.skip(6);
    reader.skip(reader.u2() * 2);
    skipMembers(reader);
    skipMembers(reader);
    const attributeCount = reader.u2();
    const mods: ModEntry[] = [];
    for (let i = 0; i < attributeCount; i++) {
      const name = utf8(bytes, pool, reader.u2()), length = reader.u4(), start = reader.offset, end = start + length;
      if (!Number.isSafeInteger(end) || end > bytes.length) return [];
      if (name === 'RuntimeVisibleAnnotations' || name === 'RuntimeInvisibleAnnotations') {
        const annotations = new ClassReader(bytes, start, end), n = annotations.u2();
        if (n > 4096) return [];
        for (let j = 0; j < n; j++) {
          const annotation = readAnnotation(bytes, annotations, pool, 0);
          if (!MOD_DESCRIPTORS.has(annotation.descriptor)) continue;
          const modid = annotation.values.get('modid'), version = annotation.values.get('version');
          if (typeof modid === 'string' && /^[A-Za-z0-9_.|-]{1,64}$/.test(modid)) {
            mods.push({ modid, version: typeof version === 'string' ? version.slice(0, 256) : '' });
          }
        }
      }
      reader.offset = end;
    }
    return mods;
  } catch {
    return [];
  }
}

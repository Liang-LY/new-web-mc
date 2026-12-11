// Generic compact NBT unwrapper for MCP views (zero mod-specific logic).

export interface SimplifyNbtOptions {
  maxDepth?: number;
  maxKeys?: number;
  maxArray?: number;
  maxText?: number;
}

const DEFAULT_OPTS: Required<SimplifyNbtOptions> = {
  maxDepth: 4,
  maxKeys: 40,
  maxArray: 32,
  maxText: 400,
};

function isTagNode(v: unknown): v is { type: string; value: unknown } {
  return !!v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string' && 'value' in v;
}

function extractChatComponentText(v: unknown, depth = 0): string {
  if (depth > 8 || v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map((x) => extractChatComponentText(x, depth + 1)).join('');
  if (typeof v === 'object') {
    const o = v as { text?: unknown; extra?: unknown[]; translate?: unknown };
    let out = typeof o.text === 'string' ? o.text : typeof o.translate === 'string' ? o.translate : '';
    if (Array.isArray(o.extra)) out += o.extra.map((x) => extractChatComponentText(x, depth + 1)).join('');
    return out;
  }
  return '';
}

function formatReadableString(raw: string, keyHint: string | undefined, maxText: number): string {
  const isTextField = !!keyHint && (/^Text[1-4]$/.test(keyHint) || keyHint === 'pages');
  let s = raw;
  if (isTextField && (raw.startsWith('{') || raw.startsWith('[') || raw.startsWith('"'))) {
    try {
      const parsed = JSON.parse(raw);
      const extracted = extractChatComponentText(parsed);
      if (extracted) s = extracted;
    } catch {
      // Keep plain string (e.g. 1.7.10 sign lines or literal strings)
    }
  }
  return s.length > maxText ? `${s.slice(0, maxText)}…(${s.length}chars)` : s;
}

function unwrapLong(v: unknown): number | string {
  if (typeof v === 'bigint') {
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  }
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number') {
    const big = (BigInt(v[0] | 0) << 32n) | BigInt(v[1] >>> 0);
    return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString();
  }
  if (typeof v === 'number') return v;
  return String(v);
}

function unwrapValue(node: unknown, opts: Required<SimplifyNbtOptions>, depth: number, keyHint?: string): unknown {
  if (node === null || node === undefined) return null;
  if (typeof node === 'bigint') return unwrapLong(node);
  if (typeof node === 'number' || typeof node === 'boolean') return node;
  if (typeof node === 'string') return formatReadableString(node, keyHint, opts.maxText);

  if (isTagNode(node)) {
    const { type, value } = node;
    if (type === 'long') return unwrapLong(value);
    if (type === 'byteArray' || type === 'intArray' || type === 'longArray') {
      const arr = Array.isArray(value) ? value : [];
      const tagLabel = type === 'byteArray' ? 'ByteArray' : type === 'intArray' ? 'IntArray' : 'LongArray';
      if (arr.length > 16) return `<${tagLabel}:${arr.length}>`;
      return arr.map((x) => (type === 'longArray' ? unwrapLong(x) : x));
    }
    if (type === 'list') {
      if (depth >= opts.maxDepth) return '<List:truncated>';
      const listVal = value && typeof value === 'object' && 'value' in (value as object)
        ? (value as { value: unknown[] }).value
        : Array.isArray(value)
          ? value
          : [];
      const slice = listVal.slice(0, opts.maxArray).map((item) => unwrapValue(item, opts, depth + 1, keyHint));
      if (listVal.length > opts.maxArray) slice.push(`<...${listVal.length - opts.maxArray} more>`);
      return slice;
    }
    if (type === 'compound') {
      return unwrapCompound(value as Record<string, unknown>, opts, depth);
    }
    if (type === 'string' && typeof value === 'string') {
      return formatReadableString(value, keyHint, opts.maxText);
    }
    return unwrapValue(value, opts, depth, keyHint);
  }

  if (Array.isArray(node)) {
    if (depth >= opts.maxDepth) return `<Array:${node.length}>`;
    const slice = node.slice(0, opts.maxArray).map((item) => unwrapValue(item, opts, depth + 1, keyHint));
    if (node.length > opts.maxArray) slice.push(`<...${node.length - opts.maxArray} more>`);
    return slice;
  }

  if (typeof node === 'object') {
    return unwrapCompound(node as Record<string, unknown>, opts, depth);
  }
  return String(node);
}

function unwrapCompound(obj: Record<string, unknown> | null | undefined, opts: Required<SimplifyNbtOptions>, depth: number): unknown {
  if (!obj || typeof obj !== 'object') return {};
  if (depth >= opts.maxDepth) return `<Compound:${Object.keys(obj).length}keys>`;
  const out: Record<string, unknown> = {};
  const entries = Object.entries(obj);
  for (const [k, v] of entries.slice(0, opts.maxKeys)) {
    out[k] = unwrapValue(v, opts, depth + 1, k);
  }
  if (entries.length > opts.maxKeys) {
    out['__truncatedKeys'] = entries.length - opts.maxKeys;
  }
  return out;
}

export function simplifyNbt(nbt: unknown, options?: SimplifyNbtOptions): unknown {
  if (nbt === null || nbt === undefined) return null;
  const opts: Required<SimplifyNbtOptions> = { ...DEFAULT_OPTS, ...options };
  return unwrapValue(nbt, opts, 0);
}

export interface NbtTagNode {
  type: string;
  value: unknown;
}

export interface NbtCompoundRoot {
  type: 'compound';
  name: '';
  value: Record<string, NbtTagNode>;
}

function bigIntToLongPair(v: bigint): [number, number] {
  const u = BigInt.asUintN(64, v);
  const hi = Number((u >> 32n) & 0xffffffffn) | 0;
  const lo = Number(u & 0xffffffffn) | 0;
  return [hi, lo];
}

function normalizeLongPair(v: unknown): [number, number] {
  if (typeof v === 'bigint') return bigIntToLongPair(v);
  if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number') {
    return [v[0] | 0, v[1] | 0];
  }
  if (typeof v === 'number' && Number.isFinite(v)) return bigIntToLongPair(BigInt(Math.trunc(v)));
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return bigIntToLongPair(BigInt(v.trim()));
  throw new Error(`非法 NBT long 值: ${String(v)}`);
}

class SnbtParser {
  private i = 0;
  constructor(private readonly src: string) {}

  private skipWs(): void {
    while (this.i < this.src.length && /\s/.test(this.src[this.i]!)) this.i++;
  }

  private peek(): string | undefined {
    this.skipWs();
    return this.src[this.i];
  }

  private expect(ch: string): void {
    this.skipWs();
    if (this.src[this.i] !== ch) {
      throw new Error(`SNBT 语法错误（位置 ${this.i}）：期望 '${ch}'，实际 '${this.src[this.i] ?? 'EOF'}'`);
    }
    this.i++;
  }

  private readQuoted(quote: string): string {
    this.i++; // consume opening quote
    let out = '';
    while (this.i < this.src.length) {
      const ch = this.src[this.i++]!;
      if (ch === '\\') {
        if (this.i >= this.src.length) throw new Error(`SNBT 字符串转义未闭合（位置 ${this.i}）`);
        const esc = this.src[this.i++]!;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else out += esc;
      } else if (ch === quote) {
        return out;
      } else {
        out += ch;
      }
    }
    throw new Error('SNBT 字符串缺少闭合引号');
  }

  private readUnquotedToken(): string {
    const start = this.i;
    while (this.i < this.src.length && /[A-Za-z0-9_.\-+]/.test(this.src[this.i]!)) this.i++;
    if (this.i === start) {
      throw new Error(`SNBT 语法错误（位置 ${this.i}）：意外字符 '${this.src[this.i] ?? 'EOF'}'`);
    }
    return this.src.slice(start, this.i);
  }

  private parseKey(): string {
    const ch = this.peek();
    if (ch === '"' || ch === "'") return this.readQuoted(ch);
    return this.readUnquotedToken();
  }

  private parseScalarToken(tok: string): NbtTagNode {
    if (tok === 'true') return { type: 'byte', value: 1 };
    if (tok === 'false') return { type: 'byte', value: 0 };
    const byteM = /^(-?\d+)[bB]$/.exec(tok);
    if (byteM) {
      const n = Number(byteM[1]);
      if (!Number.isInteger(n) || n < -128 || n > 127) throw new Error(`SNBT byte 越界: ${tok}`);
      return { type: 'byte', value: n };
    }
    const shortM = /^(-?\d+)[sS]$/.exec(tok);
    if (shortM) {
      const n = Number(shortM[1]);
      if (!Number.isInteger(n) || n < -32768 || n > 32767) throw new Error(`SNBT short 越界: ${tok}`);
      return { type: 'short', value: n };
    }
    const longM = /^(-?\d+)[lL]$/.exec(tok);
    if (longM) return { type: 'long', value: bigIntToLongPair(BigInt(longM[1]!)) };
    const floatM = /^(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[fF]$/.exec(tok);
    if (floatM) {
      const n = Number(floatM[1]);
      if (!Number.isFinite(n)) throw new Error(`SNBT float 非法: ${tok}`);
      return { type: 'float', value: n };
    }
    const doubleM = /^(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[dD]$/.exec(tok);
    if (doubleM) {
      const n = Number(doubleM[1]);
      if (!Number.isFinite(n)) throw new Error(`SNBT double 非法: ${tok}`);
      return { type: 'double', value: n };
    }
    if (/^-?\d+$/.test(tok)) {
      const big = BigInt(tok);
      if (big < -2147483648n || big > 2147483647n) {
        return { type: 'long', value: bigIntToLongPair(big) };
      }
      return { type: 'int', value: Number(big) };
    }
    if (/^-?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(tok)) {
      const n = Number(tok);
      if (!Number.isFinite(n)) throw new Error(`SNBT 浮点数非法: ${tok}`);
      return { type: 'double', value: n };
    }
    return { type: 'string', value: tok };
  }

  private parseListOrArray(): NbtTagNode {
    this.expect('[');
    this.skipWs();
    if (this.src[this.i] === ']') {
      this.i++;
      return { type: 'list', value: { type: 'end', value: [] } };
    }
    const prefix = this.src.slice(this.i, this.i + 2);
    if ((prefix === 'B;' || prefix === 'I;' || prefix === 'L;') && this.src[this.i + 1] === ';') {
      const kind = prefix[0]!;
      this.i += 2;
      const items: unknown[] = [];
      while (true) {
        this.skipWs();
        if (this.src[this.i] === ']') { this.i++; break; }
        const scalar = this.parseValue();
        if (kind === 'B') {
          if (scalar.type !== 'byte' && scalar.type !== 'int') throw new Error('SNBT [B;] 数组元素必须是字节整数');
          items.push(scalar.value as number);
        } else if (kind === 'I') {
          if (scalar.type !== 'int' && scalar.type !== 'byte' && scalar.type !== 'short') throw new Error('SNBT [I;] 数组元素必须是整数');
          items.push(scalar.value as number);
        } else {
          if (scalar.type === 'long') items.push(scalar.value);
          else if (scalar.type === 'int' || scalar.type === 'byte' || scalar.type === 'short') items.push(bigIntToLongPair(BigInt(scalar.value as number)));
          else throw new Error('SNBT [L;] 数组元素必须是长整型/整数');
        }
        const next = this.peek();
        if (next === ',') { this.i++; continue; }
        if (next === ']') { this.i++; break; }
        throw new Error(`SNBT 类型数组缺少 ',' 或 ']'（位置 ${this.i}）`);
      }
      return { type: kind === 'B' ? 'byteArray' : kind === 'I' ? 'intArray' : 'longArray', value: items };
    }

    const elems: NbtTagNode[] = [];
    while (true) {
      elems.push(this.parseValue());
      const next = this.peek();
      if (next === ',') {
        this.i++;
        if (this.peek() === ']') { this.i++; break; }
        continue;
      }
      if (next === ']') { this.i++; break; }
      throw new Error(`SNBT 列表缺少 ',' 或 ']'（位置 ${this.i}）`);
    }
    const elemType = elems[0]!.type;
    for (const el of elems) {
      if (el.type !== elemType) {
        throw new Error(`SNBT 列表元素类型不一致：期望 ${elemType}，遇到 ${el.type}`);
      }
    }
    return { type: 'list', value: { type: elemType, value: elems.map((el) => el.value) } };
  }

  private parseValue(): NbtTagNode {
    const ch = this.peek();
    if (ch === '{') return this.parseCompound();
    if (ch === '[') return this.parseListOrArray();
    if (ch === '"' || ch === "'") return { type: 'string', value: this.readQuoted(ch) };
    return this.parseScalarToken(this.readUnquotedToken());
  }

  parseCompound(): { type: 'compound'; value: Record<string, NbtTagNode> } {
    this.expect('{');
    const out: Record<string, NbtTagNode> = {};
    if (this.peek() === '}') {
      this.i++;
      return { type: 'compound', value: out };
    }
    while (true) {
      const key = this.parseKey();
      this.expect(':');
      out[key] = this.parseValue();
      const next = this.peek();
      if (next === ',') {
        this.i++;
        if (this.peek() === '}') { this.i++; break; }
        continue;
      }
      if (next === '}') { this.i++; break; }
      throw new Error(`SNBT Compound 缺少 ',' 或 '}'（位置 ${this.i}）`);
    }
    return { type: 'compound', value: out };
  }

  ensureEof(): void {
    this.skipWs();
    if (this.i < this.src.length) {
      throw new Error(`SNBT 尾部存在多余字符（位置 ${this.i}）：${this.src.slice(this.i, this.i + 20)}`);
    }
  }
}

function normalizeTagNode(node: NbtTagNode): NbtTagNode {
  if (node.type === 'long') return { type: 'long', value: normalizeLongPair(node.value) };
  if (node.type === 'longArray') {
    const arr = Array.isArray(node.value) ? node.value : [];
    return { type: 'longArray', value: arr.map(normalizeLongPair) };
  }
  if (node.type === 'compound') {
    const raw = (node.value && typeof node.value === 'object' ? node.value : {}) as Record<string, unknown>;
    const out: Record<string, NbtTagNode> = {};
    for (const [k, v] of Object.entries(raw)) out[k] = toNbtNode(v);
    return { type: 'compound', value: out };
  }
  if (node.type === 'list') {
    const listObj = node.value && typeof node.value === 'object' && 'type' in (node.value as object) && 'value' in (node.value as object)
      ? (node.value as { type: string; value: unknown[] })
      : null;
    if (listObj) {
      const elemType = listObj.type;
      const items = Array.isArray(listObj.value) ? listObj.value : [];
      if (elemType === 'long') return { type: 'list', value: { type: 'long', value: items.map(normalizeLongPair) } };
      if (elemType === 'compound') {
        return {
          type: 'list',
          value: { type: 'compound', value: items.map((c) => toNbtCompoundMap(c)) },
        };
      }
      return { type: 'list', value: { type: elemType, value: items } };
    }
  }
  return { type: node.type, value: node.value };
}

function toNbtCompoundMap(v: unknown): Record<string, NbtTagNode> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error('NBT compound 必须是键值对象');
  }
  const obj = v as Record<string, unknown>;
  if (isTagNode(obj) && obj.type === 'compound') {
    return normalizeTagNode(obj).value as Record<string, NbtTagNode>;
  }
  const out: Record<string, NbtTagNode> = {};
  for (const [k, val] of Object.entries(obj)) out[k] = toNbtNode(val);
  return out;
}

function toNbtNode(v: unknown): NbtTagNode {
  if (v === null || v === undefined) throw new Error('NBT 字段值不能为 null 或 undefined');
  if (isTagNode(v)) return normalizeTagNode(v);
  if (typeof v === 'boolean') return { type: 'byte', value: v ? 1 : 0 };
  if (typeof v === 'bigint') return { type: 'long', value: bigIntToLongPair(v) };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`NBT 数值不能为 NaN/Infinity: ${v}`);
    if (Number.isInteger(v)) {
      if (v >= -2147483648 && v <= 2147483647) return { type: 'int', value: v };
      return { type: 'long', value: bigIntToLongPair(BigInt(v)) };
    }
    return { type: 'double', value: v };
  }
  if (typeof v === 'string') return { type: 'string', value: v };
  if (Array.isArray(v)) {
    if (v.length === 0) return { type: 'list', value: { type: 'end', value: [] } };
    const elems = v.map(toNbtNode);
    const elemType = elems[0]!.type;
    for (const el of elems) {
      if (el.type !== elemType) throw new Error(`NBT 数组元素类型不一致：期望 ${elemType}，遇到 ${el.type}`);
    }
    return { type: 'list', value: { type: elemType, value: elems.map((el) => el.value) } };
  }
  if (typeof v === 'object') {
    return { type: 'compound', value: toNbtCompoundMap(v) };
  }
  throw new Error(`不支持的 NBT 字段类型: ${typeof v}`);
}

/** Parse an SNBT string or plain JS / prismarine-nbt compound object into a normalized NBT compound root. */
export function parseNbtInput(input: string | Record<string, unknown>): NbtCompoundRoot {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('NBT 字符串不能为空');
    const parser = new SnbtParser(trimmed);
    const root = parser.parseCompound();
    parser.ensureEof();
    return { type: 'compound', name: '', value: root.value };
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return { type: 'compound', name: '', value: toNbtCompoundMap(input) };
  }
  throw new Error('nbt 参数必须是 SNBT 字符串或键值对对象');
}

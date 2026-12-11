// Forge 1.20.1 FML3 Login Plugin handshake (fml:loginwrapper + fml:handshake).
// Implements wire framing & registry snapshot decoding without mod-specific gameplay hacks.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { Reader, Writer, type FmlEvent, type ModEntry } from './fml.js';

const require = createRequire(import.meta.url);
const nbtParser = require('prismarine-nbt');

export const FML3_HOST_SUFFIX = '\0FML3\0';
export const FML3_LOGIN_WRAPPER = 'fml:loginwrapper';
export const FML3_HANDSHAKE_CHANNEL = 'fml:handshake';

export const FML3_S2C_MOD_LIST = 1;
export const FML3_C2S_MOD_LIST_REPLY = 2;
export const FML3_S2C_REGISTRY = 3;
export const FML3_S2C_CONFIG_DATA = 4;
export const FML3_S2C_MOD_DATA = 5;
export const FML3_C2S_ACK = 99;

export function parseFml3PingMods(res: any): ModEntry[] {
  const mods = res?.forgeData?.mods;
  if (!Array.isArray(mods)) return [];
  const out: ModEntry[] = [];
  for (const m of mods) {
    const modid = typeof m?.modId === 'string' ? m.modId : typeof m?.modid === 'string' ? m.modid : '';
    if (!modid) continue;
    const version = typeof m?.modmarker === 'string' ? m.modmarker : typeof m?.version === 'string' ? m.version : '';
    out.push({ modid, version });
  }
  return out;
}

export function hasFml3PingMarker(res: any): boolean {
  return !!res?.forgeData && (res.forgeData.fmlNetworkVersion === 3 || Array.isArray(res.forgeData.mods) || Array.isArray(res.forgeData.channels));
}

export function encodeLoginWrapper(channel: string, payload: Buffer): Buffer {
  const header = new Writer().str(channel).varint(payload.length).buf();
  return Buffer.concat([header, payload]);
}
export const wrapLoginWrapper = encodeLoginWrapper;

export function unwrapLoginWrapper(buf: Buffer): { channel: string; payload: Buffer } {
  const r = new Reader(buf);
  const channel = r.str(32767);
  const len = r.varint();
  r.need(len);
  const payload = buf.subarray(r.o, r.o + len);
  return { channel, payload };
}

function tryReadVarIntByteArray(raw: Buffer): Buffer {
  if (!raw.length) return raw;
  // GZip magic or uncompressed Compound NBT tag byte (10)
  if ((raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) || raw[0] === 0x0a) return raw;
  try {
    const r = new Reader(raw);
    const n = r.varint();
    if (n > 0 && r.o + n === raw.length) return raw.subarray(r.o);
  } catch { /* treat as direct payload */ }
  return raw;
}

const MAX_GZIP_NBT_BYTES = 16 * 1024 * 1024;

export function decodeRegistrySnapshotNbt(raw: Buffer): Map<number, string> {
  const ids = new Map<number, string>();
  if (!raw.length) return ids;
  let bytes = tryReadVarIntByteArray(raw);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = zlib.gunzipSync(bytes, { maxOutputLength: MAX_GZIP_NBT_BYTES });
  }
  const parsed = nbtParser.parseUncompressed(bytes, 'big');
  let list = parsed?.value?.ids?.value?.value ?? parsed?.value?.ids?.value;
  while (list && !Array.isArray(list) && typeof list === 'object' && 'value' in list) list = list.value;
  if (!Array.isArray(list)) return ids;
  for (const item of list) {
    const k = item?.K?.value ?? item?.k?.value;
    const v = item?.V?.value ?? item?.v?.value;
    if (typeof k === 'string' && typeof v === 'number' && Number.isInteger(v) && v >= 0) {
      ids.set(v, k);
    }
  }
  return ids;
}

function normalizeRegistryChannelName(name: string): string {
  if (name === 'minecraft:block') return 'minecraft:blocks';
  if (name === 'minecraft:item') return 'minecraft:items';
  return name;
}

export class Fml3Handshake {
  phase: 'START' | 'MODLIST' | 'REGISTRIES' | 'COMPLETE' | 'ERROR' = 'START';
  registries = new Map<string, Map<number, string>>();
  serverMods: ModEntry[] = [];
  modListHash = '';

  constructor(private localMods: ModEntry[] = []) {}

  handleLoginPluginRequest(channel: string, data: Buffer): { handled: boolean; response?: Buffer; events: FmlEvent[] } {
    if (channel !== FML3_LOGIN_WRAPPER) return { handled: false, events: [] };
    const events: FmlEvent[] = [];
    const { channel: innerChannel, payload } = unwrapLoginWrapper(data);
    if (innerChannel !== FML3_HANDSHAKE_CHANNEL) {
      return { handled: true, response: undefined, events };
    }
    if (!payload.length) {
      const ack = new Writer().varint(FML3_C2S_ACK).buf();
      return { handled: true, response: encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, ack), events };
    }
    const r = new Reader(payload);
    const disc = r.varint();
    if (disc === FML3_S2C_MOD_LIST) {
      const modCount = r.count(8192);
      const mods: string[] = [];
      for (let i = 0; i < modCount; i++) mods.push(r.str(256));
      const chanCount = r.count(8192);
      const channels: [string, string][] = [];
      for (let i = 0; i < chanCount; i++) channels.push([r.str(256), r.str(256)]);
      const regCount = r.count(8192);
      const regNames: string[] = [];
      for (let i = 0; i < regCount; i++) regNames.push(r.str(256));

      this.serverMods = mods.map((m) => {
        const local = this.localMods.find((lm) => lm.modid.toLowerCase() === m.toLowerCase());
        return { modid: m, version: local?.version ?? '' };
      });
      this.modListHash = crypto.createHash('sha256').update([...mods].sort().join('\n')).digest('hex').slice(0, 16);

      const merged = new Set<string>(['minecraft', 'forge', ...mods, ...this.localMods.map((m) => m.modid)]);
      const reply = new Writer().varint(FML3_C2S_MOD_LIST_REPLY).varint(merged.size);
      for (const m of merged) reply.str(m);
      reply.varint(channels.length);
      for (const [ch, ver] of channels) reply.str(ch).str(ver);
      reply.varint(regNames.length);
      for (const rn of regNames) reply.str(rn).str('');

      this.phase = 'MODLIST';
      events.push({ kind: 'state', phase: 'MODLIST' });
      return { handled: true, response: encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, reply.buf()), events };
    }

    if (disc === FML3_S2C_REGISTRY) {
      const rawName = r.str(256);
      const normName = normalizeRegistryChannelName(rawName);
      const hasSnapshot = r.bool();
      if (hasSnapshot && r.remaining() > 0) {
        try {
          const snapBytes = payload.subarray(r.o);
          const ids = decodeRegistrySnapshotNbt(snapBytes);
          const existing = this.registries.get(normName) ?? new Map<number, string>();
          for (const [k, v] of ids) existing.set(k, v);
          this.registries.set(normName, existing);
          events.push({ kind: 'registry', name: normName, ids: existing });
        } catch (e) {
          events.push({ kind: 'error', message: `FML3 注册表 ${rawName} 解析失败: ${(e as Error).message}` });
        }
      }
      this.phase = 'REGISTRIES';
      const ack = new Writer().varint(FML3_C2S_ACK).buf();
      return { handled: true, response: encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, ack), events };
    }

    if (disc === FML3_S2C_CONFIG_DATA || disc === FML3_S2C_MOD_DATA) {
      const ack = new Writer().varint(FML3_C2S_ACK).buf();
      return { handled: true, response: encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, ack), events };
    }

    const ack = new Writer().varint(FML3_C2S_ACK).buf();
    return { handled: true, response: encodeLoginWrapper(FML3_HANDSHAKE_CHANNEL, ack), events };
  }

  markComplete(): FmlEvent[] {
    if (this.phase === 'COMPLETE') return [];
    this.phase = 'COMPLETE';
    return [{ kind: 'done' }];
  }
}

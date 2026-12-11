// Villager trade list (vanilla plugin message "MC|TrList"), same layout in 1.7.10 and 1.12.2 except the trade
// counters: int window id, byte count, then per trade: slot buy, slot sell, bool hasSecondBuy, [slot buy2],
// bool disabled, and only in 1.12.2 int uses, int maxUses. Slots use the version's own slot encoding (1.7.10:
// gzip NBT with a short length; 1.12.2: plain NBT), so they are read with the same protocol definition as the
// connection itself (minecraft-protocol + our 1.7.10 custom packets) - nothing is hand-decoded here.
import { createRequire } from 'node:module';
import type { MinecraftVersion } from '../../shared/types.js';
import { legacyCustomPackets } from '../instance/proto1710.js';
import { fromWire, type InvSlot, type WireSlot } from './slots.js';

const require = createRequire(import.meta.url);
const mc = require('minecraft-protocol');

export interface Trade {
  in1: InvSlot;
  in2: InvSlot;
  out: InvSlot;
  disabled: boolean;
  /** 1.12.2 only (1.7.10 does not send the counters) */
  uses: number | null;
  maxUses: number | null;
}

const MAX_TRADES = 64;
const protos = new Map<MinecraftVersion, { read: (buf: Buffer, at: number, type: string) => { value: unknown; size: number } }>();

function proto(v: MinecraftVersion) {
  let p = protos.get(v);
  if (!p) {
    p = mc.createDeserializer({
      state: mc.states.PLAY, isServer: false, version: v,
      ...(v === '1.7.10' ? { customPackets: legacyCustomPackets } : {}),
    }).proto;
    protos.set(v, p!);
  }
  return p!;
}

/** parse MC|TrList; throws on truncated / malformed data (a wrong trade list is worse than none) */
export function parseTradeList(data: Buffer, v: MinecraftVersion, p = proto(v)): { windowId: number; trades: Trade[] } {
  let at = 0;
  const need = (n: number) => {
    if (at + n > data.length) throw new Error(`交易列表数据截断（位置 ${at}，需要 ${n} 字节，共 ${data.length}）`);
  };
  const slot = (): InvSlot => {
    const r = p.read(data, at, 'slot');
    at += r.size;
    return fromWire(r.value as WireSlot);
  };
  need(5);
  const windowId = data.readInt32BE(0);
  const n = data.readUInt8(4);
  at = 5;
  if (n > MAX_TRADES) throw new Error(`交易数量 ${n} 超出上限 ${MAX_TRADES}`);
  const trades: Trade[] = [];
  for (let i = 0; i < n; i++) {
    const in1 = slot();
    const out = slot();
    need(1);
    const has2 = data.readUInt8(at++) !== 0;
    const in2 = has2 ? slot() : null;
    need(1);
    const disabled = data.readUInt8(at++) !== 0;
    let uses: number | null = null;
    let maxUses: number | null = null;
    if (v !== '1.7.10') {
      need(8);
      uses = data.readInt32BE(at);
      maxUses = data.readInt32BE(at + 4);
      at += 8;
    }
    trades.push({ in1, in2, out, disabled, uses, maxUses });
  }
  return { windowId, trades };
}

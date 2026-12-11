// Forge 1.7.10 FML handshake. Unlike 1.12.2's multiple RegistryData packets, protocol 5
// sends a single ModIdData with \u0001 (block) / \u0002 (item) name prefixes. The format and
// transitions were checked against the unmodified Forge 10.13.4.1614 universal jar bytecode.
import { Reader, Writer, type FmlEvent, type ModEntry } from './fml.js';
import { isNamespacedRegistryName } from '../../shared/registry-name.js';

export class Fml1710Handshake {
  static readonly hostSuffix = '\0FML\0';
  phase = 'START';
  registries = new Map<string, Map<number, string>>();
  serverMods: ModEntry[] = [];
  extendedBlocks = false;
  constructor(private readonly advertisedMods: ModEntry[]) {}

  handle(channel: string, data: Buffer): FmlEvent[] {
    if (channel !== 'FML|HS') return [];
    const out: FmlEvent[] = [];
    const fail = (message: string): FmlEvent[] => { this.phase = 'ERROR'; return [{ kind: 'error', message }]; };
    try {
      const r = new Reader(data);
      const disc = r.i8();
      const ack = (phase: number) => out.push({ kind: 'send', channel, data: new Writer().u8(255).u8(phase).buf() });
      switch (disc) {
        case 0: { // server hello
          if (this.phase !== 'START') return fail(`重复的 1.7.10 ServerHello（${this.phase}）`);
          const protocol = r.u8();
          if (protocol !== 2) return fail(`不支持 FML 1.7.10 协议 ${protocol}`);
          r.i32(); // overridden dimension
          out.push({ kind: 'send', channel: 'REGISTER', data: Buffer.from('FML|HS\0FML\0FML|MP\0FML\0FORGE') });
          out.push({ kind: 'send', channel, data: new Writer().u8(1).u8(2).buf() });
          const w = new Writer().u8(2).varint(this.advertisedMods.length);
          for (const m of this.advertisedMods) w.str(m.modid).str(m.version);
          out.push({ kind: 'send', channel, data: w.buf() });
          this.phase = 'HELLO';
          break;
        }
        case 2: { // server mod list
          if (this.phase !== 'HELLO') return fail(`意外的 1.7.10 ModList（${this.phase}）`);
          const n = r.count(4096);
          this.serverMods = [];
          for (let i = 0; i < n; i++) this.serverMods.push({ modid: r.str(256), version: r.str(256) });
          this.extendedBlocks = this.serverMods.some(m => m.modid === 'neid' && m.version.startsWith('2.1.'));
          ack(2); // WAITINGSERVERDATA
          this.phase = 'WAITINGSERVERDATA';
          break;
        }
        case 3: { // one ModIdData, not the 1.12.2 RegistryData format
          if (this.phase !== 'WAITINGSERVERDATA') return fail(`意外的 1.7.10 ModIdData（${this.phase}）`);
          const n = r.count(40000);
          const blocks = new Map<number, string>(), items = new Map<number, string>();
          const maxBlock = this.extendedBlocks ? 32767 : 4095;
          const maxItem = this.extendedBlocks ? 32767 : 31999;
          for (let i = 0; i < n; i++) {
            const key = r.str(512), id = r.varint();
            if (!Number.isInteger(id) || id < 0 || id > maxItem) return fail(`Forge 注册 ID 越界 ${id}`);
            const prefix = key.charCodeAt(0);
            const name = key.slice(1);
            // Forge 1.7.10 registers namespaced strings, including names like
            // BuildCraft|Factory:pumpBlock and BiblioCraft:Typesetting Machine.
            if (!isNamespacedRegistryName(name)) {
              return fail(`非法 Forge 注册名 ${JSON.stringify(key.slice(0, 80))}`);
            }
            if (prefix === 1 && id <= maxBlock) blocks.set(id, name);
            else if (prefix === 2) items.set(id, name);
            else return fail(`意外的 Forge 注册类别 ${prefix} / ID ${id}`);
          }
          if (r.remaining()) {
            const blockSubs = r.count(40000);
            for (let i = 0; i < blockSubs; i++) r.str(512);
            const itemSubs = r.count(40000);
            for (let i = 0; i < itemSubs; i++) r.str(512);
          }
          this.registries.set('minecraft:blocks', blocks);
          this.registries.set('minecraft:items', items);
          out.push({ kind: 'registry', name: 'minecraft:blocks', ids: blocks }, { kind: 'registry', name: 'minecraft:items', ids: items });
          ack(3); // WAITINGSERVERCOMPLETE
          this.phase = 'WAITINGSERVERCOMPLETE';
          break;
        }
        case -1: { // server ACK
          const phase = r.u8();
          if (phase === 2 && this.phase === 'WAITINGSERVERCOMPLETE') { ack(4); this.phase = 'PENDINGCOMPLETE'; }
          else if (phase === 3 && this.phase === 'PENDINGCOMPLETE') { ack(5); this.phase = 'COMPLETE'; out.push({ kind: 'done' }); }
          else return fail(`意外的 Forge 服务端 ACK ${phase}（${this.phase}）`);
          break;
        }
        case -2: return fail('服务器重置了 1.7.10 FML 握手');
        default: return fail(`未知的 Forge 1.7.10 消息 ${disc}`);
      }
      if (r.remaining()) return fail(`FML|HS 消息剩余 ${r.remaining()} 字节（未识别的格式）`);
      out.push({ kind: 'state', phase: this.phase });
      return out;
    } catch (e) { return fail(`解析 1.7.10 FML 失败: ${(e as Error).message}`); }
  }
}

// Adapter registry & per-instance block/window mod state tracker.
import type { MinecraftVersion, Vec3 } from '../../shared/types.js';
import type {
  ModActionContext,
  ModActionResult,
  ModAdapter,
  ModBlockResolver,
  ModBlockState,
  ModControlDef,
  ModSubBox,
  ModTeContext,
  ModWindowUi,
} from './types.js';

export const FACING_NAMES = ['down', 'up', 'north', 'south', 'west', 'east'] as const;
export const facingNameOf = (id: number): string | undefined => (id >= 0 && id < FACING_NAMES.length ? FACING_NAMES[id] : undefined);

export function posKey(dim: number, pos: Vec3): string {
  return `${dim}:${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export class ModAdapterRegistry {
  private readonly list: ModAdapter[] = [];
  private activeCache = new WeakMap<ReadonlySet<string>, Partial<Record<MinecraftVersion, ModAdapter[]>>>();

  register(adapter: ModAdapter): this {
    if (this.list.some((a) => a.id === adapter.id)) {
      throw new Error(`重复注册 Mod 适配器: ${adapter.id}`);
    }
    this.list.push(adapter);
    this.list.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id));
    this.activeCache = new WeakMap();
    return this;
  }

  all(): readonly ModAdapter[] {
    return this.list;
  }

  activeFor(loadedModIds: ReadonlySet<string>, mcVersion: MinecraftVersion): ModAdapter[] {
    let byVer = this.activeCache.get(loadedModIds);
    if (byVer) {
      const cached = byVer[mcVersion];
      if (cached) return cached;
    }
    const filtered = this.list.filter((a) => {
      if (a.mcVersions?.length && !a.mcVersions.includes(mcVersion)) return false;
      if (a.modIds.length === 0 || a.modIds.includes('*')) return true;
      return a.modIds.some((id) => loadedModIds.has(id.toLowerCase()));
    });
    if (!byVer) {
      byVer = {};
      this.activeCache.set(loadedModIds, byVer);
    }
    byVer[mcVersion] = filtered;
    return filtered;
  }

  resolveName(
    reg: string,
    meta: number,
    tileEntity: { id: string | null; nbt: unknown } | null,
    lang: ReadonlyMap<string, string>,
    loadedModIds: ReadonlySet<string>,
    mcVersion: MinecraftVersion,
    modState?: ModBlockState | null,
  ): { name: string; adapterId: string; langKey?: string; fallbackName?: string } | null {
    const active = this.activeFor(loadedModIds, mcVersion);
    for (const a of active) {
      if (a.resolveBlockName) {
        try {
          const custom = a.resolveBlockName({ reg, meta, tileEntity, lang, modState });
          if (custom) {
            const byMeta = a.metaNames?.[reg]?.[meta];
            return { name: custom, adapterId: a.id, ...(byMeta?.langKey ? { langKey: byMeta.langKey } : {}), ...(byMeta ? { fallbackName: byMeta.fallbackName } : {}) };
          }
        } catch {
          // Safe fallback: ignore faulty custom resolver
        }
      }
      const byMeta = a.metaNames?.[reg]?.[meta];
      if (byMeta) {
        const localized = byMeta.langKey ? lang.get(byMeta.langKey) : undefined;
        return { name: localized || byMeta.fallbackName, adapterId: a.id, ...(byMeta.langKey ? { langKey: byMeta.langKey } : {}), fallbackName: byMeta.fallbackName };
      }
    }
    return null;
  }

  /** Extract target block position from a mod channel packet without trusting decode order. */
  extractPacketPos(
    channel: string,
    data: Buffer,
    loadedModIds: ReadonlySet<string>,
    mcVersion: MinecraftVersion,
  ): { dim?: number; pos: Vec3 } | null {
    for (const a of this.activeFor(loadedModIds, mcVersion)) {
      if (!a.channels.includes(channel) || !a.extractPacketPos) continue;
      try {
        const hit = a.extractPacketPos(channel, data);
        if (hit) return hit;
      } catch {
        // Ignore
      }
    }
    return null;
  }

  knownMetaVariants(reg: string, loadedModIds: ReadonlySet<string>, mcVersion: MinecraftVersion): number[] {
    const active = this.activeFor(loadedModIds, mcVersion);
    const out = new Set<number>();
    for (const a of active) {
      const m = a.metaNames?.[reg];
      if (!m) continue;
      for (const k of Object.keys(m)) {
        const n = Number(k);
        if (Number.isInteger(n) && n >= 0) out.add(n);
      }
    }
    return [...out].sort((a, b) => a - b);
  }

  subBoxesFor(
    reg: string,
    meta: number,
    loadedModIds: ReadonlySet<string>,
    mcVersion: MinecraftVersion,
    state?: ModBlockState | null,
  ): ModSubBox[] | null {
    const active = this.activeFor(loadedModIds, mcVersion);
    for (const a of active) {
      if (!a.subBoxes) continue;
      try {
        const boxes = a.subBoxes(reg, meta, state);
        if (boxes?.length) return boxes;
      } catch {
        // Ignore
      }
    }
    return null;
  }

  decodeTileEntity(
    ctx: ModTeContext,
    te: { id: string | null; nbt: unknown; updatedAt?: number } | null,
    loadedModIds: ReadonlySet<string>,
  ): ModBlockState | null {
    if (!te) return null;
    const active = this.activeFor(loadedModIds, ctx.mcVersion);
    for (const a of active) {
      if (!a.decodeTileEntity) continue;
      try {
        const st = a.decodeTileEntity(ctx, te);
        if (st) {
          st.updatedAt = te.updatedAt ?? 0;
          return st;
        }
      } catch {
        // Ignore malformed NBT
      }
    }
    return null;
  }
}

const MAX_TRACKED_TILES = 1024;
const AIR_REGS = new Set(['air', 'minecraft:air', 'cave_air', 'minecraft:cave_air', 'void_air', 'minecraft:void_air']);

export class ModStateTracker {
  private readonly states = new Map<string, ModBlockState>();
  private readonly byChunk = new Map<string, Set<string>>();
  private readonly keyChunk = new Map<string, string>();

  constructor(readonly registry: ModAdapterRegistry) {}

  private indexKey(key: string, dim: number, pos: Vec3): void {
    const ck = `${dim}:${Math.floor(pos.x) >> 4},${Math.floor(pos.z) >> 4}`;
    const prevCk = this.keyChunk.get(key);
    if (prevCk === ck) return;
    if (prevCk !== undefined) this.unindexKey(key);
    this.keyChunk.set(key, ck);
    let s = this.byChunk.get(ck);
    if (!s) {
      s = new Set();
      this.byChunk.set(ck, s);
    }
    s.add(key);
  }

  private unindexKey(key: string): void {
    const ck = this.keyChunk.get(key);
    if (ck === undefined) return;
    this.keyChunk.delete(key);
    const s = this.byChunk.get(ck);
    if (s) {
      s.delete(key);
      if (s.size === 0) this.byChunk.delete(ck);
    }
  }

  clear(): void {
    this.states.clear();
    this.byChunk.clear();
    this.keyChunk.clear();
  }

  delete(dim: number, pos: Vec3): void {
    const k = posKey(dim, pos);
    this.states.delete(k);
    this.unindexKey(k);
  }

  deleteChunk(dim: number, cx: number, cz: number): void {
    const ck = `${dim}:${cx},${cz}`;
    const s = this.byChunk.get(ck);
    if (!s) return;
    for (const k of s) {
      this.states.delete(k);
      this.keyChunk.delete(k);
    }
    this.byChunk.delete(ck);
  }

  size(): number {
    return this.states.size;
  }

  hasChunkStates(dim: number, cx: number, cz: number): boolean {
    return this.states.size > 0 && this.byChunk.has(`${dim}:${cx},${cz}`);
  }

  hasBlockStateAt(dim: number, x: number, y: number, z: number): boolean {
    return this.states.size > 0 && this.states.has(`${dim}:${x},${y},${z}`);
  }

  onChannel(
    channel: string,
    data: Buffer,
    ctx: { dim: number; mcVersion: MinecraftVersion; world: ModBlockResolver; loadedModIds: ReadonlySet<string> },
  ): ModBlockState | null {
    const active = this.registry.activeFor(ctx.loadedModIds, ctx.mcVersion);
    for (const a of active) {
      if (!a.channels.includes(channel) || !a.decodeChannel) continue;
      try {
        const decoded = a.decodeChannel(ctx, channel, data);
        if (!decoded) continue;
        const key = posKey(decoded.dim, decoded.pos);
        const prev = this.states.get(key);
        const merged: ModBlockState = prev && prev.adapterId === decoded.adapterId && (prev.kind ?? null) === (decoded.kind ?? null)
          ? {
              ...prev,
              ...decoded,
              tanks: decoded.tanks ?? prev.tanks,
              extra: decoded.extra || prev.extra ? { ...(prev.extra ?? {}), ...(decoded.extra ?? {}) } : undefined,
            }
          : decoded;
        if (this.states.has(key)) this.states.delete(key);
        this.states.set(key, merged);
        this.indexKey(key, decoded.dim, decoded.pos);
        if (this.states.size > MAX_TRACKED_TILES) {
          const oldest = this.states.keys().next().value;
          if (oldest !== undefined) {
            this.states.delete(oldest);
            this.unindexKey(oldest);
          }
        }
        return merged;
      } catch {
        // Never allow malformed mod packet to disrupt client connection
      }
    }
    return null;
  }

  /** Merge cached channel state (e.g. MEK) with live TileEntity NBT decoding (e.g. TE5/Botania/Generic). */
  getBlockState(
    ctx: ModTeContext,
    te: { id: string | null; nbt: unknown; updatedAt?: number } | null,
    loadedModIds: ReadonlySet<string>,
  ): ModBlockState | null {
    if (AIR_REGS.has(ctx.reg)) return null;
    const cached = this.states.get(posKey(ctx.dim, ctx.pos)) ?? null;
    const teState = this.registry.decodeTileEntity(ctx, te, loadedModIds);
    if (!cached) return teState;
    const regNs = ctx.reg.split(':')[0]?.toLowerCase() ?? '';
    const active = this.registry.activeFor(loadedModIds, ctx.mcVersion);
    const cachedAdapter = active.find((a) => a.id === cached.adapterId);
    const cachedOwnsReg = Boolean(
      cachedAdapter && (cachedAdapter.modIds.includes('*') || cachedAdapter.modIds.some((id) => id.toLowerCase() === regNs)),
    );
    if (!cachedOwnsReg) return teState;
    if (!teState) return cached;
    if (teState.adapterId === cached.adapterId || teState.adapterId === 'generic') {
      return {
        ...teState,
        ...cached,
        updatedAt: Math.max(teState.updatedAt, cached.updatedAt),
        tanks: cached.tanks ?? teState.tanks,
        extra: cached.extra || teState.extra ? { ...(teState.extra ?? {}), ...(cached.extra ?? {}) } : undefined,
      };
    }
    return teState;
  }

  getControls(ctx: ModActionContext, loadedModIds: ReadonlySet<string>): { adapterId: string; controls: ModControlDef[] }[] {
    const active = this.registry.activeFor(loadedModIds, ctx.mcVersion);
    const out: { adapterId: string; controls: ModControlDef[] }[] = [];
    for (const a of active) {
      if (!a.controls) continue;
      try {
        const list = a.controls(ctx);
        if (list.length) out.push({ adapterId: a.id, controls: list });
      } catch {
        // Ignore
      }
    }
    return out;
  }

  getWindowUi(ctx: ModActionContext, loadedModIds: ReadonlySet<string>): ModWindowUi | null {
    const ctrls = this.getControls(ctx, loadedModIds);
    const active = this.registry.activeFor(loadedModIds, ctx.mcVersion);
    const regNs = ctx.reg ? ctx.reg.split(':')[0]?.toLowerCase() : undefined;
    const ownerAdapter = regNs
      ? (active.find((a) => a.modIds.some((id) => id.toLowerCase() === regNs))
        ?? active.find((a) => a.modIds.some((id) => regNs.startsWith(id.toLowerCase()))))
      : undefined;
    const primary = ownerAdapter?.id ?? ctx.modState?.adapterId ?? ctrls[0]?.adapterId;
    const roles: Record<number, string> = {};
    const lowToHigh = [...active].reverse().filter((a) => a !== ownerAdapter);
    if (ownerAdapter) lowToHigh.push(ownerAdapter);
    for (const a of lowToHigh) {
      if (a.slotRoles) {
        try {
          const r = a.slotRoles(ctx);
          if (r) Object.assign(roles, r);
        } catch {
          // Ignore
        }
      }
    }
    const hints: string[] = [];
    const highToLow = ownerAdapter ? [ownerAdapter, ...active.filter((a) => a !== ownerAdapter)] : active;
    for (const a of highToLow) {
      if (a.windowHints) {
        try {
          const h = a.windowHints(ctx);
          if (h?.length) for (const msg of h) if (!hints.includes(msg)) hints.push(msg);
        } catch {
          // Ignore
        }
      }
    }
    if (!primary && !ctx.modState && !Object.keys(roles).length && !hints.length) return null;
    const ownerCtrls = ctrls.filter((c) => c.adapterId === ownerAdapter?.id).flatMap((c) => c.controls);
    const otherCtrls = ctrls.filter((c) => c.adapterId !== ownerAdapter?.id).flatMap((c) => c.controls);
    const flatControls = [...ownerCtrls, ...otherCtrls];
    return {
      adapterId: primary ?? 'generic',
      ...(hints.length ? { hints } : {}),
      ...(ctx.modState ? { state: ctx.modState } : {}),
      ...(Object.keys(roles).length ? { containerSlotRoles: roles } : {}),
      controls: flatControls,
    };
  }

  encodeControl(
    ctx: ModActionContext,
    loadedModIds: ReadonlySet<string>,
    adapterId: string | undefined,
    control: string,
    params: Record<string, unknown>,
  ): { adapterId: string; action: ModActionResult } {
    const active = this.registry.activeFor(loadedModIds, ctx.mcVersion);
    const candidates = adapterId ? active.filter((a) => a.id === adapterId) : active;
    if (adapterId && !candidates.length) {
      throw new Error(`模组适配器「${adapterId}」未安装或未在当前版本激活`);
    }
    for (const a of candidates) {
      if (!a.encodeAction) continue;
      const res = a.encodeAction(ctx, control, params);
      if (res) return { adapterId: a.id, action: res };
    }
    throw new Error(`找不到适用的模组控制动作「${control}」（reg=${ctx.reg ?? 'unknown'}）`);
  }
}

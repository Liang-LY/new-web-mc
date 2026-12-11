import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { EquipLibrary, PlayerModel, SkinLibrary, type ArmorLook, type Equipment } from './playerModel';
import { disposeMobGeoCache, MobModel, MobTextures } from './mobModels';
import { world } from '../state/world';
import { skyColor } from './sky';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import type { EntityView, ItemStack, PlayerView, Target } from '../../shared/types';
import { ATLAS_W, ATLAS_H, buildAtlasPixels } from './detailAtlas';
import { SnapshotInterpolator } from './interp';
import {
  FlightTapTracker, GAME_KEYS, HotbarWheelTracker, SprintTracker, moveState, freeCamSpeed,
  shouldGuardUnload, keyCodeOf, nextF5, playerView, thirdPersonDist, clampViewPitch,
  stepHotbarSlot, type CamView,
} from './controls';

const REACH = 4.5;
const REACH_PAD_SQ = (REACH + 1) * (REACH + 1);
const MAX_IDLE_ITEM_ICONS = 256;
const NEIGHBOUR_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
const RAY_PASS_REGS = new Set([
  'air', 'cave_air', 'void_air',
  'minecraft:air', 'minecraft:cave_air', 'minecraft:void_air',
  'water', 'flowing_water', 'bubble_column', 'lava', 'flowing_lava',
  'minecraft:water', 'minecraft:flowing_water', 'minecraft:bubble_column', 'minecraft:lava', 'minecraft:flowing_lava',
]);

export interface PerfStats {
  fps: number;
  frameMsP95: number;
  longTasks: number;
  longTaskMs: number;
  drawCalls: number;
  triangles: number;
  meshQueue: number;
  chunkMeshes: number;
  meshMsAvg: number;
  pixelRatio: number;
  gpuMsEstimate: number;
  heapMB: number;
}
declare global { interface Window { __perf?: PerfStats; __mcDebug?: Record<string, unknown> & {
  chunkGeometry?: (cx: number, cz: number) => { vertices: number; indices: number } | null;
} } }

function writeDirFromYawPitch(out: THREE.Vector3, yaw: number, pitch: number): THREE.Vector3 {
  const y = (yaw * Math.PI) / 180, p = (pitch * Math.PI) / 180;
  const cp = Math.cos(p);
  return out.set(-Math.sin(y) * cp, -Math.sin(p), Math.cos(y) * cp);
}

function dirFromYawPitch(yaw: number, pitch: number) {
  return writeDirFromYawPitch(new THREE.Vector3(), yaw, pitch);
}

/** Voxel DDA raycast on the browser mirror. Stops at unloaded chunks (never "sees through" unknown). */
export function raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number) {
  let x = Math.floor(origin.x), y = Math.floor(origin.y), z = Math.floor(origin.z);
  const sx = Math.sign(dir.x), sy = Math.sign(dir.y), sz = Math.sign(dir.z);
  const tdx = Math.abs(1 / dir.x), tdy = Math.abs(1 / dir.y), tdz = Math.abs(1 / dir.z);
  let tx = sx ? (sx > 0 ? x + 1 - origin.x : origin.x - x) * tdx : Infinity;
  let ty = sy ? (sy > 0 ? y + 1 - origin.y : origin.y - y) * tdy : Infinity;
  let tz = sz ? (sz > 0 ? z + 1 - origin.z : origin.z - z) * tdz : Infinity;
  let face: [number, number, number] = [0, 0, 0];
  let t = 0;
  for (let i = 0; i < 256 && t <= maxDist; i++) {
    const st = world.get(x, y, z);
    if (st === undefined) return null;
    if (st !== 0) {
      const inf = world.info.get(st);
      if (!inf || !RAY_PASS_REGS.has(inf.reg)) {
        return { x, y, z, face, dist: t, state: st, point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t } };
      }
    }
    if (tx < ty && tx < tz) { x += sx; t = tx; tx += tdx; face = [-sx, 0, 0]; }
    else if (ty < tz) { y += sy; t = ty; ty += tdy; face = [0, -sy, 0]; }
    else { z += sz; t = tz; tz += tdz; face = [0, 0, -sz]; }
  }
  return null;
}

/** Reference-counted + bounded idle LRU cache for dropped item icon textures and shared SpriteMaterials. */
export class ItemIconLibrary {
  private entries = new Map<string, { tex: THREE.Texture; mat: THREE.SpriteMaterial; refs: number }>();
  private failed = new Set<string>();
  private idleCount = 0;

  constructor(
    private onFail?: (url: string) => void,
    private loadTex: (url: string, onLoad: (t: THREE.Texture) => void, onError: () => void) => THREE.Texture = (u, ok, err) =>
      new THREE.TextureLoader().load(u, ok, undefined, err),
  ) {}

  hasFailed(url: string): boolean {
    return this.failed.has(url);
  }

  acquire(url: string): THREE.SpriteMaterial | null {
    if (this.failed.has(url)) return null;
    const existing = this.entries.get(url);
    if (existing) {
      if (existing.refs === 0) this.idleCount--;
      existing.refs++;
      return existing.mat;
    }
    this.evictIdleIfNeeded(MAX_IDLE_ITEM_ICONS - 1);
    let syncFailed = false;
    let entry: { tex: THREE.Texture; mat: THREE.SpriteMaterial; refs: number } | null = null;
    const tex = this.loadTex(
      url,
      (loaded) => {
        if (!entry || this.entries.get(url) !== entry) {
          loaded.dispose();
        }
      },
      () => {
        if (!entry) {
          syncFailed = true;
          return;
        }
        if (this.entries.get(url) !== entry) return;
        this.failed.add(url);
        if (entry.refs === 0) {
          this.entries.delete(url);
          this.idleCount--;
          entry.mat.dispose();
          entry.tex.dispose();
        }
        this.onFail?.(url);
      },
    );
    if (syncFailed) {
      this.failed.add(url);
      tex.dispose();
      this.onFail?.(url);
      return null;
    }
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({ map: tex, alphaTest: 0.1, transparent: true });
    entry = { tex, mat, refs: 1 };
    this.entries.set(url, entry);
    return mat;
  }

  release(url: string) {
    const e = this.entries.get(url);
    if (!e || e.refs <= 0) return;
    e.refs--;
    if (e.refs === 0) {
      this.entries.delete(url);
      if (this.failed.has(url)) {
        e.mat.dispose();
        e.tex.dispose();
        return;
      }
      // Move to MRU tail of insertion-ordered Map
      this.entries.set(url, e);
      this.idleCount++;
      this.evictIdleIfNeeded(MAX_IDLE_ITEM_ICONS);
    }
  }

  private evictIdleIfNeeded(limit: number) {
    if (this.idleCount <= limit) return;
    for (const [k, v] of this.entries) {
      if (v.refs === 0) {
        this.entries.delete(k);
        this.idleCount--;
        v.mat.dispose();
        v.tex.dispose();
        if (this.idleCount <= limit) break;
      }
    }
  }

  clear() {
    for (const v of this.entries.values()) {
      v.mat.dispose();
      v.tex.dispose();
    }
    this.entries.clear();
    this.failed.clear();
    this.idleCount = 0;
  }
}

export interface EntityReconcileContext {
  scene: THREE.Scene;
  boxGeo: THREE.BufferGeometry;
  entityMats: Record<EntityView['kind'], THREE.Material>;
  entityMeshes: Map<number, THREE.Mesh>;
  otherPlayers: Map<number, { model: PlayerModel; pos: THREE.Vector3; e: EntityView; skin?: string }>;
  mobModels: Map<number, { model: MobModel; pos: THREE.Vector3; e: EntityView }>;
  itemSprites: Map<number, { sprite: THREE.Sprite; url: string; e: EntityView }>;
  skins: SkinLibrary;
  equipLib: EquipLibrary;
  mobTex: MobTextures;
  iconLib: ItemIconLibrary;
  getIconsBase: () => string | undefined;
  applySkin: (model: PlayerModel, prev: string | undefined, next: string | undefined, slim: boolean) => void;
  syncOtherPlayerEquip: (o: { model: PlayerModel; e: EntityView }) => void;
}

export function reconcileEntityDelta(
  ctx: EntityReconcileContext,
  upsert: Iterable<EntityView>,
  remove: Iterable<number>,
) {
  const dropBox = (id: number) => {
    const m = ctx.entityMeshes.get(id);
    if (m) { ctx.scene.remove(m); ctx.entityMeshes.delete(id); }
  };
  const dropPlayer = (id: number) => {
    const o = ctx.otherPlayers.get(id);
    if (o) { o.model.dispose(ctx.equipLib); ctx.skins.release(o.skin); ctx.otherPlayers.delete(id); }
  };
  const dropMob = (id: number) => {
    const o = ctx.mobModels.get(id);
    if (o) { o.model.dispose(); ctx.mobModels.delete(id); }
  };
  const dropSprite = (id: number) => {
    const o = ctx.itemSprites.get(id);
    if (o) { ctx.scene.remove(o.sprite); ctx.iconLib.release(o.url); ctx.itemSprites.delete(id); }
  };

  for (const id of remove) {
    dropBox(id);
    dropPlayer(id);
    dropMob(id);
    dropSprite(id);
  }

  const iconsBase = ctx.getIconsBase();
  for (const e of upsert) {
    if (e.kind === 'player') {
      dropMob(e.id);
      dropSprite(e.id);
      dropBox(e.id);
      let o = ctx.otherPlayers.get(e.id);
      if (o) {
        o.e = e;
        ctx.applySkin(o.model, o.skin, e.skin, !!e.slim);
        o.skin = e.skin;
      } else {
        const model = new PlayerModel(ctx.skins.acquire(e.skin), !!e.slim);
        ctx.scene.add(model.group);
        o = { model, pos: new THREE.Vector3(e.pos.x, e.pos.y, e.pos.z), e, skin: e.skin };
        ctx.otherPlayers.set(e.id, o);
      }
      ctx.syncOtherPlayerEquip(o);
      continue;
    }
    if (e.kind === 'mob' && MobModel.usable(e.type, ctx.mobTex, e.mob)) {
      dropPlayer(e.id);
      dropSprite(e.id);
      dropBox(e.id);
      let o = ctx.mobModels.get(e.id);
      if (o && o.e.type !== e.type) {
        dropMob(e.id);
        o = undefined;
      }
      if (o) {
        o.e = e;
        o.model.setLook(e.mob ?? {});
      } else {
        const fallback = new THREE.Mesh(ctx.boxGeo, ctx.entityMats.mob);
        fallback.scale.set(0.6, 1.8, 0.6);
        fallback.position.y = 0.9;
        const model = new MobModel(e.type, ctx.mobTex, e.mob ?? {}, fallback);
        ctx.scene.add(model.group);
        ctx.mobModels.set(e.id, { model, pos: new THREE.Vector3(e.pos.x, e.pos.y, e.pos.z), e });
      }
      continue;
    }
    const url = e.kind === 'item' && e.item?.icon && iconsBase ? `${iconsBase}&k=${encodeURIComponent(e.item.icon)}` : '';
    if (url && !ctx.iconLib.hasFailed(url)) {
      dropPlayer(e.id);
      dropMob(e.id);
      dropBox(e.id);
      let o = ctx.itemSprites.get(e.id);
      if (!o || o.url !== url) {
        if (o) { ctx.scene.remove(o.sprite); ctx.iconLib.release(o.url); ctx.itemSprites.delete(e.id); }
        const mat = ctx.iconLib.acquire(url);
        if (mat) {
          const sp = new THREE.Sprite(mat);
          sp.scale.set(0.45, 0.45, 1);
          o = { sprite: sp, url, e };
          ctx.scene.add(o.sprite);
          ctx.itemSprites.set(e.id, o);
          continue;
        }
      } else {
        o.e = e;
        continue;
      }
    }
    dropPlayer(e.id);
    dropMob(e.id);
    dropSprite(e.id);
    const wantMat = ctx.entityMats[e.kind];
    let m = ctx.entityMeshes.get(e.id);
    if (!m) {
      m = new THREE.Mesh(ctx.boxGeo, wantMat);
      ctx.entityMeshes.set(e.id, m);
      ctx.scene.add(m);
    } else if (m.material !== wantMat) {
      m.material = wantMat;
    }
    if (e.kind === 'item') m.scale.set(0.3, 0.3, 0.3);
    else m.scale.set(0.6, 1.8, 0.6);
    m.position.set(e.pos.x, e.pos.y + m.scale.y / 2, e.pos.z);
  }
}

/** World origin of a column whose worker geometry and bounding spheres use local X/Z. */
export function createChunkGroup(cx: number, cz: number) {
  const group = new THREE.Group();
  group.position.set(cx * 16, 0, cz * 16);
  group.updateMatrix();
  group.matrixAutoUpdate = false;
  return group;
}

export function World3D() {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mount = mountRef.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    const settings = () => useStore.getState().settings;
    let pixelRatio = settings().renderMode === 'locked' ? Math.min(window.devicePixelRatio, 1.5) : 1;
    renderer.setPixelRatio(pixelRatio);
    let skyDim = world.dimension;
    renderer.setClearColor(skyColor(skyDim));
    mount.appendChild(renderer.domElement);
    renderer.domElement.tabIndex = 0;
    renderer.domElement.dataset.testid = 'world-canvas';
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(skyColor(skyDim), 40, 110);
    const camera = new THREE.PerspectiveCamera(75, 1, 0.05, 400);
    // procedural detail atlas (substitute look, no Minecraft assets): multiplied with the vertex colours
    const detailTex = new THREE.DataTexture(buildAtlasPixels(), ATLAS_W, ATLAS_H, THREE.RGBAFormat);
    detailTex.magFilter = THREE.NearestFilter;
    detailTex.minFilter = THREE.NearestMipmapLinearFilter;
    detailTex.generateMipmaps = true;
    detailTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    detailTex.colorSpace = THREE.NoColorSpace;
    detailTex.needsUpdate = true;
    const matSolid = new THREE.MeshBasicMaterial({ vertexColors: true, map: detailTex });
    const matFluid = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, map: detailTex });
    // real block textures imported by the user (resource atlas from the backend); vertex colour = shade x AO
    const matTex = new THREE.MeshBasicMaterial({ vertexColors: true, alphaTest: 0.5 });
    // the same atlas, blended: stained glass, ice, nether portal (partly transparent pixels would be cut into holes)
    const matGlass = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, alphaTest: 0.02, side: THREE.DoubleSide });
    let atlasTex: THREE.Texture | null = null;
    let atlasUrl = ''; // the URL identifies the image exactly (version + content hash)
    let disposed = false;

    // ---------------- chunk meshes
    const worker = new Worker(new URL('./mesher.worker.ts', import.meta.url), { type: 'module' });
    const meshes = new Map<string, THREE.Group>();
    (window.__mcDebug ??= {}).chunkGeometry = (cx, cz) => {
      const group = meshes.get(`${cx},${cz}`);
      if (!group) return null;
      let vertices = 0, indices = 0;
      for (const child of group.children) if (child instanceof THREE.Mesh) {
        vertices += child.geometry.getAttribute('position').count;
        indices += child.geometry.getIndex()?.count ?? 0;
      }
      return { vertices, indices };
    };
    const dirty = new Map<string, { cx: number; cz: number; at: number }>();
    const inflight = new Map<string, number>();
    const results: any[] = [];
    let gen = 0;
    let meshMsSum = 0, meshCount = 0;
    const disposeGroup = (g: THREE.Group) => { g.traverse((o) => { if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose(); }); scene.remove(g); };
    const addDirty = (cx: number, cz: number, now: number) => {
      const k = `${cx},${cz}`;
      if (!dirty.has(k)) dirty.set(k, { cx, cz, at: now });
    };
    const addDirtyKey = (k: string, now: number) => {
      if (dirty.has(k)) return;
      const comma = k.indexOf(',');
      dirty.set(k, { cx: Number(k.slice(0, comma)), cz: Number(k.slice(comma + 1)), at: now });
    };
    const markAllDirty = () => {
      const now = performance.now();
      for (const k of world.chunks.keys()) addDirtyKey(k, now);
    };
    const markColumns = (keys: string[]) => {
      const now = performance.now();
      for (const key of keys) if (world.chunks.has(key)) addDirtyKey(key, now);
    };
    const hasAllNeighbours = (cx: number, cz: number) =>
      NEIGHBOUR_DIRS.every(([dx, dz]) => world.chunks.has(`${cx + dx},${cz + dz}`));

    worker.onmessage = (ev) => { if (ev.data.t === 'mesh') results.push(ev.data); };
    const buildGeom = (b: { pos: Float32Array; col: Uint8Array; uv: Float32Array; idx: Uint16Array | Uint32Array; sphere?: [number, number, number, number] | null }, mat: THREE.Material, size: number) => {
      if (!b.idx.length) return null;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(b.pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(b.col, size, true));
      g.setAttribute('uv', new THREE.BufferAttribute(b.uv, 2));
      g.setIndex(new THREE.BufferAttribute(b.idx, 1));
      if (b.sphere) g.boundingSphere = new THREE.Sphere(new THREE.Vector3(b.sphere[0], b.sphere[1], b.sphere[2]), b.sphere[3]);
      else g.computeBoundingSphere();
      const m = new THREE.Mesh(g, mat);
      m.matrixAutoUpdate = false;
      return m;
    };
    const applyResult = (r: any) => {
      if (inflight.get(r.key) !== r.gen) return; // stale
      inflight.delete(r.key);
      const old = meshes.get(r.key);
      if (old) { disposeGroup(old); meshes.delete(r.key); }
      meshMsSum += r.ms; meshCount++;
      if (r.empty || !world.chunks.has(r.key)) return;
      const grp = createChunkGroup(r.cx, r.cz);
      const s = buildGeom(r.solid, matSolid, 4); if (s) grp.add(s);
      const f = buildGeom(r.fluid, matFluid, 4); if (f) { f.renderOrder = 2; grp.add(f); }
      const t = r.tex ? buildGeom(r.tex, matTex, 4) : null; if (t) grp.add(t);
      const gl = r.glass ? buildGeom(r.glass, matGlass, 4) : null; if (gl) { gl.renderOrder = 3; grp.add(gl); }
      scene.add(grp);
      meshes.set(r.key, grp);
    };
    // Single-pass O(D) top-(3 - inflight) chunk selection without sorting or string splitting
    const pumpMeshing = (now: number) => {
      const slots = 3 - inflight.size;
      if (!dirty.size || slots <= 0) return;
      const p = world.player?.pos;
      const pcx = p ? Math.floor(p.x) >> 4 : 0;
      const pcz = p ? Math.floor(p.z) >> 4 : 0;
      for (let pickIdx = 0; pickIdx < slots; pickIdx++) {
        let bestKey: string | null = null;
        let bestEntry: { cx: number; cz: number; at: number } | null = null;
        let bestScore = Infinity;
        for (const [k, entry] of dirty) {
          if (inflight.has(k)) continue;
          let score = p ? Math.max(Math.abs(entry.cx - pcx), Math.abs(entry.cz - pcz)) : 0;
          // Brief (~40ms) coalesce window while streaming neighbours arrive so interior chunks aren't meshed 5x
          if (now - entry.at < 40 && !hasAllNeighbours(entry.cx, entry.cz)) score += 1000;
          if (score < bestScore) {
            bestScore = score;
            bestKey = k;
            bestEntry = entry;
          }
        }
        if (!bestKey || !bestEntry) break;
        dirty.delete(bestKey);
        const g = ++gen;
        inflight.set(bestKey, g);
        worker.postMessage({ t: 'mesh', key: bestKey, cx: bestEntry.cx, cz: bestEntry.cz, gen: g });
      }
    };
    const playerInterp = new SnapshotInterpolator();
    let fallbackSimMs = 0;
    const pushPlayerSnapshot = (pv: PlayerView | null) => {
      if (!pv) {
        playerInterp.reset();
        fallbackSimMs = 0;
        return;
      }
      const simMs = typeof pv.physTick === 'number' ? pv.physTick * 50 : (fallbackSimMs += 50);
      playerInterp.push(simMs, pv.pos);
    };
    const offWorld = world.on((e) => {
      switch (e.t) {
        case 'reset':
          playerInterp.reset();
          fallbackSimMs = 0;
          for (const g of meshes.values()) disposeGroup(g);
          meshes.clear(); dirty.clear(); inflight.clear(); results.length = 0;
          worker.postMessage({ t: 'reset', clearInfo: e.clearInfo, minY: world.minY, worldHeight: world.worldHeight, isFlattened: world.isFlattened });
          for (const m of entityMeshes.values()) scene.remove(m);
          entityMeshes.clear();
          for (const o of otherPlayers.values()) { o.model.dispose(equipLib); skins.release(o.skin); }
          otherPlayers.clear();
          clearMobsAndItems();
          break;
        case 'blockinfo':
          worker.postMessage({ t: 'info', states: e.states });
          if (e.changed) {
            if (e.changedStates.length > 0 && e.changedStates.length <= 16) {
              const now = performance.now();
              for (const key of world.columnsWithStates(e.changedStates)) addDirtyKey(key, now);
            } else {
              markAllDirty();
            }
          }
          break;
        case 'chunk': {
          const col = world.chunks.get(`${e.x},${e.z}`)!;
          // Structured clone copies col once into the worker without detaching world.chunks (needed by main-thread raycast)
          worker.postMessage({ t: 'chunk', key: `${e.x},${e.z}`, sections: col });
          markColumns(e.chunks);
          break;
        }
        case 'unload': {
          const k = `${e.x},${e.z}`;
          worker.postMessage({ t: 'unload', key: k });
          const g = meshes.get(k); if (g) { disposeGroup(g); meshes.delete(k); }
          dirty.delete(k); inflight.delete(k);
          markColumns(e.chunks);
          break;
        }
        case 'blocks': {
          worker.postMessage({ t: 'blocks', changes: e.changes });
          markColumns(e.chunks);
          break;
        }
        case 'entities':
          applyEntityDelta(e.upsert, e.remove);
          break;
      }
    });
    if (world.player) pushPlayerSnapshot(world.player);
    const offPlayer = world.onPlayer(() => pushPlayerSnapshot(world.player));
    // resource atlas: while a new one loads the worker draws fallback colours (tile indices refer to the new image)
    const loadAtlas = (a: { version: number; cols: number; rows: number; url: string } | undefined) => {
      // compare the URL, not the version number: after a backend restart an open page must reload the image
      if ((a?.url ?? '') === atlasUrl) return;
      atlasUrl = a?.url ?? '';
      worker.postMessage({ t: 'atlas', atlas: null });
      markAllDirty();
      if (!a) { matTex.map = null; matTex.needsUpdate = true; matGlass.map = null; matGlass.needsUpdate = true; atlasTex?.dispose(); atlasTex = null; return; }
      const want = a.url;
      new THREE.TextureLoader().load(a.url, (tx) => {
        if (disposed || want !== atlasUrl) { tx.dispose(); return; }
        tx.magFilter = THREE.NearestFilter;
        tx.minFilter = THREE.NearestFilter; // no mipmaps: they would bleed neighbouring tiles
        tx.generateMipmaps = false;
        tx.flipY = false;
        tx.colorSpace = THREE.SRGBColorSpace;
        tx.needsUpdate = true;
        atlasTex?.dispose();
        atlasTex = tx;
        matTex.map = tx;
        matTex.needsUpdate = true;
        matGlass.map = tx;
        matGlass.needsUpdate = true;
        worker.postMessage({ t: 'atlas', atlas: { cols: a.cols, rows: a.rows } });
        markAllDirty();
        (window.__mcDebug ??= {}).atlas = { version: a.version, url: want, cols: a.cols, rows: a.rows, w: tx.image?.width, h: tx.image?.height };
      }, undefined, () => { if (!disposed && want === atlasUrl) useStore.getState().toast('error', '材质图集加载失败：暂用平均色显示'); });
    };
    loadAtlas(useStore.getState().resources?.atlas);
    // replay current state (component remount)
    worker.postMessage({ t: 'reset', clearInfo: true, minY: world.minY, worldHeight: world.worldHeight, isFlattened: world.isFlattened });
    worker.postMessage({ t: 'info', states: Object.fromEntries(world.info) });
    {
      const now = performance.now();
      for (const [k, col] of world.chunks) { worker.postMessage({ t: 'chunk', key: k, sections: col }); addDirtyKey(k, now); }
    }

    // ---------------- entities, player, highlights, targets
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const entityMats = { mob: new THREE.MeshBasicMaterial({ color: 0x3a8f3a }), player: new THREE.MeshBasicMaterial({ color: 0x3050c0 }), item: new THREE.MeshBasicMaterial({ color: 0xf0d040 }), object: new THREE.MeshBasicMaterial({ color: 0x999999 }) };
    const entityMeshes = new Map<number, THREE.Mesh>();
    const skins = new SkinLibrary();
    const equipLib = new EquipLibrary();
    let guiTexSet = new Set<string>(useStore.getState().resources?.gui?.textures ?? []);
    let selfEquipDirty = true;
    /** held item (main hand) + worn armor (head, chest, legs, feet) -> texture URLs of the current resources */
    const equipmentOf = (held: ItemStack | null | undefined, armor: (ItemStack | null | undefined)[]): Equipment | null => {
      const r = useStore.getState().resources;
      const icons = r?.icons?.base, guiBase = r?.gui?.base;
      const look = (it: ItemStack | null | undefined): ArmorLook | null =>
        it?.armor && guiBase && guiTexSet.has(it.armor.tex)
          ? { url: `${guiBase}&t=${encodeURIComponent(it.armor.tex)}`, layer: it.armor.layer, ...(it.armor.tint !== undefined ? { tint: it.armor.tint } : {}) } : null;
      const eq: Equipment = { held: held?.icon && icons ? `${icons}&k=${encodeURIComponent(held.icon)}` : null, armor: [look(armor[0]), look(armor[1]), look(armor[2]), look(armor[3])] };
      return eq.held || eq.armor.some(Boolean) ? eq : null;
    };
    skins.base.setSkin(useStore.getState().resources?.skin ?? '');
    const selfModel = new PlayerModel(skins.base);
    let selfSkin: { id?: string; slim: boolean } = { slim: false };
    selfModel.group.visible = false;
    scene.add(selfModel.group);
    const otherPlayers = new Map<number, { model: PlayerModel; pos: THREE.Vector3; e: EntityView; skin?: string }>();
    /** re-skin a model when the skin id / arm width changed */
    const applySkin = (model: PlayerModel, prev: string | undefined, next: string | undefined, slim: boolean) => {
      if (prev === next && model.slim === slim) return;
      const mats = skins.acquire(next);
      skins.release(prev);
      model.setAppearance(mats, slim);
    };
    const syncOtherPlayerEquip = (o: { model: PlayerModel; e: EntityView }) => {
      const q = o.e.equipment; // 0 main hand, 1 off hand, 2 feet, 3 legs, 4 chest, 5 head
      o.model.setEquipment(q ? equipmentOf(q[0], [q[5], q[4], q[3], q[2]]) : null, equipLib);
    };
    const highlight = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1.004, 1.004, 1.004)), new THREE.LineBasicMaterial({ color: 0x000000 }));
    highlight.visible = false;
    scene.add(highlight);
    const targetGroup = new THREE.Group();
    scene.add(targetGroup);
    const rebuildTargets = (list: Target[] | undefined) => {
      targetGroup.children.slice().forEach((c) => {
        targetGroup.remove(c);
        const m = c as THREE.Mesh;
        m.geometry?.dispose();
        (Array.isArray(m.material) ? m.material : m.material ? [m.material] : []).forEach((x) => x.dispose());
      });
      for (const t of list ?? []) {
        if (t.dimension !== world.dimension) continue;
        const color = t.kind === 'machine' ? 0xff6030 : t.kind === 'container' ? 0xffd040 : t.kind === 'area' ? 0x40c0ff : 0x60ff90;
        if (t.pos) {
          const l = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1.08, 1.08, 1.08)), new THREE.LineBasicMaterial({ color }));
          l.position.set(t.pos.x + 0.5, t.pos.y + 0.5, t.pos.z + 0.5);
          l.updateMatrix(); l.matrixAutoUpdate = false;
          targetGroup.add(l);
        }
        if (t.min && t.max) {
          const sx = t.max.x - t.min.x + 1, sy = t.max.y - t.min.y + 1, sz = t.max.z - t.min.z + 1;
          const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.12, depthWrite: false }));
          m.position.set(t.min.x + sx / 2, t.min.y + sy / 2, t.min.z + sz / 2);
          m.updateMatrix(); m.matrixAutoUpdate = false;
          targetGroup.add(m);
        }
        if (t.points?.length) {
          const g = new THREE.BufferGeometry().setFromPoints(t.points.map((p) => new THREE.Vector3(p.x + 0.5, p.y + 0.1, p.z + 0.5)));
          const ln = new THREE.Line(g, new THREE.LineBasicMaterial({ color }));
          ln.matrixAutoUpdate = false;
          targetGroup.add(ln);
        }
      }
    };
    let lastTargets: Target[] | undefined;
    const mobTex = new MobTextures();
    const mobModels = new Map<number, { model: MobModel; pos: THREE.Vector3; e: EntityView }>();
    const itemSprites = new Map<number, { sprite: THREE.Sprite; url: string; e: EntityView }>();
    const iconLib = new ItemIconLibrary((failedUrl) => {
      if (disposed) return;
      const affected: EntityView[] = [];
      for (const [id, o] of itemSprites) {
        if (o.url === failedUrl) {
          scene.remove(o.sprite);
          iconLib.release(o.url);
          itemSprites.delete(id);
          const cur = world.entities.get(id);
          if (cur) affected.push(cur);
        }
      }
      if (affected.length) applyEntityDelta(affected, []);
    });
    function clearMobsAndItems() {
      for (const o of mobModels.values()) o.model.dispose();
      mobModels.clear();
      for (const o of itemSprites.values()) { scene.remove(o.sprite); iconLib.release(o.url); }
      itemSprites.clear();
    }
    const entityCtx: EntityReconcileContext = {
      scene,
      boxGeo,
      entityMats,
      entityMeshes,
      otherPlayers,
      mobModels,
      itemSprites,
      skins,
      equipLib,
      mobTex,
      iconLib,
      getIconsBase: () => useStore.getState().resources?.icons?.base,
      applySkin,
      syncOtherPlayerEquip,
    };
    /** O(delta) entity upsert/remove driven directly by WorldMirror events (zero 20Hz full-map scans) */
    function applyEntityDelta(upsert: Iterable<EntityView>, remove: Iterable<number>) {
      reconcileEntityDelta(entityCtx, upsert, remove);
    }
    /** resources changed: new texture list / icon URLs -> models and sprites are made again */
    const syncMobTex = () => {
      const g = useStore.getState().resources?.gui;
      guiTexSet = new Set(g?.textures ?? []);
      selfEquipDirty = true;
      for (const o of otherPlayers.values()) syncOtherPlayerEquip(o);
      if (mobTex.set(g?.base ?? '', g?.textures ?? [])) {
        clearMobsAndItems();
        iconLib.clear();
        applyEntityDelta(world.entities.values(), []);
      } else {
        // Icon base URL may still have updated even if GUI texture count stayed identical
        applyEntityDelta(world.entities.values(), []);
      }
    };
    syncMobTex();

    // ---------------- camera + input
    const look = { yaw: 0, pitch: 0, local: false };
    let lookSeqSeen = -1;
    const free = { pos: new THREE.Vector3(0, 80, 0), yaw: 0, pitch: 45 };
    const eye = new THREE.Vector3();
    let lastCamMode: CamView = 'first';
    const keys = new Set<string>();
    const sprint = new SprintTracker();
    const flightTap = new FlightTapTracker();
    const hotbarWheel = new HotbarWheelTracker();
    let localHotbar: { slot: number; token: number } | null = null;
    let lastSentState = '';
    const isOwner = () => { const s = useStore.getState(); const i = s.selected ? s.instances[s.selected] : null; return !!i && i.controlOwner === ws.clientId; };
    const uiBlocked = () => { const s = useStore.getState(); return s.invOpen || !!s.pick || !!s.chatOpen; };
    const selectHotbar = (slot: number) => {
      const s = useStore.getState();
      if (!s.selected || !isOwner()) return;
      const next = stepHotbarSlot(slot, 0);
      const cur = localHotbar ? localHotbar.slot : (s.inventory?.heldSlot ?? 0);
      if (next === cur) return;
      const token = (localHotbar?.token ?? 0) + 1;
      localHotbar = { slot: next, token };
      if (s.inventory) useStore.setState({ inventory: { ...s.inventory, heldSlot: next } });
      ws.req({ type: 'input.action', instanceId: s.selected, action: 'hotbar', slot: next })
        .catch((er) => s.toast('error', er.message))
        .finally(() => { if (localHotbar?.token === token) localHotbar = null; });
    };
    const sendState = (force = false) => {
      const s = useStore.getState();
      if (!s.worldView || !s.selected || !isOwner() || !playerView(s.camMode)) return;
      const active = !uiBlocked();
      const st = { ...moveState(keys, active, sprint.latched), yaw: look.yaw, pitch: look.pitch };
      const sig = JSON.stringify(st);
      if (sig === lastSentState && !force) return;
      lastSentState = sig;
      lastInputInst = s.selected;
      ws.send({ type: 'input.state', instanceId: s.selected, state: st, lookSeq: Math.max(0, lookSeqSeen) });
    };
    /** instance that last received key state from this tab — released explicitly even after camera/instance/owner changes */
    let lastInputInst: string | null = null;
    const releaseAll = () => {
      cancelLeftGesture(false);
      keys.clear();
      sprint.reset();
      flightTap.reset();
      hotbarWheel.reset();
      lastSentState = '';
      if (lastInputInst) {
        const idle = { forward: false, back: false, left: false, right: false, jump: false, sneak: false, sprint: false, yaw: look.yaw, pitch: look.pitch };
        ws.send({ type: 'input.state', instanceId: lastInputInst, state: idle, lookSeq: 0 }); // releasing keys never changes the look
        lastInputInst = null;
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], .modal'))) return;
      const s = useStore.getState();
      const code = keyCodeOf(e);
      if (!s.worldView || !code || uiBlocked()) return;
      if (code === 'Escape') { releaseAll(); return; }
      // F5 cycles the character views like vanilla (first -> behind -> in front); V switches to / from the free camera
      if (code === 'F5') { e.preventDefault(); useStore.setState({ camMode: s.camMode === 'free' ? 'first' : nextF5(s.camMode) }); releaseAll(); return; }
      if (code === 'KeyV') { useStore.setState({ camMode: s.camMode === 'free' ? 'first' : 'free' }); releaseAll(); return; }
      if (/^Digit[1-9]$/.test(code) && isOwner() && s.selected) { selectHotbar(Number(code.slice(5)) - 1); return; }
      if (!GAME_KEYS.includes(code)) return;
      e.preventDefault();
      const now = performance.now();
      sprint.down(code, now, e.repeat);
      if (flightTap.down(code, now, e.repeat) && isOwner() && playerView(s.camMode) && s.selected && world.player?.allowFlying) {
        ws.send({ type: 'input.action', instanceId: s.selected, action: 'toggle_flight' });
      }
      keys.add(code);
      sendState();
    };
    const onKeyUp = (e: KeyboardEvent) => { const code = keyCodeOf(e); if (!code) return; const now = performance.now(); sprint.up(code, now); flightTap.up(code, now); keys.delete(code); sendState(); };
    // ask before closing/reloading while playing (manual control or free camera); the backend keeps running regardless
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!shouldGuardUnload({ owner: isOwner(), camMode: useStore.getState().camMode })) return;
      e.preventDefault();
      e.returnValue = '';
    };
    const onBlur = () => releaseAll();
    const onVis = () => { if (document.hidden) releaseAll(); };
    let lookSendAt = 0;
    const onMouseMove = (e: MouseEvent) => {
      if (document.pointerLockElement !== renderer.domElement) { mouse.x = e.offsetX; mouse.y = e.offsetY; return; }
      const s = useStore.getState();
      if (s.camMode === 'free') {
        free.yaw += e.movementX * 0.15; free.pitch = clampViewPitch(free.pitch + e.movementY * 0.15);
        return;
      }
      if (!isOwner() || uiBlocked()) return;
      look.yaw += e.movementX * 0.15;
      look.pitch = clampViewPitch(look.pitch + e.movementY * 0.15);
      look.local = true;
      const now = performance.now();
      if (now - lookSendAt > 33 && s.selected) { lookSendAt = now; ws.send({ type: 'input.look', instanceId: s.selected, yaw: look.yaw, pitch: look.pitch, lookSeq: Math.max(0, lookSeqSeen) }); }
    };
    const mouse = { x: 0, y: 0 };
    let hit: ReturnType<typeof raycast> = null;
    let hitEntity: number | null = null;
    const hitFaceAndCursor = (h: NonNullable<typeof hit>) => {
      const [fx, fy, fz] = h.face;
      const face = fy < 0 ? 0 : fy > 0 ? 1 : fz < 0 ? 2 : fz > 0 ? 3 : fx < 0 ? 4 : 5;
      const f01 = (v: number) => Math.max(0, Math.min(1, v));
      const cursor = h.point ? { x: f01(h.point.x - h.x), y: f01(h.point.y - h.y), z: f01(h.point.z - h.z) } : undefined;
      return { face, cursor };
    };
    const HOLD_DIG_MS = 220;
    let leftHoldTimer: ReturnType<typeof setTimeout> | null = null;
    let leftTapPending: { id: string; block: { x: number; y: number; z: number }; face: number; cursor?: { x: number; y: number; z: number } } | null = null;
    let leftDiggingInst: string | null = null;
    const cancelLeftGesture = (fireTap: boolean) => {
      if (leftHoldTimer !== null) {
        clearTimeout(leftHoldTimer);
        leftHoldTimer = null;
      }
      const tap = leftTapPending;
      leftTapPending = null;
      if (fireTap && tap) {
        ws.req({ type: 'input.action', instanceId: tap.id, action: 'tap_block', block: tap.block, face: tap.face, cursor: tap.cursor })
          .catch((er) => useStore.getState().toast('error', `轻敲：${er.message}`));
      }
      if (leftDiggingInst) {
        const digId = leftDiggingInst;
        leftDiggingInst = null;
        ws.send({ type: 'input.action', instanceId: digId, action: 'dig_stop' });
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      const s = useStore.getState();
      renderer.domElement.focus();
      if (s.pick?.kind === 'block') {
        // pick via mouse position (no pointer lock)
        const r = rayFromMouse();
        if (r) { s.pick.cb({ x: r.x, y: r.y, z: r.z }); }
        return;
      }
      if (document.pointerLockElement !== renderer.domElement) {
        if (s.camMode === 'free' || isOwner()) {
          // the browser may refuse (window not focused, too soon after leaving the lock): the next click tries again
          const req = renderer.domElement.requestPointerLock?.() as unknown as Promise<void> | undefined;
          if (req && typeof req.catch === 'function') req.catch(() => {});
        }
        return;
      }
      if (!playerView(s.camMode) || !isOwner() || uiBlocked() || !s.selected) return;
      const id = s.selected;
      if (e.button === 0) {
        cancelLeftGesture(false);
        if (hitEntity !== null) ws.req({ type: 'input.action', instanceId: id, action: 'attack', entityId: hitEntity }).catch((er) => s.toast('error', er.message));
        else if (hit) {
          const { face, cursor } = hitFaceAndCursor(hit);
          const block = { x: hit.x, y: hit.y, z: hit.z };
          leftTapPending = { id, block, face, cursor };
          leftHoldTimer = setTimeout(() => {
            leftHoldTimer = null;
            leftTapPending = null;
            leftDiggingInst = id;
            ws.req({ type: 'input.action', instanceId: id, action: 'dig_start', block, face, cursor }, 30000)
              .finally(() => { if (leftDiggingInst === id) leftDiggingInst = null; })
              .catch((er) => useStore.getState().toast('error', `挖掘：${er.message}`));
          }, HOLD_DIG_MS);
          leftHoldTimer.unref?.();
        }
        else ws.send({ type: 'input.action', instanceId: id, action: 'swing' });
      } else if (e.button === 2) {
        // like the vanilla client an entity under the crosshair (closer than any block) is used first - villager
        // trading, animals, minecarts. Other players / bots do not take the click: several bots often share one spot,
        // and right-clicking a player does nothing in vanilla anyway.
        const target = hitEntity !== null ? world.entities.get(hitEntity) : undefined;
        if (target && target.kind !== 'player') { ws.req({ type: 'input.action', instanceId: id, action: 'use_entity', entityId: target.id }).catch((er) => s.toast('error', `右键：${er.message}`)); return; }
        if (!hit) { ws.req({ type: 'input.action', instanceId: id, action: 'use_item' }).catch(() => undefined); return; }
        // like the vanilla client: one "use block" packet with the clicked face and hit point; the server decides
        // (open the block's GUI - vanilla or mod - or place the held item). A window it opens is shown by the store.
        const { face, cursor } = hitFaceAndCursor(hit);
        ws.req({ type: 'input.action', instanceId: id, action: 'use_block', block: { x: hit.x, y: hit.y, z: hit.z }, face, cursor }).catch((er) => s.toast('error', `右键：${er.message}`));
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 0) cancelLeftGesture(true);
    };
    const onContext = (e: Event) => e.preventDefault();
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const s = useStore.getState();
      if (!s.worldView || !s.selected || !isOwner() || !playerView(s.camMode) || uiBlocked()) return;
      if (document.pointerLockElement !== renderer.domElement) {
        const t = e.target;
        if (t !== renderer.domElement && !(t instanceof Element && t.closest('.hotbar'))) return;
      }
      e.preventDefault();
      const step = hotbarWheel.step(e.deltaY, e.deltaMode, performance.now());
      if (step === 0) return;
      const cur = localHotbar ? localHotbar.slot : (s.inventory?.heldSlot ?? 0);
      selectHotbar(stepHotbarSlot(cur, step));
    };
    const pickNdc = new THREE.Vector2();
    const pickRc = new THREE.Raycaster();
    const rayFromMouse = () => {
      const rect = renderer.domElement.getBoundingClientRect();
      pickNdc.set((mouse.x / rect.width) * 2 - 1, -(mouse.y / rect.height) * 2 + 1);
      pickRc.setFromCamera(pickNdc, camera);
      return raycast(pickRc.ray.origin, pickRc.ray.direction, 120);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('blur', onBlur);
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('visibilitychange', onVis);
    renderer.domElement.addEventListener('mousemove', onMouseMove);
    const onLockedMouseMove = (e: MouseEvent) => {
      if (document.pointerLockElement === renderer.domElement && e.target !== renderer.domElement) onMouseMove(e);
    };
    document.addEventListener('mousemove', onLockedMouseMove);
    renderer.domElement.addEventListener('mousedown', onMouseDown);
    renderer.domElement.addEventListener('contextmenu', onContext);
    const onLockChange = () => { if (document.pointerLockElement !== renderer.domElement) releaseAll(); };
    document.addEventListener('pointerlockchange', onLockChange);
    // store changes: release keys when UI opens / ownership lost / instance switched
    const unsub = useStore.subscribe((s, p) => {
      if (s.worldView !== p.worldView || s.invOpen !== p.invOpen || s.selected !== p.selected || s.camMode !== p.camMode || !!s.pick !== !!p.pick || !!s.chatOpen !== !!p.chatOpen) { releaseAll(); if (!s.worldView || s.invOpen || s.pick || s.chatOpen) document.exitPointerLock?.(); }
      if (s.selected !== p.selected) { look.local = false; playerInterp.reset(); fallbackSimMs = 0; hotbarWheel.reset(); localHotbar = null; selfEquipDirty = true; }
      if (s.inventory !== p.inventory || s.camMode !== p.camMode) selfEquipDirty = true;
      if (s.camMode === 'free' && p.camMode !== 'free') {
        // Ensure outer-rim chunks rebuild any unloaded-side walls that were skipped while in player view
        const now = performance.now();
        for (const k of world.chunks.keys()) {
          const comma = k.indexOf(',');
          const cx = Number(k.slice(0, comma)), cz = Number(k.slice(comma + 1));
          if (!hasAllNeighbours(cx, cz)) addDirty(cx, cz, now);
        }
      }
      if (s.targets !== p.targets || s.selected !== p.selected) { lastTargets = s.selected ? s.targets[s.selected] : undefined; rebuildTargets(lastTargets); }
      if (s.resources !== p.resources) { loadAtlas(s.resources?.atlas); skins.base.setSkin(s.resources?.skin ?? ''); syncMobTex(); }
      if (s.settings.renderMode !== p.settings.renderMode) {
        pixelRatio = s.settings.renderMode === 'locked' ? Math.min(window.devicePixelRatio, 1.5) : 1;
        if (s.settings.renderMode === 'locked') delete document.documentElement.dataset.lowGpu;
        needsResize = true;
      }
    });
    rebuildTargets(useStore.getState().selected ? useStore.getState().targets[useStore.getState().selected!] : undefined);

    // ---------------- resize / perf (size changes applied cleanly BEFORE render so WebGL backbuffer never flashes blank)
    let curW = 0, curH = 0, curPR = pixelRatio, needsResize = true;
    let lastViewDist = -1;
    const applyResizeIfNeeded = () => {
      const w = mount.clientWidth, h = mount.clientHeight;
      if (!needsResize && w === curW && h === curH && pixelRatio === curPR) return;
      needsResize = false;
      curW = w; curH = h; curPR = pixelRatio;
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = w + 'px';
      renderer.domElement.style.height = h + 'px';
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(() => { needsResize = true; });
    ro.observe(mount);
    applyResizeIfNeeded();
    let longTasks = 0, longTaskMs = 0;
    let po: PerformanceObserver | null = null;
    try { po = new PerformanceObserver((l) => { for (const e of l.getEntries()) { longTasks++; longTaskMs += e.duration; } }); po.observe({ entryTypes: ['longtask'] }); } catch { /* unsupported */ }
    const frameTimes: number[] = [];
    const fpsWindow: number[] = [];
    let lastT = performance.now();
    let lastAdjust = performance.now();
    let lastPerfAt = 0;
    let lowFpsStreak = 0, highFpsStreak = 0;
    let raf = 0;
    const interp = new THREE.Vector3();
    const tmpV = new THREE.Vector3();
    const tmpDir = new THREE.Vector3();
    const tmpBack = new THREE.Vector3();
    const tmpRight = new THREE.Vector3();
    const tmpTarget = new THREE.Vector3();
    const tmpRay = new THREE.Ray();
    const tmpBox = new THREE.Box3();
    const tmpHit = new THREE.Vector3();

    const frame = () => {
      raf = requestAnimationFrame(frame);
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastT) / 1000);
      frameTimes.push(now - lastT);
      if (frameTimes.length > 240) frameTimes.shift();
      fpsWindow.push(now);
      while (fpsWindow.length && now - fpsWindow[0]! >= 1000) fpsWindow.shift();
      lastT = now;
      // mesh results: bounded per frame to avoid GPU upload spikes
      for (let i = 0; i < 4 && results.length; i++) applyResult(results.shift());
      pumpMeshing(now);
      const s = useStore.getState();
      const p = world.player;
      if (world.dimension !== skyDim) { // dimension change: sky + fog colour of the new dimension
        skyDim = world.dimension;
        renderer.setClearColor(skyColor(skyDim));
        (scene.fog as THREE.Fog).color.setHex(skyColor(skyDim));
      }
      if (s.settings.viewDistance !== lastViewDist) {
        lastViewDist = s.settings.viewDistance;
        const d = lastViewDist * 16;
        camera.far = d + 48;
        (scene.fog as THREE.Fog).near = d * 0.6;
        (scene.fog as THREE.Fog).far = d + 16;
        camera.updateProjectionMatrix();
      }
      // zero-extrapolation snapshot interpolation of 20Hz backend positions
      if (p) {
        const sampled = playerInterp.sample(dt * 1000);
        if (sampled) interp.set(sampled.x, sampled.y, sampled.z);
        else interp.set(p.pos.x, p.pos.y, p.pos.z);
        // server look wins when not steering locally, and ALWAYS after a server teleport/correction (lookSeq changed)
        if (!look.local || !isOwner() || (p.lookSeq ?? 0) !== lookSeqSeen) { look.yaw = p.yaw; look.pitch = clampViewPitch(p.pitch); lookSeqSeen = p.lookSeq ?? 0; }
      }
      selfModel.group.visible = s.camMode !== 'first' && !!p;
      if (p && (p.skin !== selfSkin.id || !!p.slim !== selfSkin.slim)) { applySkin(selfModel, selfSkin.id, p.skin, !!p.slim); selfSkin = { id: p.skin, slim: !!p.slim }; }
      if (selfModel.group.visible) {
        if (selfEquipDirty) {
          selfEquipDirty = false;
          const inv = s.inventory?.player;
          const sl = inv?.synced ? inv.slots : null;
          selfModel.setEquipment(sl ? equipmentOf(sl[36 + (s.inventory?.heldSlot ?? 0)], [sl[5], sl[6], sl[7], sl[8]]) : null, equipLib);
        }
        selfModel.update(interp, look.yaw, look.pitch, dt);
      }
      // other players: smooth the 20 Hz entity updates, animate from the smoothed movement
      for (const o of otherPlayers.values()) {
        tmpV.set(o.e.pos.x, o.e.pos.y, o.e.pos.z);
        if (o.pos.distanceToSquared(tmpV) > 64) o.pos.copy(tmpV); // teleported
        else o.pos.lerp(tmpV, Math.min(1, dt * 15));
        o.model.update(o.pos, o.e.headYaw ?? o.e.yaw ?? 0, o.e.pitch ?? 0, dt, !!o.e.sneaking);
      }
      // mobs: same smoothing; dropped items bob like in the game
      for (const o of mobModels.values()) {
        tmpV.set(o.e.pos.x, o.e.pos.y, o.e.pos.z);
        if (o.pos.distanceToSquared(tmpV) > 64) o.pos.copy(tmpV);
        else o.pos.lerp(tmpV, Math.min(1, dt * 12));
        o.model.update(o.pos, o.e.yaw ?? 0, o.e.headYaw ?? o.e.yaw ?? 0, o.e.pitch ?? 0, dt);
      }
      for (const o of itemSprites.values()) o.sprite.position.set(o.e.pos.x, o.e.pos.y + 0.3 + Math.sin(now / 500 + o.e.id) * 0.06, o.e.pos.z);
      if (s.camMode === 'free' && lastCamMode !== 'free' && p) {
        // seed the free camera behind/above the player, facing the same way (overview for picking)
        writeDirFromYawPitch(tmpBack, look.yaw, 0).multiplyScalar(-7);
        free.pos.set(interp.x + tmpBack.x, interp.y + 1.62 + 9, interp.z + tmpBack.z);
        free.yaw = look.yaw; free.pitch = 45;
      }
      if (p) lastCamMode = s.camMode;
      eye.set(interp.x, interp.y + 1.62, interp.z);
      if (s.camMode === 'first' && p) {
        camera.position.copy(eye);
        writeDirFromYawPitch(tmpDir, look.yaw, look.pitch);
        camera.lookAt(tmpTarget.copy(camera.position).add(tmpDir));
      } else if ((s.camMode === 'third' || s.camMode === 'front') && p) {
        writeDirFromYawPitch(tmpDir, look.yaw, look.pitch);
        if (s.camMode === 'third') tmpBack.copy(tmpDir).negate();
        else tmpBack.set(tmpDir.x, -tmpDir.y, tmpDir.z);
        const block = raycast(eye, tmpBack, 4.3);
        camera.position.copy(eye).addScaledVector(tmpBack, thirdPersonDist(block ? block.dist : null));
        camera.lookAt(eye);
      } else {
        if (s.camMode === 'free' && !uiBlocked()) {
          const sp = freeCamSpeed(keys) * dt;
          writeDirFromYawPitch(tmpDir, free.yaw, 0);
          tmpRight.set(-tmpDir.z, 0, tmpDir.x);
          if (keys.has('KeyW')) free.pos.addScaledVector(tmpDir, sp);
          if (keys.has('KeyS')) free.pos.addScaledVector(tmpDir, -sp);
          if (keys.has('KeyA')) free.pos.addScaledVector(tmpRight, -sp);
          if (keys.has('KeyD')) free.pos.addScaledVector(tmpRight, sp);
          if (keys.has('Space')) free.pos.y += sp;
          if (keys.has('ShiftLeft')) free.pos.y -= sp;
        }
        camera.position.copy(free.pos);
        writeDirFromYawPitch(tmpDir, free.yaw, free.pitch);
        camera.lookAt(tmpTarget.copy(camera.position).add(tmpDir));
      }
      // targeting (first person, reach-limited like the real client)
      hit = null; hitEntity = null;
      // (third person too: like vanilla the ray starts at the eyes, not at the camera)
      if (playerView(s.camMode) && p && !s.pick) {
        writeDirFromYawPitch(tmpDir, look.yaw, look.pitch);
        hit = raycast(eye, tmpDir, REACH);
        let best = hit ? hit.dist : REACH;
        tmpRay.origin.copy(eye);
        tmpRay.direction.copy(tmpDir);
        for (const e of world.entities.values()) {
          if (e.kind === 'item') continue;
          const dx = e.pos.x - eye.x, dz = e.pos.z - eye.z;
          if (dx * dx + dz * dz > REACH_PAD_SQ) continue;
          const dy = e.pos.y + 0.95 - eye.y;
          if (dy * dy > REACH_PAD_SQ + 4) continue;
          tmpBox.min.set(e.pos.x - 0.35, e.pos.y, e.pos.z - 0.35);
          tmpBox.max.set(e.pos.x + 0.35, e.pos.y + 1.9, e.pos.z + 0.35);
          const pt = tmpRay.intersectBox(tmpBox, tmpHit);
          if (pt) { const dd = pt.distanceTo(eye); if (dd < best) { best = dd; hitEntity = e.id; } }
        }
      } else if (s.pick?.kind === 'block') hit = rayFromMouse();
      highlight.visible = !!hit && hitEntity === null;
      if (hit) highlight.position.set(hit.x + 0.5, hit.y + 0.5, hit.z + 0.5);
      const hi = hit ? world.info.get(hit.state) : undefined;
      (window.__mcDebug ??= {}).hit = hit ? { x: hit.x, y: hit.y, z: hit.z, name: hi?.name, reg: hi?.reg, collision: hi?.collision, csrc: hi?.csrc, look: hi?.faces ? hi.look : undefined, auto: hi?.auto, boxes: hi?.boxes } : null;
      // read-only test/diagnostic hook: screen position (CSS px, page coords) of a world point
      if (!window.__mcDebug.project) {
        window.__mcDebug.project = (x: number, y: number, z: number) => {
          const v = new THREE.Vector3(x, y, z).project(camera);
          const r = renderer.domElement.getBoundingClientRect();
          return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height, visible: v.z < 1 && Math.abs(v.x) < 1 && Math.abs(v.y) < 1 };
        };
      }
      // dynamic resolution & HUD blur downgrade in "fluid" mode: evaluated BEFORE render
      if (s.settings.renderMode === 'fluid' && now - lastAdjust > 2500) {
        lastAdjust = now;
        const fps = fpsWindow.length;
        if (fps < 50 && !document.documentElement.dataset.lowGpu) {
          // Drop expensive multi-layer CSS backdrop-filter blur over WebGL canvas before lowering 3D resolution
          document.documentElement.dataset.lowGpu = '1';
        }
        if (fps < 42) {
          lowFpsStreak++;
          highFpsStreak = 0;
          if (lowFpsStreak >= 2 && pixelRatio > 0.6) {
            pixelRatio = +(Math.max(0.6, pixelRatio - 0.1)).toFixed(2);
            needsResize = true;
            lowFpsStreak = 0;
          }
        } else if (fps >= 58) {
          highFpsStreak++;
          lowFpsStreak = 0;
          const maxPR = Math.min(1, window.devicePixelRatio);
          if (highFpsStreak >= 3) {
            if (pixelRatio < maxPR) {
              pixelRatio = +(Math.min(maxPR, pixelRatio + 0.1)).toFixed(2);
              needsResize = true;
            } else if (document.documentElement.dataset.lowGpu) {
              delete document.documentElement.dataset.lowGpu;
            }
            highFpsStreak = 0;
          }
        } else {
          lowFpsStreak = 0;
          highFpsStreak = 0;
        }
      }
      applyResizeIfNeeded();
      const t0 = performance.now();
      renderer.render(scene, camera);
      const renderMs = performance.now() - t0;
      if (now - lastPerfAt >= 250) {
        lastPerfAt = now;
        window.__mcDebug.models = {
          self: selfModel.group.visible, others: otherPlayers.size, skin: s.resources?.skin ? 'imported' : 'builtin',
          selfSkin: selfSkin.id ?? null, selfSlim: selfModel.slim, selfEquip: selfModel.equipShown, otherEquip: [...otherPlayers.values()].map((o) => o.model.equipShown), equipTextures: equipLib.size(), otherSkins: [...otherPlayers.values()].map((o) => ({ name: o.e.name ?? null, skin: o.skin ?? null, slim: o.model.slim })), loadedSkins: skins.loaded(),
        };
        const sorted = [...frameTimes].sort((a, b) => a - b);
        window.__perf = {
          fps: fpsWindow.length, frameMsP95: +(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(1), longTasks, longTaskMs: Math.round(longTaskMs),
          drawCalls: renderer.info.render.calls, triangles: renderer.info.render.triangles, meshQueue: dirty.size + inflight.size, chunkMeshes: meshes.size,
          meshMsAvg: meshCount ? +(meshMsSum / meshCount).toFixed(2) : 0, pixelRatio: +pixelRatio.toFixed(2), gpuMsEstimate: +renderMs.toFixed(2),
          heapMB: Math.round(((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1048576),
        };
      }
    };
    raf = requestAnimationFrame(frame);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      releaseAll();
      delete document.documentElement.dataset.lowGpu;
      offWorld(); offPlayer(); unsub(); ro.disconnect(); po?.disconnect();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('visibilitychange', onVis);
      document.removeEventListener('pointerlockchange', onLockChange);
      document.removeEventListener('mousemove', onLockedMouseMove);
      if (document.pointerLockElement === renderer.domElement) document.exitPointerLock?.();
      for (const g of meshes.values()) disposeGroup(g);
      worker.terminate();
      for (const { model } of otherPlayers.values()) model.dispose(equipLib);
      selfModel.dispose(equipLib);
      skins.dispose();
      equipLib.dispose();
      clearMobsAndItems(); mobTex.dispose(); disposeMobGeoCache(); iconLib.clear();
      rebuildTargets(undefined);
      highlight.geometry.dispose(); highlight.material.dispose();
      boxGeo.dispose(); for (const mat of Object.values(entityMats)) mat.dispose();
      matSolid.dispose(); matFluid.dispose(); detailTex.dispose(); matTex.dispose(); matGlass.dispose(); atlasTex?.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      mount.removeChild(renderer.domElement);
      delete window.__perf;
      delete window.__mcDebug;
    };
  }, []);

  return <div ref={mountRef} className="world3d" />;
}

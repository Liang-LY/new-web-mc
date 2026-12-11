// Minecraft-proportioned player model (head, body, arms, legs + outer layer) built from boxes, textured with a
// 64x64 skin in the standard layout. Skins: the player's own skin when the server/login system provides one
// (fetched + checked by the backend, served at api/skins/<id>.png; "slim" = 3 px arms), otherwise the default skin
// from the user's imported client jar (assets/minecraft/textures/entity/steve.png), otherwise a built-in colour skin.
import * as THREE from 'three';

const PX = 0.9375 / 16; // model pixel -> blocks (vanilla renders the 32px tall player model at 0.9375 scale)

type Box = { w: number; h: number; d: number; u: number; v: number };
/** box UVs in the skin's unfolded layout, face order of THREE.BoxGeometry (+X, -X, +Y, -Y, +Z, -Z); the model
 *  faces +Z, so +X is the character's LEFT side */
export function boxGeometry(b: Box, inflate = 0, texH = 64): THREE.BoxGeometry {
  const g = new THREE.BoxGeometry((b.w + inflate * 2) * PX, (b.h + inflate * 2) * PX, (b.d + inflate * 2) * PX);
  const { w, h, d, u, v } = b;
  const rects: [number, number, number, number][] = [
    [u + d + w, v + d, d, h], // +X: left side
    [u, v + d, d, h], // -X: right side
    [u + d, v, w, d], // +Y: top
    [u + d + w, v, w, d], // -Y: bottom
    [u + d, v + d, w, h], // +Z: front
    [u + d * 2 + w, v + d, w, h], // -Z: back
  ];
  const uv = g.attributes.uv as THREE.BufferAttribute;
  // every BoxGeometry face lists its 4 vertices as top-left, top-right, bottom-left, bottom-right seen from outside
  rects.forEach(([x, y, rw, rh], f) => {
    const L = x / 64, R = (x + rw) / 64, T = y / texH, B = (y + rh) / texH;
    const o = f * 4;
    uv.setXY(o, L, T); uv.setXY(o + 1, R, T); uv.setXY(o + 2, L, B); uv.setXY(o + 3, R, B);
  });
  uv.needsUpdate = true;
  return g;
}

// part: box (inner layer), outer-layer box, pivot position (model px, feet at y=0) and mesh offset from the pivot
const PARTS = {
  head: { box: { w: 8, h: 8, d: 8, u: 0, v: 0 }, outer: { w: 8, h: 8, d: 8, u: 32, v: 0 }, pivot: [0, 24, 0], off: [0, 4, 0] },
  body: { box: { w: 8, h: 12, d: 4, u: 16, v: 16 }, outer: { w: 8, h: 12, d: 4, u: 16, v: 32 }, pivot: [0, 24, 0], off: [0, -6, 0] },
  rightArm: { box: { w: 4, h: 12, d: 4, u: 40, v: 16 }, outer: { w: 4, h: 12, d: 4, u: 40, v: 32 }, pivot: [-6, 22, 0], off: [0, -4, 0] },
  leftArm: { box: { w: 4, h: 12, d: 4, u: 32, v: 48 }, outer: { w: 4, h: 12, d: 4, u: 48, v: 48 }, pivot: [6, 22, 0], off: [0, -4, 0] },
  rightLeg: { box: { w: 4, h: 12, d: 4, u: 0, v: 16 }, outer: { w: 4, h: 12, d: 4, u: 0, v: 32 }, pivot: [-2, 12, 0], off: [0, -6, 0] },
  leftLeg: { box: { w: 4, h: 12, d: 4, u: 16, v: 48 }, outer: { w: 4, h: 12, d: 4, u: 0, v: 48 }, pivot: [2, 12, 0], off: [0, -6, 0] },
} as const;
type PartName = keyof typeof PARTS;
/** slim ("Alex") arms: 3 px wide, pivot half a pixel lower, same texture positions (vanilla ModelPlayer smallArms) */
const SLIM = {
  rightArm: { box: { w: 3, h: 12, d: 4, u: 40, v: 16 }, outer: { w: 3, h: 12, d: 4, u: 40, v: 32 }, pivot: [-5, 21.5, 0], off: [-0.5, -4, 0] },
  leftArm: { box: { w: 3, h: 12, d: 4, u: 32, v: 48 }, outer: { w: 3, h: 12, d: 4, u: 48, v: 48 }, pivot: [5, 21.5, 0], off: [0.5, -4, 0] },
} as const;
const partDef = (n: PartName, slim: boolean) => (slim && (n === 'rightArm' || n === 'leftArm') ? SLIM[n] : PARTS[n]);

let geoCache: Record<string, THREE.BoxGeometry> | null = null;
function geos() {
  if (geoCache) return geoCache;
  geoCache = {};
  for (const [n, p] of Object.entries(PARTS)) {
    geoCache[n] = boxGeometry(p.box);
    geoCache[n + ':outer'] = boxGeometry(p.outer, n === 'head' ? 0.5 : 0.25);
  }
  for (const [n, p] of Object.entries(SLIM)) {
    geoCache[n + ':slim'] = boxGeometry(p.box);
    geoCache[n + ':slim:outer'] = boxGeometry(p.outer, 0.25);
  }
  return geoCache;
}

/** plain skin drawn in code (used until/unless the user imported a client jar with the default skin) */
export function fallbackSkin(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 64;
  const g = c.getContext('2d')!;
  const fill = (col: string, x: number, y: number, w: number, h: number) => { g.fillStyle = col; g.fillRect(x, y, w, h); };
  const box = (b: Box, col: string) => fill(col, b.u, b.v, (b.d + b.w) * 2, b.d + b.h);
  box(PARTS.head.box, '#c8906c');
  fill('#4a3222', 0, 0, 32, 10); // hair: top and upper sides
  fill('#4a3222', 24, 8, 8, 8); // back of the head
  fill('#ffffff', 9, 12, 2, 1); fill('#3a4ea0', 10, 12, 1, 1); // eyes (front face = 8..16 x 8..16)
  fill('#ffffff', 13, 12, 2, 1); fill('#3a4ea0', 13, 12, 1, 1);
  fill('#8a5a44', 11, 14, 2, 1); // mouth
  box(PARTS.body.box, '#2f9aa0');
  box(PARTS.rightArm.box, '#2f9aa0'); box(PARTS.leftArm.box, '#2f9aa0');
  fill('#c8906c', 40, 26, 16, 6); fill('#c8906c', 32, 58, 16, 6); // hands
  box(PARTS.rightLeg.box, '#34409a'); box(PARTS.leftLeg.box, '#34409a');
  fill('#555555', 0, 29, 16, 3); fill('#555555', 16, 61, 16, 3); // shoes
  const t = new THREE.CanvasTexture(c);
  prepare(t);
  return t;
}

function prepare(t: THREE.Texture) {
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.flipY = false; // UVs above are in image coordinates (top = 0)
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
}

/** shared materials for all player models of a page; setSkin swaps the texture on every model at once */
export class SkinMaterials {
  readonly inner = new THREE.MeshBasicMaterial({ alphaTest: 0.5 });
  readonly outer = new THREE.MeshBasicMaterial({ transparent: true, alphaTest: 0.1, depthWrite: false, side: THREE.DoubleSide });
  private tex: THREE.Texture = fallbackSkin();
  private url = '';
  constructor() { this.apply(this.tex); }
  private apply(t: THREE.Texture) { this.inner.map = t; this.outer.map = t; this.inner.needsUpdate = true; this.outer.needsUpdate = true; }
  /** url of the imported default skin (versioned resource URL) or '' for the built-in one */
  setSkin(url: string) {
    if (url === this.url) return;
    this.url = url;
    if (!url) { this.tex.dispose(); this.tex = fallbackSkin(); this.apply(this.tex); return; }
    new THREE.TextureLoader().load(url, (t) => {
      if (this.url !== url) { t.dispose(); return; }
      if (t.image?.width !== 64 || (t.image?.height !== 64 && t.image?.height !== 32)) { t.dispose(); return; } // not a skin layout
      if (t.image.height === 32) { t.dispose(); return; } // old 64x32 layout (no separate left limbs): keep the built-in one
      prepare(t);
      this.tex.dispose();
      this.tex = t;
      this.apply(t);
    });
  }
  dispose() { this.tex.dispose(); this.inner.dispose(); this.outer.dispose(); }
}

export type SkinMats = { inner: THREE.Material; outer: THREE.Material };
export const SKIN_ID = /^[0-9a-f]{24}$/;

/** per-player skins (api/skins/<id>.png, from the backend), shared by every model using the same skin; until a
 *  skin has loaded (or if it cannot be loaded, e.g. after a backend restart) the default skin is shown */
export class SkinLibrary {
  readonly base = new SkinMaterials();
  private skins = new Map<string, { inner: THREE.MeshBasicMaterial; outer: THREE.MeshBasicMaterial; tex: THREE.Texture | null; refs: number }>();

  acquire(id: string | undefined): SkinMats {
    if (!id || !SKIN_ID.test(id)) return this.base;
    let e = this.skins.get(id);
    if (!e) {
      const inner = this.base.inner.clone(), outer = this.base.outer.clone();
      const entry = { inner, outer, tex: null as THREE.Texture | null, refs: 0 };
      e = entry;
      this.skins.set(id, entry);
      new THREE.TextureLoader().load(`api/skins/${id}.png`, (t) => {
        if (this.skins.get(id) !== entry || t.image?.width !== t.image?.height) { t.dispose(); return; } // released meanwhile / not normalised
        prepare(t);
        entry.tex = t;
        inner.map = t; outer.map = t; inner.needsUpdate = true; outer.needsUpdate = true;
      }, undefined, () => { /* unknown id (backend restarted, not fetched yet): keep the default skin */ });
    }
    e.refs++;
    return e;
  }

  release(id: string | undefined) {
    if (!id) return;
    const e = this.skins.get(id);
    if (!e || --e.refs > 0) return;
    this.skins.delete(id);
    e.tex?.dispose(); e.inner.dispose(); e.outer.dispose();
  }

  /** loaded skin ids (diagnostics / tests) */
  loaded() { return [...this.skins].filter(([, e]) => e.tex).map(([id]) => id); }

  dispose() {
    for (const e of this.skins.values()) { e.tex?.dispose(); e.inner.dispose(); e.outer.dispose(); }
    this.skins.clear();
    this.base.dispose();
  }
}

/** what a player wears and holds, from its inventory (own player) or the entity_equipment packets (others) */
export type ArmorLook = { url: string; layer: 1 | 2; tint?: number };
export type Equipment = { held: string | null; armor: [ArmorLook | null, ArmorLook | null, ArmorLook | null, ArmorLook | null] }; // head, chest, legs, feet

/** textures of held item icons and armor layers, shared by all models and released when no model uses them */
export class EquipLibrary {
  private mats = new Map<string, { mat: THREE.MeshBasicMaterial; refs: number }>();
  acquire(key: string, url: string, tint?: number): THREE.MeshBasicMaterial {
    let e = this.mats.get(key);
    if (!e) {
      const mat = new THREE.MeshBasicMaterial({ alphaTest: 0.1, side: THREE.DoubleSide, transparent: false, visible: false });
      if (tint !== undefined) mat.color.setHex(tint);
      e = { mat, refs: 0 };
      const entry = e;
      this.mats.set(key, entry);
      new THREE.TextureLoader().load(url, (t) => {
        if (this.mats.get(key) !== entry) { t.dispose(); return; }
        prepare(t);
        mat.map = t; mat.visible = true; mat.needsUpdate = true;
      }, undefined, () => { /* missing texture: the piece stays invisible */ });
    }
    e.refs++;
    return e.mat;
  }
  release(key: string) {
    const e = this.mats.get(key);
    if (!e || --e.refs > 0) return;
    this.mats.delete(key);
    e.mat.map?.dispose(); e.mat.dispose();
  }
  size() { return this.mats.size; }
  dispose() { for (const e of this.mats.values()) { e.mat.map?.dispose(); e.mat.dispose(); } this.mats.clear(); }
}

// armor pieces on the vanilla 64x32 armor layout (ModelBiped, left limbs mirrored): [part, box, inflate]
type ArmorPart = [PartName, Box, number];
const A_HEAD: Box = { w: 8, h: 8, d: 8, u: 0, v: 0 }, A_BODY: Box = { w: 8, h: 12, d: 4, u: 16, v: 16 };
const A_ARM: Box = { w: 4, h: 12, d: 4, u: 40, v: 16 }, A_LEG: Box = { w: 4, h: 12, d: 4, u: 0, v: 16 };
const ARMOR_PARTS: ArmorPart[][] = [
  [['head', A_HEAD, 1]],
  [['body', A_BODY, 1], ['rightArm', A_ARM, 1], ['leftArm', A_ARM, 1]],
  [['body', A_BODY, 0.5], ['rightLeg', A_LEG, 0.5], ['leftLeg', A_LEG, 0.5]],
  [['rightLeg', A_LEG, 1], ['leftLeg', A_LEG, 1]],
];
const armorGeo = new Map<string, THREE.BoxGeometry>();
const ITEM_GEO = new THREE.PlaneGeometry(1, 1);
const HELD_SIZE = 0.55; // blocks (about like vanilla third person)
export const armorKey = (a: ArmorLook) => `a:${a.url}:${a.tint ?? ''}`;
export const heldKey = (url: string) => `i:${url}`;

const RAD = Math.PI / 180;
const wrap = (a: number) => ((a + 540) % 360) - 180;

/** one player: feet at `group.position`; call update() every frame with the (interpolated) state */
export class PlayerModel {
  readonly group = new THREE.Group();
  /** exposed for tests/diagnostics */
  readonly pivots = {} as Record<PartName, THREE.Group>;
  get bodyYawDeg() { return this.bodyYaw ?? 0; }
  private bodyYaw: number | null = null;
  private phase = 0;
  private amp = 0;
  private last: THREE.Vector3 | null = null;
  private meshes = {} as Record<PartName, [THREE.Mesh, THREE.Mesh]>;
  private slimNow = false;
  get slim() { return this.slimNow; }
  private equipKeys: string[] = [];
  private equipObjs: THREE.Object3D[] = [];
  private equipSig = '';
  private holding = false;
  /** exposed for tests/diagnostics: what is shown */
  get equipShown() { return { held: this.holding, pieces: this.equipObjs.length }; }

  constructor(mats: SkinMats, slim = false) {
    const root = new THREE.Group(); // turns with the body yaw
    this.group.add(root);
    for (const n of Object.keys(PARTS) as PartName[]) {
      const pivot = new THREE.Group();
      const inner = new THREE.Mesh(undefined, mats.inner), outer = new THREE.Mesh(undefined, mats.outer);
      pivot.add(inner, outer);
      root.add(pivot);
      this.pivots[n] = pivot;
      this.meshes[n] = [inner, outer];
    }
    this.setAppearance(mats, slim, true);
  }

  /** skin materials + arm width (slim = 3 px arms) */
  setAppearance(mats: SkinMats, slim: boolean, force = false) {
    const g = geos();
    for (const n of Object.keys(PARTS) as PartName[]) {
      const [inner, outer] = this.meshes[n];
      inner.material = mats.inner; outer.material = mats.outer;
      if (!force && slim === this.slimNow) continue;
      const p = partDef(n, slim);
      const key = slim && (n === 'rightArm' || n === 'leftArm') ? `${n}:slim` : n;
      inner.geometry = g[key]!; outer.geometry = g[key + ':outer']!;
      this.pivots[n].position.set(p.pivot[0] * PX, p.pivot[1] * PX, p.pivot[2] * PX);
      for (const m of [inner, outer]) m.position.set(p.off[0] * PX, p.off[1] * PX, p.off[2] * PX);
    }
    this.slimNow = slim;
    this.placeArmor();
  }

  /** shows the held item (icon plane in the right hand) and the armor layers; cheap when nothing changed */
  setEquipment(eq: Equipment | null, lib: EquipLibrary) {
    const sig = eq ? JSON.stringify(eq) : '';
    if (sig === this.equipSig) return;
    this.equipSig = sig;
    for (const o of this.equipObjs) o.removeFromParent();
    for (const k of this.equipKeys) lib.release(k);
    this.equipObjs = []; this.equipKeys = [];
    this.holding = false;
    if (!eq) return;
    if (eq.held) {
      const key = heldKey(eq.held);
      const mat = lib.acquire(key, eq.held);
      this.equipKeys.push(key);
      // like the vanilla item in hand: an upright plane along the arm's forward direction, pointing forward-up from the fist
      const holder = new THREE.Group();
      holder.position.set(-1 * PX, -10 * PX, 0);
      holder.rotation.x = 70 * RAD;
      const plane = new THREE.Mesh(ITEM_GEO, mat);
      plane.scale.set(HELD_SIZE, HELD_SIZE, 1);
      plane.rotation.y = Math.PI / 2 - 0.6; // turned ~35 degrees out of the arm plane: seen from behind and in front too
      plane.position.set(0, HELD_SIZE * 0.3, 0);
      plane.name = 'held-item';
      holder.add(plane);
      this.pivots.rightArm.add(holder);
      this.equipObjs.push(holder);
      this.holding = true;
    }
    eq.armor.forEach((a, i) => {
      if (!a) return;
      const key = armorKey(a);
      const mat = lib.acquire(key, a.url, a.tint);
      this.equipKeys.push(key);
      for (const [part, box, inflate] of ARMOR_PARTS[i]!) {
        const gk = `${box.u},${box.v},${inflate}`;
        let geo = armorGeo.get(gk);
        if (!geo) { geo = boxGeometry(box, inflate, 32); armorGeo.set(gk, geo); }
        const m = new THREE.Mesh(geo, mat);
        m.name = `armor-${part}`;
        m.userData.part = part;
        if (part === 'leftArm' || part === 'leftLeg') m.scale.x = -1; // the armor texture only has the right limbs
        this.pivots[part].add(m);
        this.equipObjs.push(m);
      }
    });
    this.placeArmor();
  }

  /** armor boxes sit on the normal (4 px) limbs, also when the skin has slim arms */
  private placeArmor() {
    for (const o of this.equipObjs) {
      const part = o.userData.part as PartName | undefined;
      if (!part) continue;
      const n = PARTS[part], cur = partDef(part, this.slimNow);
      o.position.set((n.pivot[0] + n.off[0] - cur.pivot[0]) * PX, (n.pivot[1] + n.off[1] - cur.pivot[1]) * PX, (n.pivot[2] + n.off[2] - cur.pivot[2]) * PX);
    }
  }

  /** yaw/pitch in Minecraft degrees (yaw 0 = facing +Z, pitch > 0 = looking down); dt in seconds */
  update(pos: { x: number; y: number; z: number }, headYaw: number, pitch: number, dt: number, sneaking = false) {
    this.group.position.set(pos.x, pos.y, pos.z);
    // walking animation from the horizontal distance actually moved (like vanilla limbSwing)
    const dist = this.last ? Math.hypot(pos.x - this.last.x, pos.z - this.last.z) : 0;
    const moveYaw = this.last && dist > 0.002 ? Math.atan2(-(pos.x - this.last.x), pos.z - this.last.z) / RAD : null;
    this.last = (this.last ?? new THREE.Vector3()).set(pos.x, pos.y, pos.z);
    const speed = dt > 0 ? Math.min(dist / dt, 12) : 0;
    this.amp += (Math.min(1, speed / 4.3) - this.amp) * Math.min(1, dt * 10);
    this.phase += Math.min(dist, 1) * 4 * 0.6662;
    // body follows the walking direction, and the head when it turns further than 50 degrees (like vanilla)
    if (this.bodyYaw === null) this.bodyYaw = headYaw;
    let target = this.bodyYaw;
    if (moveYaw !== null && speed > 0.5) {
      // walking backwards / sideways: keep facing roughly where the head looks
      const d = wrap(moveYaw - headYaw);
      target = headYaw + Math.max(-75, Math.min(75, Math.abs(d) > 100 ? wrap(d + 180) : d));
    }
    const diff = wrap(headYaw - target);
    if (Math.abs(diff) > 50) target = headYaw - Math.sign(diff) * 50;
    this.bodyYaw += wrap(target - this.bodyYaw) * Math.min(1, dt * 8);
    const root = this.group.children[0]!;
    root.rotation.y = -this.bodyYaw * RAD;
    const P = this.pivots;
    P.head.rotation.set(Math.max(-90, Math.min(90, pitch)) * RAD, -wrap(headYaw - this.bodyYaw) * RAD, 0, 'YXZ');
    const swing = Math.cos(this.phase) * 1.1 * this.amp;
    P.rightLeg.rotation.x = swing;
    P.leftLeg.rotation.x = -swing;
    P.rightArm.rotation.x = -swing * 0.8 + (this.holding ? -Math.PI / 10 : 0); // arm a little forward when holding something (vanilla)
    P.leftArm.rotation.x = swing * 0.8;
    // sneaking: lean forward a little, like vanilla
    const lean = sneaking ? 0.5 : 0;
    P.body.rotation.x = lean;
    root.position.y = sneaking ? -0.2 : 0;
  }

  /** `lib`: release the equipment textures too */
  dispose(lib?: EquipLibrary) {
    if (lib) this.setEquipment(null, lib);
    this.group.removeFromParent();
  }
}

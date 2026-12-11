// Vanilla mob models (round 28): boxes, pivots, rotations and UVs as in the client's ModelVillager, ModelBiped,
// ModelQuadruped ... (model pixels, y down, like the game), converted to three.js and textured with the mob textures
// of the resources (built-in vanilla, or an imported client jar: assets/minecraft/textures/entity/...). Unknown / mod
// mobs keep the plain box (their models are code).
import * as THREE from 'three';
import type { MobLook } from '../../shared/types';

type V3 = [number, number, number];
interface BoxDef { uv: [number, number]; o: V3; s: V3; inf?: number; mirror?: boolean }
type Anim = 'head' | 'legA' | 'legB' | 'armA' | 'armB';
interface PartDef { rp: V3; rot?: V3; boxes: BoxDef[]; anim?: Anim; children?: PartDef[] }
interface Layer { tex: string; parts: PartDef[]; tint?: (m: MobLook) => number | null; translucent?: boolean }
/** lift: model pixels to raise the model (vanilla renderers translate some mobs); swing: limb swing factor (0 = none) */
interface ModelDef { tex: (m: MobLook) => string; parts: PartDef[]; scale?: (m: MobLook) => number; lift?: number; layers?: Layer[]; swing?: number }

const PI = Math.PI;
const b = (u: number, v: number, o: V3, s: V3, inf = 0, mirror = false): BoxDef => ({ uv: [u, v], o, s, inf, mirror });

/** vanilla ModelBox -> geometry in three.js axes (x, -y, -z), model pixels; UVs and winding exactly like the client */
export function boxGeometry(d: BoxDef, tw: number, th: number): THREE.BufferGeometry {
  const [u, v] = d.uv;
  const [dx, dy, dz] = d.s;
  const f = d.inf ?? 0;
  let x = d.o[0] - f, x2 = d.o[0] + dx + f;
  const y = d.o[1] - f, y2 = d.o[1] + dy + f, z = d.o[2] - f, z2 = d.o[2] + dz + f;
  if (d.mirror) [x, x2] = [x2, x];
  const P = (px: number, py: number, pz: number): V3 => [px, -py, -pz];
  const A = P(x, y, z), B = P(x2, y, z), C = P(x2, y2, z), D = P(x, y2, z), E = P(x, y, z2), F = P(x2, y, z2), G = P(x2, y2, z2), H = P(x, y2, z2);
  const quads: [V3[], number, number, number, number][] = [
    [[F, B, C, G], u + dz + dx, v + dz, u + dz + dx + dz, v + dz + dy],
    [[A, E, H, D], u, v + dz, u + dz, v + dz + dy],
    [[F, E, A, B], u + dz, v, u + dz + dx, v + dz],
    [[C, D, H, G], u + dz + dx, v + dz, u + dz + dx + dx, v],
    [[B, A, D, C], u + dz, v + dz, u + dz + dx, v + dz + dy],
    [[E, F, G, H], u + dz + dx + dz, v + dz, u + dz + dx + dz + dx, v + dz + dy],
  ];
  const pos: number[] = [], uvs: number[] = [], idx: number[] = [];
  quads.forEach(([vs, u1, v1, u2, v2], q) => {
    let corners: [V3, number, number][] = [[vs[0]!, u2, v1], [vs[1]!, u1, v1], [vs[2]!, u1, v2], [vs[3]!, u2, v2]];
    if (d.mirror) corners = corners.reverse();
    for (const [p, cu, cv] of corners) { pos.push(...p); uvs.push(cu / tw, cv / th); }
    const o = q * 4;
    idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  return g;
}

// ------------------------------------------------------------------ model definitions (vanilla, model pixels)
const biped = (o: { armW?: number; legW?: number; legX?: number; arms?: V3; hat?: boolean } = {}): PartDef[] => {
  const aw = o.armW ?? 4, lw = o.legW ?? 4, lx = o.legX ?? 1.9;
  const armO = (right: boolean): V3 => (aw === 4 ? (right ? [-3, -2, -2] : [-1, -2, -2]) : [-1, -2, -1]);
  const legO: V3 = lw === 4 ? [-2, 0, -2] : [-1, 0, -1];
  return [
    { rp: [0, 0, 0], anim: 'head', boxes: [b(0, 0, [-4, -8, -4], [8, 8, 8]), ...(o.hat ? [b(32, 0, [-4, -8, -4], [8, 8, 8], 0.5)] : [])] },
    { rp: [0, 0, 0], boxes: [b(16, 16, [-4, 0, -2], [8, 12, 4])] },
    { rp: [-5, 2, 0], rot: o.arms, anim: o.arms ? undefined : 'armA', boxes: [b(40, 16, armO(true), [aw, 12, aw])] },
    { rp: [5, 2, 0], rot: o.arms, anim: o.arms ? undefined : 'armB', boxes: [b(40, 16, armO(false), [aw, 12, aw], 0, true)] },
    { rp: [-lx, 12, 0], anim: 'legA', boxes: [b(0, 16, legO, [lw, 12, lw])] },
    { rp: [lx, 12, 0], anim: 'legB', boxes: [b(0, 16, legO, [lw, 12, lw], 0, true)] },
  ];
};
const VILLAGER: PartDef[] = [
  { rp: [0, 0, 0], anim: 'head', boxes: [b(0, 0, [-4, -10, -4], [8, 10, 8])], children: [{ rp: [0, -2, 0], boxes: [b(24, 0, [-1, -1, -6], [2, 4, 2])] }] },
  { rp: [0, 0, 0], boxes: [b(16, 20, [-4, 0, -3], [8, 12, 6]), b(0, 38, [-4, 0, -3], [8, 18, 6], 0.5)] },
  { rp: [0, 2, 0], rot: [-0.75, 0, 0], boxes: [b(44, 22, [-8, -2, -2], [4, 8, 4]), b(44, 22, [4, -2, -2], [4, 8, 4], 0, true), b(40, 38, [-4, 2, -2], [8, 4, 4])] },
  { rp: [-2, 12, 0], anim: 'legA', boxes: [b(0, 22, [-2, 0, -2], [4, 12, 4])] },
  { rp: [2, 12, 0], anim: 'legB', boxes: [b(0, 22, [-2, 0, -2], [4, 12, 4], 0, true)] },
];
const WITCH: PartDef[] = VILLAGER.map((p, i) => (i !== 0 ? p : {
  ...p, children: [...(p.children ?? []), {
    rp: [-5, -10.03125, -5], boxes: [b(0, 64, [0, 0, 0], [10, 2, 10])],
    children: [{ rp: [1.75, -4, 2], rot: [-0.05236, 0, 0.02618], boxes: [b(0, 76, [0, 0, 0], [7, 4, 7])], children: [{ rp: [1.75, -4, 2], rot: [-0.10472, 0, 0.05236], boxes: [b(0, 87, [0, 0, 0], [4, 4, 4])] }] }],
  }],
}));
/** ModelQuadruped legs: 4 legs at the given pivots, front legs first in phase with the back ones like the client */
const legs4 = (u: number, v: number, o: V3, s: V3, rps: V3[], inf = 0): PartDef[] =>
  rps.map((rp, i) => ({ rp, anim: i === 0 || i === 3 ? 'legA' : 'legB', boxes: [b(u, v, o, s, inf)] }));
const PIG: PartDef[] = [
  { rp: [0, 12, -6], anim: 'head', boxes: [b(0, 0, [-4, -4, -8], [8, 8, 8]), b(16, 16, [-2, 0, -9], [4, 3, 1])] },
  { rp: [0, 11, 2], rot: [PI / 2, 0, 0], boxes: [b(28, 8, [-5, -10, -7], [10, 16, 8])] },
  ...legs4(0, 16, [-2, 0, -2], [4, 6, 4], [[-3, 18, 7], [3, 18, 7], [-3, 18, -5], [3, 18, -5]]),
];
const COW: PartDef[] = [
  { rp: [0, 4, -8], anim: 'head', boxes: [b(0, 0, [-4, -4, -6], [8, 8, 6]), b(22, 0, [-5, -5, -4], [1, 3, 1]), b(22, 0, [4, -5, -4], [1, 3, 1])] },
  { rp: [0, 5, 2], rot: [PI / 2, 0, 0], boxes: [b(18, 4, [-6, -10, -7], [12, 18, 10]), b(52, 0, [-2, 2, -8], [4, 6, 1])] },
  ...legs4(0, 16, [-2, 0, -2], [4, 12, 4], [[-4, 12, 7], [4, 12, 7], [-4, 12, -6], [4, 12, -6]]),
];
const SHEEP_RPS: V3[] = [[-3, 12, 7], [3, 12, 7], [-3, 12, -5], [3, 12, -5]];
const SHEEP: PartDef[] = [
  { rp: [0, 6, -8], anim: 'head', boxes: [b(0, 0, [-3, -4, -6], [6, 6, 8])] },
  { rp: [0, 5, 2], rot: [PI / 2, 0, 0], boxes: [b(28, 8, [-4, -10, -7], [8, 16, 6])] },
  ...legs4(0, 16, [-2, 0, -2], [4, 12, 4], SHEEP_RPS),
];
const SHEEP_FUR: PartDef[] = [
  { rp: [0, 6, -8], anim: 'head', boxes: [b(0, 0, [-3, -4, -4], [6, 6, 6], 0.6)] },
  { rp: [0, 5, 2], rot: [PI / 2, 0, 0], boxes: [b(28, 8, [-4, -10, -7], [8, 16, 6], 1.75)] },
  ...legs4(0, 16, [-2, 0, -2], [4, 6, 4], SHEEP_RPS, 0.5),
];
const CHICKEN: PartDef[] = [
  { rp: [0, 15, -4], anim: 'head', boxes: [b(0, 0, [-2, -6, -2], [4, 6, 3]), b(14, 0, [-2, -4, -4], [4, 2, 2]), b(14, 4, [-1, -2, -3], [2, 2, 2])] },
  { rp: [0, 16, 0], rot: [PI / 2, 0, 0], boxes: [b(0, 9, [-3, -4, -3], [6, 8, 6])] },
  { rp: [-2, 19, 1], anim: 'legA', boxes: [b(26, 0, [-1, 0, -3], [3, 5, 3])] },
  { rp: [1, 19, 1], anim: 'legB', boxes: [b(26, 0, [-1, 0, -3], [3, 5, 3])] },
  { rp: [-4, 13, 0], boxes: [b(24, 13, [0, 0, -3], [1, 4, 6])] },
  { rp: [4, 13, 0], boxes: [b(24, 13, [-1, 0, -3], [1, 4, 6])] },
];
const CREEPER: PartDef[] = [
  { rp: [0, 6, 0], anim: 'head', boxes: [b(0, 0, [-4, -8, -4], [8, 8, 8])] },
  { rp: [0, 6, 0], boxes: [b(16, 16, [-4, 0, -2], [8, 12, 4])] },
  ...legs4(0, 16, [-2, 0, -2], [4, 6, 4], [[-2, 18, 4], [2, 18, 4], [-2, 18, -4], [2, 18, -4]]),
];
const SPIDER: PartDef[] = (() => {
  const f = PI / 4, g = 0.3926991;
  const leg = (rp: V3, right: boolean, rz: number, ry: number): PartDef => ({ rp, rot: [0, ry, rz], boxes: [b(18, 0, right ? [-15, -1, -1] : [-1, -1, -1], [16, 2, 2])] });
  return [
    { rp: [0, 15, -3], anim: 'head', boxes: [b(32, 4, [-4, -4, -8], [8, 8, 8])] },
    { rp: [0, 15, 0], boxes: [b(0, 0, [-3, -3, -3], [6, 6, 6])] },
    { rp: [0, 15, 9], boxes: [b(0, 12, [-5, -4, -6], [10, 8, 12])] },
    leg([-4, 15, 2], true, -f, g * 2), leg([4, 15, 2], false, f, -g * 2),
    leg([-4, 15, 1], true, -f * 0.74, g), leg([4, 15, 1], false, f * 0.74, -g),
    leg([-4, 15, 0], true, -f * 0.74, -g), leg([4, 15, 0], false, f * 0.74, g),
    leg([-4, 15, -1], true, -f, -g * 2), leg([4, 15, -1], false, f, g * 2),
  ];
})();
const ENDERMAN: PartDef[] = [
  { rp: [0, -14, 0], anim: 'head', boxes: [b(0, 0, [-4, -8, -4], [8, 8, 8]), b(0, 16, [-4, -8, -4], [8, 8, 8], -0.5)] },
  { rp: [0, -14, 0], boxes: [b(32, 16, [-4, 0, -2], [8, 12, 4])] },
  { rp: [-5, -12, 0], anim: 'armA', boxes: [b(56, 0, [-1, -2, -1], [2, 30, 2])] },
  { rp: [5, -12, 0], anim: 'armB', boxes: [b(56, 0, [-1, -2, -1], [2, 30, 2], 0, true)] },
  { rp: [-2, -6, 0], anim: 'legA', boxes: [b(56, 0, [-1, 0, -1], [2, 30, 2])] },
  { rp: [2, -6, 0], anim: 'legB', boxes: [b(56, 0, [-1, 0, -1], [2, 30, 2], 0, true)] },
];
const SLIME_IN: PartDef[] = [{ rp: [0, 0, 0], boxes: [b(0, 16, [-3, 17, -3], [6, 6, 6]), b(32, 0, [-3.25, 18, -3.5], [2, 2, 2]), b(32, 4, [1.25, 18, -3.5], [2, 2, 2]), b(32, 8, [0, 21, -3.5], [1, 1, 1])] }];
const SLIME_OUT: PartDef[] = [{ rp: [0, 0, 0], boxes: [b(0, 0, [-4, 16, -4], [8, 8, 8])] }];
const MAGMA: PartDef[] = [{
  rp: [0, 0, 0],
  boxes: [...Array.from({ length: 8 }, (_, i) => b(i === 2 ? 24 : i === 3 ? 24 : 0, i === 2 ? 10 : i === 3 ? 19 : i, [-4, 16 + i, -4], [8, 1, 8])), b(0, 16, [-2, 18, -2], [4, 4, 4])],
}];
const WOLF: PartDef[] = [
  { rp: [-1, 13.5, -7], anim: 'head', boxes: [b(0, 0, [-2, -3, -2], [6, 6, 4]), b(16, 14, [-2, -5, 0], [2, 2, 1]), b(16, 14, [2, -5, 0], [2, 2, 1]), b(0, 10, [-0.5, 0, -5], [3, 3, 4])] },
  { rp: [0, 14, 2], rot: [PI / 2, 0, 0], boxes: [b(18, 14, [-3, -2, -3], [6, 9, 6])] },
  { rp: [-1, 14, 2], rot: [PI / 2, 0, 0], boxes: [b(21, 0, [-3, -3, -3], [8, 6, 7])] },
  ...legs4(0, 18, [0, 0, -1], [2, 8, 2], [[-2.5, 16, 7], [0.5, 16, 7], [-2.5, 16, -4], [0.5, 16, -4]]),
  { rp: [-1, 12, 8], rot: [0.62831855, 0, 0], boxes: [b(9, 18, [0, 0, -1], [2, 8, 2])] },
];
const IRON_GOLEM: PartDef[] = [
  { rp: [0, -7, -2], anim: 'head', boxes: [b(0, 0, [-4, -12, -5.5], [8, 10, 8]), b(24, 0, [-1, -5, -7.5], [2, 4, 2])] },
  { rp: [0, -7, 0], boxes: [b(0, 40, [-9, -2, -6], [18, 12, 11]), b(0, 70, [-4.5, 10, -3], [9, 5, 6], 0.5)] },
  { rp: [0, -7, 0], anim: 'armA', boxes: [b(60, 21, [-13, -2.5, -3], [4, 30, 6])] },
  { rp: [0, -7, 0], anim: 'armB', boxes: [b(60, 58, [9, -2.5, -3], [4, 30, 6])] },
  { rp: [-4, 11, 0], anim: 'legA', boxes: [b(37, 0, [-3.5, -3, -3], [6, 16, 5])] },
  { rp: [5, 11, 0], anim: 'legB', boxes: [b(60, 0, [-3.5, -3, -3], [6, 16, 5], 0, true)] },
];
const SNOWMAN: PartDef[] = [
  { rp: [0, 4, 0], anim: 'head', boxes: [b(0, 0, [-4, -8, -4], [8, 8, 8], -0.5)] },
  { rp: [0, 13, 0], boxes: [b(0, 16, [-5, -10, -5], [10, 10, 10], -0.5)] },
  { rp: [0, 24, 0], boxes: [b(0, 36, [-6, -12, -6], [12, 12, 12], -0.5)] },
  { rp: [5, 6, 0], rot: [0, 0, 1], boxes: [b(32, 0, [-1, 0, -1], [12, 2, 2], -0.5)] },
  { rp: [-5, 6, 0], rot: [0, PI, -1], boxes: [b(32, 0, [-1, 0, -1], [12, 2, 2], -0.5)] },
];
const SQUID: PartDef[] = [
  { rp: [0, 8, 0], boxes: [b(0, 0, [-6, -8, -6], [12, 16, 12])] },
  ...Array.from({ length: 8 }, (_, i): PartDef => {
    const a = (i * PI * 2) / 8;
    return { rp: [Math.cos(a) * 5, 15, Math.sin(a) * 5], rot: [0, -a + PI / 2, 0], boxes: [b(48, 0, [-1, 0, -1], [2, 18, 2])] };
  }),
];
const BAT: PartDef[] = [
  { rp: [0, 0, 0], anim: 'head', boxes: [b(0, 0, [-3, -3, -3], [6, 6, 6]), b(24, 0, [-4, -6, -2], [3, 4, 1]), b(24, 0, [1, -6, -2], [3, 4, 1], 0, true)] },
  { rp: [0, 0, 0], boxes: [b(0, 16, [-3, 4, -3], [6, 12, 6]), b(0, 34, [-5, 16, 0], [10, 6, 1])] },
  { rp: [0, 0, 0], boxes: [b(42, 0, [-12, 1, 1.5], [10, 16, 1])], children: [{ rp: [-12, 1, 1.5], boxes: [b(24, 16, [-8, 1, 0], [8, 12, 1])] }] },
  { rp: [0, 0, 0], boxes: [b(42, 0, [2, 1, 1.5], [10, 16, 1], 0, true)], children: [{ rp: [12, 1, 1.5], boxes: [b(24, 16, [0, 1, 0], [8, 12, 1], 0, true)] }] },
];
const OCELOT: PartDef[] = [
  { rp: [0, 15, -9], anim: 'head', boxes: [b(0, 0, [-2.5, -2, -3], [5, 4, 5]), b(0, 24, [-1.5, 0, -4], [3, 2, 2]), b(0, 10, [-2, -3, 0], [1, 1, 2]), b(6, 10, [1, -3, 0], [1, 1, 2])] },
  { rp: [0, 12, -10], rot: [PI / 2, 0, 0], boxes: [b(20, 0, [-2, 3, -8], [4, 16, 6])] },
  { rp: [0, 15, 8], rot: [0.9, 0, 0], boxes: [b(0, 15, [-0.5, 0, 0], [1, 8, 1])] },
  { rp: [0, 20, 14], rot: [1.7, 0, 0], boxes: [b(4, 15, [-0.5, 0, 0], [1, 8, 1])] },
  { rp: [1.1, 18, 5], anim: 'legA', boxes: [b(8, 13, [-1, 0, 1], [2, 6, 2])] },
  { rp: [-1.1, 18, 5], anim: 'legB', boxes: [b(8, 13, [-1, 0, 1], [2, 6, 2])] },
  { rp: [1.2, 13.8, -5], anim: 'legB', boxes: [b(40, 0, [-1, 0, 0], [2, 10, 2])] },
  { rp: [-1.2, 13.8, -5], anim: 'legA', boxes: [b(40, 0, [-1, 0, 0], [2, 10, 2])] },
];
const SILVERFISH: PartDef[] = (() => {
  const S: V3[] = [[3, 2, 2], [4, 3, 2], [6, 4, 3], [3, 3, 3], [2, 2, 3], [2, 1, 2], [1, 1, 2]];
  const T: [number, number][] = [[0, 0], [0, 4], [0, 9], [0, 16], [0, 22], [11, 0], [13, 4]];
  let z = -3.5;
  return S.map((s, i) => {
    const p: PartDef = { rp: [0, 24 - s[1], z], boxes: [b(T[i]![0], T[i]![1], [s[0] * -0.5, 0, s[2] * -0.5], s)] };
    if (i < S.length - 1) z += (s[2] + S[i + 1]![2]) * 0.5;
    return p;
  });
})();
const BLAZE: PartDef[] = [
  { rp: [0, 0, 0], anim: 'head', boxes: [b(0, 0, [-4, -4, -4], [8, 8, 8])] },
  ...Array.from({ length: 12 }, (_, i): PartDef => {
    const layer = Math.floor(i / 4), a = (i % 4) * (PI / 2) + (layer === 1 ? PI / 4 : 0);
    const radius = [9, 7, 5][layer]!, y = [-2, 2, 11][layer]!;
    return { rp: [Math.cos(a) * radius, y, Math.sin(a) * radius], boxes: [b(0, 16, [0, 0, 0], [2, 8, 2])] };
  }),
];
const GHAST: PartDef[] = [
  { rp: [0, 8, 0], boxes: [b(0, 0, [-8, -8, -8], [16, 16, 16])] },
  ...Array.from({ length: 9 }, (_, j): PartDef => ({
    rp: [((j % 3) - (Math.floor(j / 3) % 2) * 0.5 + 0.25 - 1) * 5, 15, (Math.floor(j / 3) - 1) * 5], boxes: [b(0, 0, [-1, 0, -1], [2, 8 + (j * 5) % 7, 2])],
  })),
];

const FLEECE: V3[] = [[1, 1, 1], [0.85, 0.5, 0.2], [0.7, 0.3, 0.85], [0.4, 0.6, 0.85], [0.9, 0.9, 0.2], [0.5, 0.8, 0.1], [0.95, 0.5, 0.65], [0.3, 0.3, 0.3],
  [0.6, 0.6, 0.6], [0.3, 0.5, 0.6], [0.5, 0.25, 0.7], [0.2, 0.3, 0.7], [0.4, 0.3, 0.2], [0.4, 0.5, 0.2], [0.6, 0.2, 0.2], [0.1, 0.1, 0.1]];
const baby = (m: MobLook) => (m.baby ? 0.5 : 1);
const VILLAGER_TEX = ['farmer', 'librarian', 'priest', 'smith', 'butcher'];
const zombie = biped({ arms: [-PI / 2, 0, 0], hat: true });
const skeleton = biped({ armW: 2, legW: 2, legX: 2 });

/** normalized entity type (1.7.10 EntityList names and 1.12.2 registry names) -> model */
const MODELS: Record<string, ModelDef> = {
  villager: { tex: (m) => `villager/${VILLAGER_TEX[m.profession ?? 0] ?? 'villager'}`, parts: VILLAGER, scale: (m) => 0.9375 * baby(m) },
  witch: { tex: () => 'witch', parts: WITCH, scale: () => 0.9375 },
  zombie: { tex: () => 'zombie/zombie', parts: zombie, scale: baby },
  zombievillager: { tex: () => 'zombie/zombie', parts: zombie, scale: baby },
  husk: { tex: () => 'zombie/zombie', parts: zombie, scale: (m) => 1.0625 * baby(m) },
  giant: { tex: () => 'zombie/zombie', parts: zombie, scale: () => 6 },
  pigzombie: { tex: () => 'zombie_pigman', parts: zombie, scale: baby },
  zombiepigman: { tex: () => 'zombie_pigman', parts: zombie, scale: baby },
  skeleton: { tex: (m) => (m.wither ? 'skeleton/wither_skeleton' : 'skeleton/skeleton'), parts: skeleton, scale: (m) => (m.wither ? 1.2 : 1) },
  witherskeleton: { tex: () => 'skeleton/wither_skeleton', parts: skeleton, scale: () => 1.2 },
  stray: { tex: () => 'skeleton/skeleton', parts: skeleton },
  creeper: { tex: () => 'creeper/creeper', parts: CREEPER },
  spider: { tex: () => 'spider/spider', parts: SPIDER, swing: 0 },
  cavespider: { tex: () => 'spider/cave_spider', parts: SPIDER, scale: () => 0.7, swing: 0 },
  enderman: { tex: () => 'enderman/enderman', parts: ENDERMAN, swing: 0.5 },
  slime: { tex: () => 'slime/slime', parts: SLIME_IN, scale: (m) => m.size ?? 1, layers: [{ tex: 'slime/slime', parts: SLIME_OUT, translucent: true }], swing: 0 },
  lavaslime: { tex: () => 'slime/magmacube', parts: MAGMA, scale: (m) => m.size ?? 1, swing: 0 },
  magmacube: { tex: () => 'slime/magmacube', parts: MAGMA, scale: (m) => m.size ?? 1, swing: 0 },
  pig: { tex: () => 'pig/pig', parts: PIG, scale: baby },
  cow: { tex: () => 'cow/cow', parts: COW, scale: baby },
  mushroomcow: { tex: () => 'cow/mooshroom', parts: COW, scale: baby },
  mooshroom: { tex: () => 'cow/mooshroom', parts: COW, scale: baby },
  sheep: {
    tex: () => 'sheep/sheep', parts: SHEEP, scale: baby,
    layers: [{ tex: 'sheep/sheep_fur', parts: SHEEP_FUR, tint: (m) => (m.sheared ? null : new THREE.Color().setRGB(...(FLEECE[m.color ?? 0] ?? FLEECE[0]!), THREE.SRGBColorSpace).getHex()) }],
  },
  chicken: { tex: () => 'chicken', parts: CHICKEN, scale: baby },
  wolf: { tex: () => 'wolf/wolf', parts: WOLF, scale: baby },
  ozelot: { tex: () => 'cat/ocelot', parts: OCELOT, scale: (m) => 0.8 * baby(m) },
  ocelot: { tex: () => 'cat/ocelot', parts: OCELOT, scale: (m) => 0.8 * baby(m) },
  villagergolem: { tex: () => 'iron_golem', parts: IRON_GOLEM, swing: 0.6 },
  irongolem: { tex: () => 'iron_golem', parts: IRON_GOLEM, swing: 0.6 },
  snowman: { tex: () => 'snowman', parts: SNOWMAN, swing: 0 },
  snowgolem: { tex: () => 'snowman', parts: SNOWMAN, swing: 0 },
  squid: { tex: () => 'squid', parts: SQUID, lift: 9, swing: 0 },
  bat: { tex: () => 'bat', parts: BAT, scale: () => 0.35, swing: 0 },
  silverfish: { tex: () => 'silverfish', parts: SILVERFISH, swing: 0 },
  blaze: { tex: () => 'blaze', parts: BLAZE, swing: 0 },
  ghast: { tex: () => 'ghast/ghast', parts: GHAST, scale: () => 4.5, lift: 6, swing: 0 },
};
export const mobModelKey = (type: string) => type.toLowerCase().replace(/[^a-z0-9]/g, '');
export const hasMobModel = (type: string) => !!MODELS[mobModelKey(type)];

// ------------------------------------------------------------------ textures & materials (shared, reference counted)
type TextureWaiter = { ready: (t: THREE.Texture) => void; failed?: () => void };
type MaterialReady = (m: THREE.MeshBasicMaterial, tw: number, th: number) => void;
/** loads mob textures from the resources' GUI image endpoint; `available(key)` tells which ones exist */
export class MobTextures {
  private cache = new Map<string, { tex: THREE.Texture | null; waiters: Set<TextureWaiter>; refs: number }>();
  private mats = new Map<string, { mat: THREE.MeshBasicMaterial; texPath: string; tw: number; th: number; waiters: Set<MaterialReady>; refs: number; cancelTexture?: () => void }>();
  private failed = new Set<string>();
  base = '';
  keys = new Set<string>();
  set(base: string, keys: readonly string[]) {
    if (base === this.base && keys.length === this.keys.size && keys.every(k => this.keys.has(k))) return false;
    this.base = base;
    this.keys = new Set(keys);
    this.dispose();
    return true;
  }
  available(path: string) { return !!this.base && this.keys.has(`minecraft:entity/${path}`) && !this.failed.has(path); }
  acquire(path: string, cb: (t: THREE.Texture) => void, onError?: () => void): void | (() => void) {
    const key = `minecraft:entity/${path}`;
    let e = this.cache.get(key);
    if (!e) {
      const entry = { tex: null as THREE.Texture | null, waiters: new Set<TextureWaiter>(), refs: 0 };
      e = entry;
      this.cache.set(key, entry);
      new THREE.TextureLoader().load(`${this.base}&t=${encodeURIComponent(key)}`, (t) => {
        if (this.cache.get(key) !== entry) { t.dispose(); return; }
        t.magFilter = THREE.NearestFilter; t.minFilter = THREE.NearestFilter; t.generateMipmaps = false; t.flipY = false;
        t.colorSpace = THREE.SRGBColorSpace; t.needsUpdate = true;
        entry.tex = t;
        for (const w of entry.waiters) w.ready(t);
        entry.waiters.clear();
      }, undefined, () => {
        if (this.cache.get(key) !== entry) return;
        this.failed.add(path);
        for (const w of entry.waiters) w.failed?.();
        entry.waiters.clear();
      });
    }
    e.refs++;
    const waiter = { ready: cb, failed: onError };
    if (e.tex) cb(e.tex);
    else if (this.failed.has(path)) onError?.();
    else e.waiters.add(waiter);
    return () => { e.waiters.delete(waiter); };
  }
  release(path: string) {
    const key = `minecraft:entity/${path}`;
    const e = this.cache.get(key);
    if (!e || --e.refs > 0) return;
    this.cache.delete(key);
    e.waiters.clear();
    e.tex?.dispose();
    e.tex = null;
  }
  acquireMaterial(texPath: string, opts: { tint?: number | null; translucent?: boolean }, cb: MaterialReady): () => void {
    const mKey = `${texPath}|${opts.translucent ? 1 : 0}|${opts.tint ?? ''}`;
    let me = this.mats.get(mKey);
    if (!me) {
      const mat = new THREE.MeshBasicMaterial({
        alphaTest: opts.translucent ? 0.02 : 0.5,
        transparent: !!opts.translucent,
        opacity: opts.translucent ? 0.6 : 1,
        side: THREE.DoubleSide,
        depthWrite: !opts.translucent,
        visible: false,
        ...(opts.tint !== undefined && opts.tint !== null ? { color: opts.tint } : {}),
      });
      const entry = { mat, texPath, tw: 64, th: 32, waiters: new Set<MaterialReady>(), refs: 0 };
      me = entry;
      this.mats.set(mKey, entry);
      me.cancelTexture = this.acquire(texPath, (tex) => {
        if (this.mats.get(mKey) !== entry) return;
        entry.tw = (tex.image as { width?: number })?.width || 64;
        entry.th = (tex.image as { height?: number })?.height || 32;
        mat.map = tex;
        mat.visible = true;
        mat.needsUpdate = true;
        for (const w of entry.waiters) w(mat, entry.tw, entry.th);
        entry.waiters.clear();
      }, () => entry.waiters.clear()) || undefined;
    }
    me.refs++;
    if (me.mat.map) cb(me.mat, me.tw, me.th);
    else if (!this.failed.has(texPath)) me.waiters.add(cb);
    let released = false;
    return () => {
      if (released || this.mats.get(mKey) !== me) return;
      released = true;
      me.waiters.delete(cb);
      if (--me.refs > 0) return;
      this.mats.delete(mKey);
      me.cancelTexture?.();
      me.mat.dispose();
      this.release(texPath);
    };
  }
  dispose() {
    for (const me of this.mats.values()) { me.waiters.clear(); me.cancelTexture?.(); me.mat.dispose(); }
    this.mats.clear();
    for (const e of this.cache.values()) { e.waiters.clear(); e.tex?.dispose(); }
    this.cache.clear();
    this.failed.clear();
  }
}

const geoCache = new Map<string, THREE.BufferGeometry>();
function cachedBox(d: BoxDef, tw: number, th: number) {
  const k = `${d.uv[0]},${d.uv[1]},${d.o[0]},${d.o[1]},${d.o[2]},${d.s[0]},${d.s[1]},${d.s[2]},${d.inf ?? 0},${d.mirror ? 1 : 0}|${tw}|${th}`;
  let g = geoCache.get(k);
  if (!g) { g = boxGeometry(d, tw, th); if (geoCache.size < 4000) geoCache.set(k, g); }
  return g;
}

export function disposeMobGeoCache() {
  for (const g of geoCache.values()) g.dispose();
  geoCache.clear();
}

interface LivePart { obj: THREE.Object3D; base: V3; anim?: Anim }

/** one mob: model group placed/rotated/animated by update() */
export class MobModel {
  readonly group = new THREE.Group();
  private root = new THREE.Group();
  private parts: LivePart[] = [];
  private subscriptions: (() => void)[] = [];
  private buildSeq = 0;
  private def: ModelDef;
  private swing = 0;
  private amount = 0;
  private last: THREE.Vector3 | null = null;
  private lookKey = '';
  private poseDirty = true;
  private lastYaw = NaN;
  private lastHeadYaw = NaN;
  private lastPitch = NaN;

  constructor(type: string, private textures: MobTextures, look: MobLook = {}, private fallback?: THREE.Mesh) {
    this.def = MODELS[mobModelKey(type)]!;
    this.group.add(this.root);
    if (fallback) this.group.add(fallback);
    this.setLook(look);
  }

  /** (re)build for a new look (texture per profession, sheep colour, size) */
  setLook(look: MobLook) {
    const key = `${look.profession ?? ''}|${look.color ?? ''}|${look.sheared ? 1 : 0}|${look.baby ? 1 : 0}|${look.wither ? 1 : 0}|${look.villager ? 1 : 0}|${look.size ?? ''}`;
    if (key === this.lookKey) return;
    this.lookKey = key;
    this.clear();
    const seq = ++this.buildSeq;
    const s = this.def.scale?.(look) ?? 1;
    this.root.visible = false;
    if (this.fallback) this.fallback.visible = true;
    this.root.scale.setScalar(s / 16);
    this.root.position.y = (1.501 + (this.def.lift ?? 0) / 16) * s;
    const build = (parts: PartDef[], texPath: string, opts: { tint?: number | null; translucent?: boolean }, base = false) => {
      if (!this.textures.available(texPath)) return;
      const unsubscribe = this.textures.acquireMaterial(texPath, opts, (mat, tw, th) => {
        if (seq !== this.buildSeq) return;
        const add = (p: PartDef, parent: THREE.Object3D) => {
          const o = new THREE.Group();
          o.position.set(p.rp[0], -p.rp[1], -p.rp[2]);
          const base: V3 = p.rot ?? [0, 0, 0];
          o.rotation.set(base[0], -base[1], -base[2], 'ZYX');
          for (const bx of p.boxes) {
            const mesh = new THREE.Mesh(cachedBox(bx, tw, th), mat);
            mesh.matrixAutoUpdate = false;
            o.add(mesh);
          }
          if (!p.anim) {
            o.updateMatrix();
            o.matrixAutoUpdate = false;
          }
          parent.add(o);
          this.parts.push({ obj: o, base, anim: p.anim });
          for (const c of p.children ?? []) add(c, o);
        };
        for (const p of parts) add(p, this.root);
        if (base) {
          this.root.visible = true;
          if (this.fallback) this.fallback.visible = false;
        }
        this.poseDirty = true;
      });
      this.subscriptions.push(unsubscribe);
    };
    build(this.def.parts, this.def.tex(look), {}, true);
    for (const l of this.def.layers ?? []) {
      const tint = l.tint?.(look);
      if (l.tint && tint === null) continue; // e.g. a sheared sheep has no fleece
      build(l.parts, l.tex, { tint, translucent: l.translucent });
    }
  }

  /** textures of this mob exist in the resources (else the caller keeps the plain box) */
  static usable(type: string, textures: MobTextures, look: MobLook = {}) {
    const d = MODELS[mobModelKey(type)];
    return !!d && textures.available(d.tex(look));
  }

  update(pos: THREE.Vector3, yaw: number, headYaw: number, pitch: number, dt: number) {
    if (!this.group.position.equals(pos)) this.group.position.copy(pos);
    const rotY = (-yaw * PI) / 180;
    if (Math.abs(this.group.rotation.y - rotY) > 1e-5) this.group.rotation.y = rotY;
    let moved = false;
    if (this.last) {
      const d = Math.hypot(pos.x - this.last.x, pos.z - this.last.z);
      moved = d > 1e-4;
      if (moved) this.swing += d * 6;
      const target = Math.min(1, dt > 0 ? d / dt / 4.3 : 0);
      this.amount += (target - this.amount) * Math.min(1, dt * 10);
      if (this.amount < 1e-4) this.amount = 0;
      this.last.copy(pos);
    } else {
      this.last = pos.clone();
    }
    const lookChanged = yaw !== this.lastYaw || headYaw !== this.lastHeadYaw || pitch !== this.lastPitch;
    if (!moved && this.amount === 0 && !lookChanged && !this.poseDirty) return;
    this.lastYaw = yaw;
    this.lastHeadYaw = headYaw;
    this.lastPitch = pitch;
    this.poseDirty = false;
    const k = this.def.swing ?? 1;
    const a = Math.cos(this.swing * 0.6662) * 1.4 * this.amount * k;
    const net = (((headYaw - yaw + 540) % 360) - 180) * (PI / 180);
    for (const p of this.parts) {
      if (!p.anim) continue;
      let rx = p.base[0];
      let ry = p.base[1];
      if (p.anim === 'legA' || p.anim === 'armB') rx += a;
      else if (p.anim === 'legB' || p.anim === 'armA') rx -= a;
      else if (p.anim === 'head') { ry += Math.max(-1.3, Math.min(1.3, net)); rx += (Math.max(-60, Math.min(60, pitch)) * PI) / 180; }
      p.obj.rotation.x = rx;
      p.obj.rotation.y = -ry;
    }
  }

  private clear() {
    this.buildSeq++;
    this.poseDirty = true;
    for (const c of this.root.children.slice()) this.root.remove(c);
    this.parts = [];
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
  }

  dispose() { this.clear(); this.group.removeFromParent(); }
}

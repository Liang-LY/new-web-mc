// Manual looks for mod blocks that have no blockstate/model files (1.7.10 mods draw their blocks in code, so the
// imported resources cannot say which texture belongs to which block). Generic helpers, nothing mod-specific:
// - textureGroups: textures grouped by file name ("<base>_top", "<base>_side", "<base>_front", "<base>_bottom"),
//   a file without such a suffix is a one-texture group used on every face;
// - rankGroups: groups ordered for one block by its mod namespace and the words of its registry / display name.
// Suggestions are only offered: a look is used after the user confirms it (or picks textures by hand).

export type LookFace = 'top' | 'bottom' | 'side' | 'front';
export const LOOK_FACES: readonly LookFace[] = ['top', 'bottom', 'side', 'front'];
export type LookFaces = Partial<Record<LookFace, string>>;

/** a user-assigned look: texture keys (as in the resource library, e.g. "ironchest:iron_top") per face */
export interface ManualLook {
  /** block registry name as the server sends it (e.g. "IronChest:BlockIronChest") */
  block: string;
  /** metadata 0..15, or null = every metadata without its own entry */
  meta: number | null;
  faces: LookFaces;
}

/** automatic match of one mod block state (server: modMatch.ts), listed in the manual-looks panel */
export interface AutoLookMatch {
  block: string;
  meta: number;
  /** lang name found for it (null: only textures) */
  name: string | null;
  key: string | null;
  faces: LookFaces;
  /** 'guess' = metadata variant by lang-file order (shown as "推测") */
  how: 'exact' | 'pattern' | 'guess';
  /** switched off by the user (the match is shown so it can be switched on again) */
  off: boolean;
}

/** a user-assigned inventory icon for a mod item (mods draw many items in code too): one texture key of the library */
export interface ManualItemLook {
  /** item registry name as the server sends it (e.g. "chisel:chisel") */
  item: string;
  /** damage value, or null = every damage value without its own entry */
  meta: number | null;
  tex: string;
}
export const MAX_ITEM_META = 32767;

export interface TextureGroup {
  /** "ns:base" */
  id: string;
  ns: string;
  base: string;
  faces: LookFaces;
}

const FACE_PRI: Record<string, [LookFace, number]> = {
  top: ['top', 10],
  up: ['top', 10],
  bottom: ['bottom', 10],
  down: ['bottom', 10],
  side: ['side', 10],
  sides: ['side', 10],
  front: ['front', 10],
  face: ['front', 10],
  back: ['side', 5],
  rear: ['side', 5],
  west: ['side', 5],
  east: ['side', 5],
  south: ['side', 5],
  north: ['front', 5],
  end: ['top', 5],
};
const STATE_OFF = /^(?:off|inactive|idle|unlit)$/i;
const FACE_NAMES_ALT = 'top|up|bottom|down|sides?|front|face|back|rear|west|east|south|north|end';
const STATE_NAMES_ALT = 'off|inactive|idle|unlit|on|active|lit|working';
const FACE_STATE_RE = new RegExp(`^(.+)[_.-](${FACE_NAMES_ALT})[_.-](${STATE_NAMES_ALT})$`, 'i');
const STATE_FACE_RE = new RegExp(`^(.+)[_.-](${STATE_NAMES_ALT})[_.-](${FACE_NAMES_ALT})$`, 'i');
const FACE_SUFFIX_RE = new RegExp(`^(.+)[_.-](${FACE_NAMES_ALT})$`, 'i');
const STATE_SUFFIX_RE = new RegExp(`^(.+)[_.-](${STATE_NAMES_ALT})$`, 'i');
const CTM_SUFFIX_RE = /^(.+)[_.-]ctm$/i;
const DIR_FACE_RE = /^(top|bottom|side|front)\/(.+)$/;
const NOT_BLOCK = /^(gui|items?|entity|models?|armor|particles?|environment|misc|font|map|painting|colormap)\//;

/** texture keys ("ns:path", vanilla keys have no namespace and are left out) -> groups, sorted by id */
export function textureGroups(keys: Iterable<string>, max = 1500): TextureGroup[] {
  const groups = new Map<string, TextureGroup>();
  const facePri = new Map<TextureGroup, Partial<Record<LookFace, number>>>();
  const assignFace = (g: TextureGroup, face: LookFace, pri: number, key: string) => {
    let fp = facePri.get(g);
    if (!fp) { fp = {}; facePri.set(g, fp); }
    if ((fp[face] ?? -Infinity) < pri) { fp[face] = pri; g.faces[face] = key; }
  };
  for (const key of keys) {
    const i = key.indexOf(':');
    if (i <= 0) continue;
    const ns = key.slice(0, i), path = key.slice(i + 1);
    if (!path || NOT_BLOCK.test(path)) continue;
    let work = path;
    let stateBoost = 0;
    let m: RegExpExecArray | null;
    if ((m = CTM_SUFFIX_RE.exec(work)) && !m[1]!.endsWith('/')) {
      work = m[1]!;
      stateBoost = -4;
    }
    let base = work;
    let faceWord: string | null = null;
    if ((m = FACE_STATE_RE.exec(work))) {
      base = m[1]!; faceWord = m[2]!.toLowerCase(); stateBoost += STATE_OFF.test(m[3]!) ? 0 : -3;
    } else if ((m = STATE_FACE_RE.exec(work))) {
      base = m[1]!; faceWord = m[3]!.toLowerCase(); stateBoost += STATE_OFF.test(m[2]!) ? 0 : -3;
    } else if ((m = FACE_SUFFIX_RE.exec(work))) {
      base = m[1]!; faceWord = m[2]!.toLowerCase();
    } else if ((m = DIR_FACE_RE.exec(work))) {
      base = m[2]!; faceWord = m[1]!.toLowerCase();
    } else if ((m = STATE_SUFFIX_RE.exec(work))) {
      base = m[1]!; stateBoost += STATE_OFF.test(m[2]!) ? -2 : -6;
    }
    const id = `${ns}:${base}`;
    let g = groups.get(id);
    if (!g) {
      if (groups.size >= max) continue;
      g = { id, ns, base, faces: {} };
      groups.set(id, g);
    }
    if (faceWord) {
      const [face, pri] = FACE_PRI[faceWord]!;
      assignFace(g, face, pri + stateBoost, key);
      if (faceWord === 'end') assignFace(g, 'bottom', 4 + stateBoost, key);
    } else {
      assignFace(g, 'side', 12 + stateBoost, key);
    }
  }
  return [...groups.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const STOP = new Set(['block', 'blocks', 'tile', 'item', 'the', 'of', 'mod']);
/** "IronChest:BlockIronChest" -> ["iron", "chest", "iron", "chest"] (camel case and separators split, generic words dropped) */
export function words(s: string): string[] {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));
}

/**
 * groups worth suggesting for a block, best first: same namespace as the block's mod id (10); each word of the
 * group's base name found in the display name (3 - it differs per metadata, e.g. "Gold Chest") or only in the
 * registry path (2 - shared by all metadata); complete groups first (0.1 per face). Groups scoring below 3 are not
 * suggested (they can still be picked by hand).
 */
/** single textures (e.g. item textures) worth suggesting for an item, best first: same scoring as rankGroups, the
 *  file name (without "items/" etc.) as the base name */
export function rankTextures(reg: string, display: string, keys: readonly string[]): string[] {
  const groups: TextureGroup[] = keys.map((k) => {
    const i = k.indexOf(':');
    const path = k.slice(i + 1);
    return { id: k, ns: k.slice(0, i), base: path.slice(path.lastIndexOf('/') + 1), faces: { side: k } };
  });
  return rankGroups(reg, display, groups).map((g) => g.id);
}

export function rankGroups(reg: string, display: string, groups: readonly TextureGroup[]): TextureGroup[] {
  const i = reg.indexOf(':');
  const ns = (i > 0 ? reg.slice(0, i) : '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const regWords = new Set(words(i > 0 ? reg.slice(i + 1) : reg));
  const shown = new Set(words(display));
  const score = (g: TextureGroup) => {
    let s = ns && g.ns.replace(/[^a-z0-9]/g, '') === ns ? 10 : 0;
    for (const x of new Set(words(g.base))) s += shown.has(x) ? 3 : regWords.has(x) ? 2 : 0;
    return s + Object.keys(g.faces).length * 0.1;
  };
  return groups.map((g) => [g, score(g)] as const).filter(([, s]) => s >= 3)
    .sort((a, b) => b[1] - a[1] || a[0].id.localeCompare(b[0].id)).map(([g]) => g);
}

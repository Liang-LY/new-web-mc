// metadata -> blockstate properties for blocks whose mapping has been CHECKED.
//
// In 1.12 the server only sends "block id + 4-bit meta". Which meta means which facing/colour/... is decided
// by each block's Java code (getStateFromMeta); it is NOT in the resource files. Guessing would draw furnaces
// facing the wrong way, so only mappings with evidence are listed here. Every other block is drawn in the
// default state of its blockstate file and the UI says so ("状态映射未知：按默认状态显示").
//
// Only VANILLA blocks are mapped. Mod blocks are never specially adapted: they use the default state of their
// blockstate file (textures still come from the imported jar).
//
// Evidence:
//  - vanilla blocks: the real Forge 1.12.2 server. Each state was placed by NAME with /setblock and the id/meta the
//    client receives was read back (tests/fixtures/forge-1.12.2-meta-evidence.json; a unit test checks every
//    decoder against every recorded row). Meta values that were not observed decode to null (default look).
//
// Vanilla also draws many blocks from a blockstate FILE named after a property (wool meta 5 -> lime_wool.json,
// log -> birch_log.json, quartz lines -> quartz_column.json). That naming lives in the vanilla CLIENT code
// (BlockModelShapes: StateMap withName/withSuffix), which is not available here; `file` encodes that known rule and
// is marked 待验收 until a user imports the vanilla client jar and checks the looks. If a named file is missing the
// state simply gets no imported look (fallback colour), never another state's look.

export interface StateMapping {
  /** registry names this mapping applies to ("namespace:path"; vanilla without namespace) */
  test: RegExp;
  /** properties for a meta value; null = this meta was not observed / is not used (default look) */
  decode(meta: number): Record<string, string> | null;
  evidence: string;
  /** vanilla blocks drawn from a property-named blockstate file: the registry names (the file rule needs them) */
  registry?: string[];
  /** blockstate file (without namespace) for decoded properties, when it differs from the registry name */
  file?: (props: Record<string, string>) => string;
}

/** EnumFacing.HORIZONTALS order in 1.12 (getHorizontalIndex) */
const HORIZONTALS = ['south', 'west', 'north', 'east'] as const;
/** EnumFacing.getFront(index) order in 1.12 */
const FRONT = ['down', 'up', 'north', 'south', 'west', 'east'] as const;
const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'silver', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'] as const;
const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'] as const;

const REAL = '真实 Forge 1.12.2 服务器：按状态名 /setblock 放置后读回 id/meta（tests/fixtures/forge-1.12.2-meta-evidence.json）';
const FILE_RULE = '；文件名规则（原版客户端 withName/withSuffix）待导入原版客户端 jar 后验收';

/** a list lookup that gives null outside the observed range */
const pick = <T extends string>(list: readonly T[], i: number, n = list.length): T | null => (i >= 0 && i < n ? list[i]! : null);
const rx = (names: string[]) => new RegExp(`^(${names.join('|')})$`);

function vanilla(registry: string[], decode: (m: number) => Record<string, string> | null, evidence: string, file?: (p: Record<string, string>) => string): StateMapping {
  return file ? { test: rx(registry), decode, evidence: REAL + '；' + evidence + FILE_RULE, registry, file } : { test: rx(registry), decode, evidence: REAL + '；' + evidence };
}

const colored = (reg: string, observed: string) =>
  vanilla([reg], (m) => ({ color: COLORS[m & 15]! }), `color = meta（${observed}）`, (p) => `${p.color}_${reg}`);

const AXIS3 = ['y', 'x', 'z'] as const;

export const STATE_MAPPINGS: StateMapping[] = [
  // ---- vanilla, same-named blockstate file
  vanilla(['furnace', 'lit_furnace'], (m) => { const f = pick(FRONT, m & 7, 6); return f === 'north' || f === 'south' || f === 'west' || f === 'east' ? { facing: f } : null; },
    'facing：north 2 / south 3 / west 4 / east 5（四周空气时单独放置，避免自动转向）'),
  vanilla(['chest', 'trapped_chest'], (m) => { const f = pick(FRONT, m & 7, 6); return f === 'north' || f === 'south' || f === 'west' || f === 'east' ? { facing: f } : null; },
    'facing：north 2 / south 3 / west 4 / east 5（四周空气时单独放置；相邻有箱子/方块时服务器会自动转向）'),
  vanilla(['pumpkin', 'lit_pumpkin'], (m) => ({ facing: HORIZONTALS[m & 3]! }), 'facing = HORIZONTALS[meta & 3]：south 0 / west 1 / north 2 / east 3'),
  vanilla(['hay_block', 'bone_block', 'purpur_pillar'], (m) => { const a = pick(AXIS3, (m >> 2) & 3); return a ? { axis: a } : null; }, 'axis：y 0 / x 4 / z 8'),
  vanilla(['dispenser', 'dropper'], (m) => { const f = pick(FRONT, m & 7, 6); return f ? { facing: f } : null; }, 'facing = getFront(meta & 7)：down 0 / up 1 / north 2 / south 3 / west 4 / east 5（triggered 位读不到，不影响模型）'),
  vanilla(['observer'], (m) => { const f = m < 8 ? pick(FRONT, m, 6) : null; return f ? { facing: f, powered: 'false' } : null; }, 'facing = getFront(meta)，powered=false 时 0..5（powered 位未观察，按默认显示）'),
  vanilla(['sponge'], (m) => (m < 2 ? { wet: String(m === 1) } : null), 'wet：false 0 / true 1'),
  vanilla(
    ['oak_stairs', 'spruce_stairs', 'birch_stairs', 'jungle_stairs', 'acacia_stairs', 'dark_oak_stairs', 'stone_stairs', 'brick_stairs', 'stone_brick_stairs', 'nether_brick_stairs', 'sandstone_stairs', 'red_sandstone_stairs', 'quartz_stairs', 'purpur_stairs'],
    (m) => ({ facing: ['east', 'west', 'south', 'north'][m & 3]!, half: m & 4 ? 'top' : 'bottom', shape: 'straight' }),
    'oak_stairs：facing east 0 / west 1 / south 2 / north 3，half=top +4（其余原版楼梯同为 BlockStairs）；shape 由相邻方块决定、不在 meta 里，按 straight 显示',
  ),
  // ---- vanilla, property-named blockstate file
  vanilla(['log'], (m) => { const v = pick(WOODS, m & 3, 4); return v ? { variant: v, axis: ['y', 'x', 'z', 'none'][(m >> 2) & 3]! } : null; }, 'variant = meta & 3，axis：y 0 / x 4 / z 8 / none 12', (p) => `${p.variant}_log`),
  vanilla(['log2'], (m) => { const v = pick(['acacia', 'dark_oak'], m & 3); return v ? { variant: v, axis: ['y', 'x', 'z', 'none'][(m >> 2) & 3]! } : null; }, 'variant = meta & 3（acacia 0 / dark_oak 1），axis 同 log', (p) => `${p.variant}_log`),
  vanilla(['planks'], (m) => { const v = pick(WOODS, m); return v ? { variant: v } : null; }, 'variant：oak 0 … dark_oak 5', (p) => `${p.variant}_planks`),
  vanilla(['leaves'], (m) => ({ variant: WOODS[m & 3]!, decayable: String(!(m & 4)), check_decay: String(!!(m & 8)) }), 'variant = meta & 3，decayable=false +4，check_decay=true +8', (p) => `${p.variant}_leaves`),
  vanilla(['leaves2'], (m) => { const v = pick(['acacia', 'dark_oak'], m & 3); return v ? { variant: v, decayable: String(!(m & 4)), check_decay: String(!!(m & 8)) } : null; }, 'variant = meta & 3（acacia 0 / dark_oak 1）', (p) => `${p.variant}_leaves`),
  vanilla(['stone'], (m) => { const v = pick(['stone', 'granite', 'smooth_granite', 'diorite', 'smooth_diorite', 'andesite', 'smooth_andesite'], m); return v ? { variant: v } : null; }, 'variant：stone 0 … smooth_andesite 6', (p) => p.variant!),
  vanilla(['sand'], (m) => { const v = pick(['sand', 'red_sand'], m); return v ? { variant: v } : null; }, 'variant：sand 0 / red_sand 1', (p) => p.variant!),
  vanilla(['dirt'], (m) => { const v = pick(['dirt', 'coarse_dirt', 'podzol'], m); return v ? { variant: v, snowy: 'false' } : null; }, 'variant：dirt 0 / coarse_dirt 1 / podzol 2（snowy 由上方方块决定，按 false）', (p) => p.variant!),
  vanilla(['sandstone'], (m) => { const v = pick(['sandstone', 'chiseled_sandstone', 'smooth_sandstone'], m); return v ? { type: v } : null; }, 'type：0 / 1 / 2', (p) => p.type!),
  vanilla(['red_sandstone'], (m) => { const v = pick(['red_sandstone', 'chiseled_red_sandstone', 'smooth_red_sandstone'], m); return v ? { type: v } : null; }, 'type：0 / 1 / 2', (p) => p.type!),
  vanilla(['stonebrick'], (m) => { const v = pick(['stonebrick', 'mossy_stonebrick', 'cracked_stonebrick', 'chiseled_stonebrick'], m); return v ? { variant: v } : null; }, 'variant：0 … 3', (p) => p.variant!),
  vanilla(['prismarine'], (m) => { const v = pick(['prismarine', 'prismarine_bricks', 'dark_prismarine'], m); return v ? { variant: v } : null; }, 'variant：0 / 1 / 2', (p) => p.variant!),
  vanilla(['quartz_block'], (m) => {
    const v = pick(['default', 'chiseled', 'lines_y', 'lines_x', 'lines_z'], m);
    return v ? { variant: v, ...(v.startsWith('lines_') ? { axis: v.slice(6) } : {}) } : null;
  }, 'variant：default 0 / chiseled 1 / lines_y 2 / lines_x 3 / lines_z 4', (p) => (p.variant === 'chiseled' ? 'chiseled_quartz_block' : p.axis ? 'quartz_column' : 'quartz_block')),
  vanilla(['stone_slab'], (m) => {
    const v = pick(['stone', 'sandstone', '', 'cobblestone', 'brick', 'stone_brick', 'nether_brick', 'quartz'], m & 7);
    return v ? { variant: v, half: m & 8 ? 'top' : 'bottom' } : null; // index 2 (wood_old) not observed
  }, 'variant = meta & 7（2 未观察），half=top +8', (p) => `${p.variant}_slab`),
  // 1.12.2 red sandstone slab: registry name stone_slab2, blockstate file red_sandstone_slab (round 30: without this
  // it had no look in the 3D world and no inventory icon)
  vanilla(['stone_slab2'], (m) => { const v = pick(['red_sandstone'], m & 7); return v ? { variant: v, half: m & 8 ? 'top' : 'bottom' } : null; },
    'variant = meta & 7（red_sandstone 0），half=top +8（第三十轮实测 182:0 / 182:8）', (p) => `${p.variant}_slab`),
  vanilla(['wooden_slab'], (m) => { const v = pick(WOODS, m & 7); return v ? { variant: v, half: m & 8 ? 'top' : 'bottom' } : null; }, 'variant = meta & 7（oak 0 / birch 2 / dark_oak 5 实测，其余同 planks 顺序），half=top +8', (p) => `${p.variant}_slab`),
  colored('wool', '16 色全部实测'),
  colored('carpet', 'orange 1 / lime 5 / black 15 实测，同 wool'),
  colored('stained_hardened_clay', 'orange 1 / lime 5 / black 15 实测，同 wool'),
  colored('stained_glass', 'orange 1 / lime 5 / black 15 实测，同 wool'),
  colored('concrete', 'orange 1 / lime 5 / black 15 实测，同 wool'),
  colored('concrete_powder', 'orange 1 / lime 5 / black 15 实测，同 wool'),
];

export function findMapping(block: string): StateMapping | undefined {
  return STATE_MAPPINGS.find((m) => m.test.test(block));
}

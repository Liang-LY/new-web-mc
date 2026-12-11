import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { BlockRegistry, ItemRegistry } from '../../src/server/world/blocks.js';
import { creativeTabs } from '../../src/server/world/creative.js';
import { World } from '../../src/server/world/world.js';
import { eyesInWater } from '../../src/server/instance/stats.js';
import { findPath } from '../../src/server/physics/pathfind.js';
import { NO_INPUT, physicsTick, type PhysState } from '../../src/server/physics/physics.js';
import { world as webWorld } from '../../src/web/state/world.js';
import { versionSpecOf } from '../../src/shared/versions.js';

const require = createRequire(import.meta.url);
const mcData1201 = require('minecraft-data')('1.20.1');
const PChunk1201 = require('prismarine-chunk')('1.20.1');
const Vec3 = require('vec3');

describe('1.20.1 version capabilities & flattened registries', () => {
  it('exposes accurate capability flags for 1.20.1', () => {
    const spec = versionSpecOf('1.20.1');
    expect(spec.protocol).toBe(763);
    expect(spec.isFlattened).toBe(true);
    expect(spec.defaultMinY).toBe(-64);
    expect(spec.defaultWorldHeight).toBe(384);
    expect(spec.hasClickStateId).toBe(true);
    expect(spec.hasBlockActionSequence).toBe(true);
    expect(spec.hasMergedSpawnEntity).toBe(true);
    expect(spec.forgeHandshake).toBe('fml3');
    expect(spec.brandChannel).toBe('minecraft:brand');
  });

  it('resolves flattened blockStateIds accurately without bit shifting', () => {
    const reg = new BlockRegistry('1.20.1');
    const stone = reg.info(mcData1201.blocksByName.stone.defaultState);
    expect(stone.name).toBe('stone');
    expect(stone.collision).toBe('full');
    expect(stone.diggable).toBe(true);

    const deepslate = reg.info(mcData1201.blocksByName.deepslate.defaultState);
    expect(deepslate.name).toBe('deepslate');
    expect(deepslate.collision).toBe('full');
    expect(deepslate.diggable).toBe(true);

    const ore = reg.info(mcData1201.blocksByName.deepslate_iron_ore.defaultState);
    expect(ore.name).toBe('deepslate_iron_ore');
    expect(ore.collision).toBe('full');
    expect(ore.diggable).toBe(true);

    // cave_air and void_air have non-zero stateIds in 1.20.1 but must be treated as air
    const caveAirState = mcData1201.blocksByName.cave_air.defaultState;
    const voidAirState = mcData1201.blocksByName.void_air.defaultState;
    expect(caveAirState).toBeGreaterThan(0);
    expect(reg.isAirState(0)).toBe(true);
    expect(reg.isAirState(caveAirState)).toBe(true);
    expect(reg.isAirState(voidAirState)).toBe(true);
    expect(reg.info(caveAirState).collision).toBe('none');
    expect(reg.info(caveAirState).diggable).toBe(false);

    // Partial block collision via state offset (oak_slab)
    const oakSlab = mcData1201.blocksByName.oak_slab;
    const slabTop = reg.info(oakSlab.minStateId);
    const slabDouble = reg.info(oakSlab.maxStateId);
    expect(slabTop.name).toBe('oak_slab');
    expect(slabTop.collision).toBe('partial');
    expect(slabDouble.collision).toBe('full');

    // water_cauldron must NOT be misclassified as fluid
    const cauldron = reg.info(mcData1201.blocksByName.water_cauldron.defaultState);
    expect(cauldron.fluid).toBeNull();
    expect(cauldron.diggable).toBe(true);

    const water = reg.info(mcData1201.blocksByName.water.defaultState);
    expect(water.fluid).toBe('water');
    expect(water.diggable).toBe(false);

    // scaffolding & ladder are climbable
    expect(reg.info(mcData1201.blocksByName.scaffolding.defaultState).climbable).toBe(true);
    expect(reg.info(mcData1201.blocksByName.ladder.defaultState).climbable).toBe(true);
  });

  it('matches items to flattened block states by registry name instead of legacy id >> 4', () => {
    const blocks = new BlockRegistry('1.20.1');
    const items = new ItemRegistry('1.20.1');
    const deepslateOreItem = mcData1201.itemsByName.deepslate_iron_ore;
    const deepslateOreState = mcData1201.blocksByName.deepslate_iron_ore.defaultState;
    expect(blocks.matchesItem(deepslateOreState, deepslateOreItem.id, items)).toBe(true);
    expect(blocks.matchesItem(mcData1201.blocksByName.stone.defaultState, deepslateOreItem.id, items)).toBe(false);

    const pick = items.info(mcData1201.itemsByName.diamond_pickaxe.id, 42);
    expect(pick.name).toBe('minecraft:diamond_pickaxe');
    expect(pick.maxDurability).toBe(1561);
  });
});

describe('1.20.1 negative-Y world, TE, physics, pathfind & Web mirror', () => {
  it('decodes prismarine-chunk 1.20.1 sections across y = -64..319, block entities, physics, and A* pathing', () => {
    const blocks = new BlockRegistry('1.20.1');
    const world = new World(0, blocks);
    expect(world.minY).toBe(-64);
    expect(world.maxY).toBe(319);
    expect(world.sectionsCount).toBe(24);

    const deepslate = mcData1201.blocksByName.deepslate.defaultState;
    const bedrock = mcData1201.blocksByName.bedrock.defaultState;
    const ore = mcData1201.blocksByName.deepslate_iron_ore.defaultState;
    const chest = mcData1201.blocksByName.chest.defaultState;

    const chunk = new PChunk1201({ minY: -64, worldHeight: 384 });
    for (let x = 0; x < 16; x++) {
      for (let z = 0; z < 16; z++) {
        chunk.setBlockStateId(new Vec3(x, -64, z), bedrock);
        chunk.setBlockStateId(new Vec3(x, -60, z), deepslate);
      }
    }
    chunk.setBlockStateId(new Vec3(5, -59, 5), ore);
    chunk.setBlockStateId(new Vec3(6, -59, 6), chest);
    chunk.setBlockStateId(new Vec3(2, 319, 2), deepslate);

    const dumped: Buffer = chunk.dump();
    world.applyFlattenedChunk({ x: 0, z: 0, chunkData: dumped });
    world.setBlockEntitiesForChunk(0, 0, [
      { x: 6, y: -59, z: 6, type: 1, nbtData: { type: 'compound', name: '', value: {} } },
    ], true, (t) => (t === 1 ? 'minecraft:chest' : null));

    expect(world.columnStatus(0, 0)).toBe('loaded');
    expect(world.getState(0, -64, 0)).toBe(bedrock);
    expect(world.getState(4, -60, 4)).toBe(deepslate);
    expect(world.getState(5, -59, 5)).toBe(ore);
    expect(world.getState(2, 319, 2)).toBe(deepslate);
    expect(world.getState(0, -65, 0)).toBe(0);
    expect(world.getState(0, 320, 0)).toBe(0);
    expect(world.getBlockEntityId(6, -59, 6)).toBe('minecraft:chest');

    // Physics tick standing on negative-Y deepslate at y=-59 (block top at y=-59)
    const phys: PhysState = {
      pos: { x: 2.5, y: -59, z: 2.5 },
      vel: { x: 0, y: -0.08, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: false,
      collidedH: false,
      inWater: false,
    };
    const tick = physicsTick(world, phys, NO_INPUT);
    expect(tick.blocked).toBe('none');
    expect(phys.onGround).toBe(true);
    expect(phys.pos.y).toBeCloseTo(-59, 4);

    // A* pathfind on deepslate at y = -59
    const pr = findPath(world, { x: 2.5, y: -59, z: 2.5 }, { x: 10, y: -59, z: 10 }, 1);
    expect(pr.ok).toBe(true);
    expect(pr.path.length).toBeGreaterThan(2);
    expect(pr.path[0]!.y).toBe(-59);

    // Breaking a block into cave_air increments airTransitionCount and removes TE
    const caveAir = mcData1201.blocksByName.cave_air.defaultState;
    expect(world.setBlock(6, -59, 6, caveAir)).toBe(true);
    expect(world.hasBlockEntity(6, -59, 6)).toBe(false);
    expect(world.airTransitionCount(6, -59, 6)).toBe(1);
  });

  it('isolates Forge FML3 block-ID maps from flattened blockStateIds and handles submerged blocks cleanly', () => {
    const reg = new BlockRegistry('1.20.1');
    expect(reg.hasVanillaBlock('deepslate_iron_ore')).toBe(true);
    expect(reg.hasVanillaBlock('minecraft:copper_ore')).toBe(true);
    expect(reg.hasVanillaBlock('not_a_real_block')).toBe(false);

    // Block-ID registry entry 2050 must NOT collide with vanilla blockStateId 2050 or fabricate unmapped high states
    reg.setForgeBlocks(new Map([[2050, 'example1201:custom_block']]));
    const st2050 = reg.info(2050);
    expect(st2050.name).not.toBe('example1201:custom_block');
    expect(reg.info(99999).name).toBe('unknown:99999');

    // Submerged aquatic flora & bubble_column count as water for eyesInWater while seagrass remains diggable
    const seagrassState = mcData1201.blocksByName.seagrass.defaultState;
    const seagrassInfo = reg.info(seagrassState);
    expect(seagrassInfo.fluid).toBe('water');
    expect(seagrassInfo.diggable).toBe(true);

    const w = new World(0, reg);
    const ch = new PChunk1201({ minY: -64, worldHeight: 384 });
    ch.setBlockStateId(new Vec3(1, -60, 1), mcData1201.blocksByName.bubble_column.defaultState);
    w.applyFlattenedChunk({ x: 0, z: 0, chunkData: ch.dump() });
    expect(eyesInWater(w, { x: 1.5, y: -61.5, z: 1.5 }, false)).toBe(true);
  });

  it('builds populated flattened 1.20.1 creative inventory tabs', () => {
    const items = new ItemRegistry('1.20.1');
    const tabs = creativeTabs(items);
    const building = tabs.find((t) => t.id === 'buildingBlocks')!;
    const tools = tabs.find((t) => t.id === 'tools')!;
    expect(building.icon).toBeUndefined(); // icons come from resource packs, not hardcoded fallback
    expect(building.items.some((i) => i.registry === 'minecraft:deepslate')).toBe(true);
    expect(building.items.some((i) => i.registry === 'minecraft:bricks')).toBe(true);
    expect(tools.items.some((i) => i.registry === 'minecraft:netherite_sword')).toBe(false);
    expect(tools.items.some((i) => i.registry === 'minecraft:netherite_pickaxe')).toBe(true);
    expect(tabs.find((t) => t.id === 'combat')!.items.some((i) => i.registry === 'minecraft:netherite_sword')).toBe(true);
  });

  it('tracks negative-Y sections cleanly in browser WorldMirror', () => {
    webWorld.reset('inst_1201', 0, -64, 384);
    expect(webWorld.minY).toBe(-64);
    expect(webWorld.sectionsCount).toBe(24);
    const sec0 = new Uint16Array(4096);
    sec0[0] = 22450; // (0, -64, 0)
    const b64 = Buffer.from(sec0.buffer).toString('base64');
    webWorld.addChunk(0, 0, [{ y: 0, data: b64 }]);
    expect(webWorld.get(0, -64, 0)).toBe(22450);
    expect(webWorld.get(0, -63, 0)).toBe(0);
    expect(webWorld.get(0, -65, 0)).toBe(0);
    webWorld.setBlocks([[1, -60, 1, 126]]);
    expect(webWorld.get(1, -60, 1)).toBe(126);
  });
});

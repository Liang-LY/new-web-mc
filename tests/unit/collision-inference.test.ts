import { describe, expect, it } from 'vitest';
import { inferBlockCollision } from '../../src/server/resources/importer';
import { BlockRegistry } from '../../src/server/world/blocks';
import { findPath } from '../../src/server/physics/pathfind';
import { World } from '../../src/server/world/world';
import { chunkPacket, flat, S } from './helpers';

describe('Phase 2: Three-tier resource collision inference & path avoidance', () => {
  it('classifies forge:fluid as hazard fluid, cross plants as soft passable, and empty/builtin/TESR as unknown (never passable)', () => {
    const blockstates = new Map<string, unknown>([
      ['testmod:pyrotheum', { variants: { normal: { model: 'forge:fluid' } } }],
      ['testmod:mystic_flower', { variants: { normal: { model: 'testmod:block/mystic_flower' } } }],
      ['testmod:mana_pool', { variants: { normal: { model: 'testmod:block/mana_pool' } } }],
      ['testmod:cable', { variants: { normal: { model: 'testmod:block/cable' } } }],
    ]);
    const models = new Map<string, any>([
      ['testmod:mystic_flower', { parent: 'block/cross', textures: { cross: 'testmod:blocks/flower' } }],
      ['testmod:mana_pool', { parent: 'block/block', elements: [] }], // TESR block has empty elements -> must stay unknown!
      ['testmod:cable', { parent: 'block/block', elements: [{ from: [6, 6, 6], to: [10, 10, 10] }] }],
    ]);

    const inf = inferBlockCollision(blockstates, models);
    expect(inf.get('testmod:pyrotheum')).toBe('fluid_hazard');
    expect(inf.get('testmod:mystic_flower')).toBe('assumed_none');
    expect(inf.get('testmod:mana_pool')).toBe('unknown');
    expect(inf.has('testmod:cable')).toBe(false);

    const reg = new BlockRegistry('1.12.2');
    reg.setForgeBlocks(new Map([
      [1, 'minecraft:stone'],
      [300, 'testmod:pyrotheum'],
      [301, 'testmod:mystic_flower'],
      [302, 'testmod:mana_pool'],
      [303, 'testmod:solid_unmodeled'],
    ]));
    reg.setInferredCollisions(inf);

    expect(reg.info(S(300))).toMatchObject({ fluid: 'mod_hazard', collision: 'none', collisionSource: 'inferred' });
    expect(reg.info(S(301))).toMatchObject({ collision: 'none', collisionSource: 'inferred_soft' });
    expect(reg.info(S(302))).toMatchObject({ collision: 'unknown', collisionSource: 'unknown' });
    expect(reg.info(S(303))).toMatchObject({ collision: 'full', collisionSource: 'assumed' });

    // Pathfinding avoids mod_hazard liquid and suspect blocks cleanly
    const w = new World(0, reg);
    w.applyMapChunk(chunkPacket(0, 0, (x, y, z) => {
      if (y === 6 && x === 2 && z === 2) return S(300); // pyrotheum at (2,6,2)
      return flat(x, y, z);
    }), true);
    const pr = findPath(w, { x: 1.5, y: 6, z: 2.5 }, { x: 3, y: 6, z: 2 }, 0);
    expect(pr.ok).toBe(true);
    expect(pr.path.some((p) => p.x === 2 && p.z === 2)).toBe(false);
  });
});

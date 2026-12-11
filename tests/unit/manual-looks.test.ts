// Manual looks for mod blocks without model files (round 25): texture groups from file names, ranking for a block,
// the look in the atlas (faces, per metadata / all metadata, missing textures) and persistence in the library.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { rankGroups, textureGroups, words } from '../../src/shared/looks';
import { buildAppearance, lookFor, newStore, textureKey } from '../../src/server/resources/appearance';
import { ResourceLibrary } from '../../src/server/resources/library';

// the 24 block textures of ironchest-1.7.10-6.0.62.742-universal.jar (as stored by the importer: textureKey)
const TYPES = ['iron', 'gold', 'diamond', 'copper', 'silver', 'crystal', 'obsidian', 'dirtchest9000'];
const IRONCHEST = TYPES.flatMap((t) => ['top', 'side', 'front'].map((f) => textureKey(`ironchest:blocks/${t}_${f}`)));
const tile = (v: number) => new Uint8Array(16 * 16 * 4).fill(v);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mlook-'));

describe('texture groups + suggestions', () => {
  it('groups <base>_top/_side/_front files; vanilla textures and non-block folders are left out', () => {
    expect(IRONCHEST[0]).toBe('ironchest:iron_top');
    const g = textureGroups([...IRONCHEST, 'stone', 'othermod:copper_ore', 'othermod:gui/panel', 'othermod:machine-bottom', 'othermod:machine.up']);
    expect(g.map((x) => x.id)).toEqual([...TYPES.map((t) => `ironchest:${t}`).sort(), 'othermod:copper_ore', 'othermod:machine']);
    expect(g.find((x) => x.id === 'ironchest:iron')!.faces).toEqual({ top: 'ironchest:iron_top', side: 'ironchest:iron_side', front: 'ironchest:iron_front' });
    expect(g.find((x) => x.id === 'othermod:copper_ore')!.faces).toEqual({ side: 'othermod:copper_ore' }); // one texture: every face
    expect(g.find((x) => x.id === 'othermod:machine')!.faces).toEqual({ bottom: 'othermod:machine-bottom', top: 'othermod:machine.up' });
  });

  it('ranks groups of the block’s mod first, then shared words; unrelated groups are not suggested', () => {
    expect(words('IronChest:BlockIronChest')).toEqual(['iron', 'chest', 'iron', 'chest']);
    const g = textureGroups([...IRONCHEST, 'othermod:copper_ore', 'othermod:iron_casing']);
    const r = rankGroups('IronChest:BlockIronChest', 'Iron Chest', g).map((x) => x.id);
    expect(r[0]).toBe('ironchest:iron');
    expect(r.slice(1).sort()).toEqual([...TYPES.filter((t) => t !== 'iron').map((t) => `ironchest:${t}`), 'othermod:iron_casing'].sort());
    expect(r.indexOf('othermod:iron_casing')).toBe(r.length - 1); // shared word only: after the mod's own groups
    expect(r).not.toContain('othermod:copper_ore');
    expect(rankGroups('IronChest:BlockIronChest', 'Gold Chest', g)[0]!.id).toBe('ironchest:gold'); // display name decides
  });

  it('groups state-suffixed faces (_front_off/_front_on), directional aliases (back/end) and face directories', () => {
    const g = textureGroups([
      'mod:furnace_front_on',
      'mod:furnace_front_off',
      'mod:furnace_back',
      'mod:furnace_side',
      'mod:pillar_end',
      'mod:top/crate',
      'mod:side/crate',
    ]);
    expect(g.find((x) => x.id === 'mod:furnace')!.faces).toEqual({ front: 'mod:furnace_front_off', side: 'mod:furnace_side' });
    expect(g.find((x) => x.id === 'mod:pillar')!.faces).toEqual({ top: 'mod:pillar_end', bottom: 'mod:pillar_end' });
    expect(g.find((x) => x.id === 'mod:crate')!.faces).toEqual({ top: 'mod:top/crate', side: 'mod:side/crate' });
  });

  it('strips trailing _ctm before face/state parsing with a -4 penalty so non-CTM textures always win when both exist', () => {
    const onlyCtm = textureGroups([
      'nuclearcraft:accelerator_electromagnet_side_off_ctm',
      'nuclearcraft:accelerator_electromagnet_side_on_ctm',
      'nuclearcraft:accelerator_electromagnet_top_on_ctm',
      'mod:_ctm',
      'mod:dir/_ctm',
    ]);
    expect(onlyCtm.find((x) => x.id === 'nuclearcraft:accelerator_electromagnet')!.faces).toEqual({
      side: 'nuclearcraft:accelerator_electromagnet_side_off_ctm',
      top: 'nuclearcraft:accelerator_electromagnet_top_on_ctm',
    });
    expect(onlyCtm.some((x) => x.id === 'mod:' || x.id === 'mod:dir/')).toBe(false);

    const mixed = textureGroups([
      'nuclearcraft:accelerator_electromagnet_side_off_ctm',
      'nuclearcraft:accelerator_electromagnet_side_on',
      'nuclearcraft:accelerator_electromagnet_top_on_ctm',
      'nuclearcraft:accelerator_electromagnet_top_off',
      'mod:casing_ctm',
      'mod:casing',
    ]);
    expect(mixed.find((x) => x.id === 'nuclearcraft:accelerator_electromagnet')!.faces).toEqual({
      side: 'nuclearcraft:accelerator_electromagnet_side_on',
      top: 'nuclearcraft:accelerator_electromagnet_top_off',
    });
    expect(mixed.find((x) => x.id === 'mod:casing')!.faces).toEqual({ side: 'mod:casing' });
  });
});

describe('manual looks in the atlas', () => {
  const store = () => {
    const s = newStore();
    IRONCHEST.forEach((k, i) => s.textures.set(k, tile(i + 1)));
    return s;
  };
  const B = 'IronChest:BlockIronChest';
  const iron = { top: 'ironchest:iron_top', side: 'ironchest:iron_side', front: 'ironchest:iron_front' };

  it('one metadata: top up, front north, side on the other faces (bottom falls back to side); other metas stay without look', () => {
    const app = buildAppearance(store(), 1, undefined, [{ block: B, meta: 0, faces: iron }])!;
    const l = lookFor(app, B, 0)!;
    const [down, up, north, south, west, east] = l.faces;
    expect(new Set([down, south, west, east]).size).toBe(1);
    expect(new Set([down, up, north]).size).toBe(3);
    expect(l.stateKnown).toBe(true);
    expect(lookFor(app, B, 1)).toBeNull();
    expect(app.manual).toBe(1);
    expect(app.textured).toBe(1);
  });

  it('"all metadata" is the default, a metadata entry overrides it; textures that do not exist are skipped', () => {
    const gold = { top: 'ironchest:gold_top', side: 'ironchest:gold_side', front: 'ironchest:gold_front' };
    const app = buildAppearance(store(), 1, undefined, [
      { block: B, meta: null, faces: iron }, { block: B, meta: 1, faces: gold },
      { block: 'OtherMod:Missing', meta: null, faces: { side: 'othermod:not_there' } },
    ])!;
    expect(lookFor(app, B, 5)!.faces).toEqual(lookFor(app, B, 0)!.faces);
    expect(lookFor(app, B, 1)!.faces).not.toEqual(lookFor(app, B, 0)!.faces);
    expect(lookFor(app, 'OtherMod:Missing', 0)).toBeNull();
    expect(app.manual).toBe(1);
  });
});

describe('manual looks are kept in the resource library', () => {
  it('set replaces the same block + metadata, delete removes, survives a restart; hand-edited junk is dropped', () => {
    const dir = tmp();
    const lib = new ResourceLibrary(dir);
    lib.setManualLook({ block: 'IronChest:BlockIronChest', meta: 0, faces: { top: 'ironchest:iron_top' } });
    lib.setManualLook({ block: 'IronChest:BlockIronChest', meta: 0, faces: { side: 'ironchest:iron_side' } });
    lib.setManualLook({ block: 'IronChest:BlockIronChest', meta: null, faces: { side: 'ironchest:gold_side' } });
    expect(new ResourceLibrary(dir).manualLooks()).toEqual([
      { block: 'IronChest:BlockIronChest', meta: 0, faces: { side: 'ironchest:iron_side' } },
      { block: 'IronChest:BlockIronChest', meta: null, faces: { side: 'ironchest:gold_side' } },
    ]);
    lib.deleteManualLook('IronChest:BlockIronChest', 0);
    expect(new ResourceLibrary(dir).manualLooks()).toEqual([{ block: 'IronChest:BlockIronChest', meta: null, faces: { side: 'ironchest:gold_side' } }]);
    expect(() => lib.setManualLook({ block: 'no namespace', meta: 0, faces: { side: 'ironchest:iron_side' } })).toThrow();
    expect(() => lib.setManualLook({ block: 'a:b', meta: 0, faces: { side: 'Bad Key' } })).toThrow();
    const file = path.join(dir, 'library.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.manualLooks.push({ block: 'x:y', meta: 99, faces: { side: 'x:y' } }, { block: 'x:y', meta: 2, faces: {} }, 'junk', { block: 'x:y', meta: 3, faces: { top: 'x:t', evil: 'x:e' } });
    fs.writeFileSync(file, JSON.stringify(j));
    expect(new ResourceLibrary(dir).manualLooks()).toEqual([
      { block: 'IronChest:BlockIronChest', meta: null, faces: { side: 'ironchest:gold_side' } },
      { block: 'x:y', meta: 3, faces: { top: 'x:t' } },
    ]);
  });
});

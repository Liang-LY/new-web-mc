import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KnowledgeStore,
  computeModListHash,
  makeBlockMachineKey,
  makeRecipeKey,
} from '../../src/server/mcp/knowledge.js';
import { importEntries, newImportMeta } from '../../src/server/resources/importer.js';
import type { ResourceReport } from '../../src/shared/messages.js';

const dirs: string[] = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('KnowledgeStore: provenance isolation, keys, clean runs, and static hints', () => {
  it('enforces 4-tier provenance precedence, numeric-ID ban, modListHash staleness & invalidation', () => {
    const dir = tmpDir();
    const modA = computeModListHash([{ modid: 'thermal', version: '1.0.0' }]);
    const modB = computeModListHash([{ modid: 'thermal', version: '1.1.0' }]);
    const ks = new KnowledgeStore(dir);

    expect(() =>
      ks.writeHypothesis({
        key: '301|0|t:m|c|2',
        kind: 'block_machine',
        reg: '301',
        meta: 0,
        modListHash: modA,
      }),
    ).toThrow(/数字 ID/);

    const key = makeBlockMachineKey({
      reg: 'thermalexpansion:machine',
      meta: 0,
      teId: 'thermalexpansion:furnace',
      windowType: 'fml:TEFurnace',
      containerSlots: 4,
    });
    expect(key).toBe('thermalexpansion:machine|0|thermalexpansion:furnace|fml:TEFurnace|4');

    ks.writeHypothesis({
      key,
      kind: 'block_machine',
      reg: 'thermalexpansion:machine',
      meta: 0,
      teId: 'thermalexpansion:furnace',
      windowType: 'fml:TEFurnace',
      containerSlots: 4,
      modListHash: modA,
      slotRoles: { 0: 'input', 2: 'output' },
    });
    expect(ks.get(key, modA)?.effectiveProvenance).toBe('ai_hypothesis');

    // Kernel promotes after 2 clean runs
    const r1 = ks.recordCleanMachineRun({
      key,
      kind: 'block_machine',
      reg: 'thermalexpansion:machine',
      meta: 0,
      teId: 'thermalexpansion:furnace',
      windowType: 'fml:TEFurnace',
      containerSlots: 4,
      modListHash: modA,
      slotRoles: { 0: 'input', 2: 'output' },
    });
    expect(r1.verified).toBe(false);
    const r2 = ks.recordCleanMachineRun({
      key,
      kind: 'block_machine',
      reg: 'thermalexpansion:machine',
      meta: 0,
      teId: 'thermalexpansion:furnace',
      windowType: 'fml:TEFurnace',
      containerSlots: 4,
      modListHash: modA,
      slotRoles: { 0: 'input', 2: 'output' },
    });
    expect(r2.verified).toBe(true);
    expect(ks.get(key, modA)?.effectiveProvenance).toBe('verified');

    // Modpack update changes modListHash -> stale verified downgrades to ai_hypothesis
    const staleView = ks.get(key, modB)!;
    expect(staleView.stale).toBe(true);
    expect(staleView.effectiveProvenance).toBe('ai_hypothesis');

    // LLM hypothesis cannot overwrite verified or user entry
    expect(() =>
      ks.writeHypothesis({
        key,
        kind: 'block_machine',
        reg: 'thermalexpansion:machine',
        meta: 0,
        modListHash: modA,
      }),
    ).toThrow(/不可覆盖/);

    // Failures downgrade verified -> ai_hypothesis -> invalidated
    expect(ks.recordFailure(key)?.provenance).toBe('ai_hypothesis');
    expect(ks.recordFailure(key)?.provenance).toBe('invalidated');

    // User entry overrides everything and stays immune to failure & hypothesis
    ks.setUserEntry({
      key,
      kind: 'block_machine',
      reg: 'thermalexpansion:machine',
      meta: 0,
      modListHash: modA,
      wrenchOnly: true,
      note: '只能扳手拆',
    });
    expect(ks.isProtectedFromDig('thermalexpansion:machine', 0)).toBe(true);
    expect(ks.recordFailure(key)?.provenance).toBe('user');
    expect(() =>
      ks.writeHypothesis({
        key,
        kind: 'block_machine',
        reg: 'thermalexpansion:machine',
        meta: 0,
        modListHash: modA,
      }),
    ).toThrow(/user/);

    // Reload from disk preserves entries
    const reloaded = new KnowledgeStore(dir);
    expect(reloaded.get(key)?.provenance).toBe('user');
    expect(reloaded.isProtectedFromDig('thermalexpansion:machine', 0)).toBe(true);

    const rk = makeRecipeKey('minecraft:crafting_table', [{ slot: 5, reg: 'minecraft:log', meta: 0 }]);
    expect(rk).toBe('recipe|minecraft:crafting_table|5=minecraft:log@0');
  });

  it('extracts static_hint recipes from 1.12 recipe JSONs and external .json / .zs files', () => {
    const dir = tmpDir();
    const impDir = path.join(dir, 'knowledge-imports');
    fs.mkdirSync(impDir, { recursive: true });
    fs.writeFileSync(
      path.join(impDir, 'custom.json'),
      JSON.stringify({
        recipes: [
          { id: 'pack:steel_gear', type: 'custom:press', inputs: ['ore:ingotSteel@0'], output: { reg: 'thermalfoundation:material', meta: 288, count: 1 } },
          { id: 'bad_numeric', inputs: ['123'], output: { reg: '999' } },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(impDir, 'tweaks.zs'),
      [
        '// comment line',
        'recipes.addShaped(<ic2:crafting:1>, [[<ore:plateIron>, <ore:plateIron>], [<minecraft:redstone>]]);',
        'furnace.addRecipe(<thermalfoundation:material:128>, <thermalfoundation:ore:0>);',
      ].join('\n'),
    );

    const ks = new KnowledgeStore(dir);
    const ext = ks.externalStaticHints();
    expect(ext).toHaveLength(3);
    expect(ext[0]).toMatchObject({
      id: 'pack:steel_gear',
      source: 'external_json',
      output: { reg: 'thermalfoundation:material', meta: 288, count: 1 },
    });
    expect(ext[1]).toMatchObject({
      source: 'external_zs',
      type: 'recipes.addShaped',
      output: { reg: 'ic2:crafting', meta: 1 },
    });
    expect(ext[1]!.inputs).toContain('ore:plateIron');
    expect(ext[2]).toMatchObject({
      source: 'external_zs',
      type: 'furnace.addRecipe',
      output: { reg: 'thermalfoundation:material', meta: 128 },
    });

    // Importer 1.12 assets/*/recipes/*.json
    const meta = newImportMeta();
    const report: ResourceReport = { status: 'running', source: 'testmod.jar', textures: 0, langEntries: 0, skipped: 0, errors: [], colors: {} };
    importEntries(
      [
        [
          'assets/testmod/recipes/alloy_plate.json',
          Buffer.from(
            JSON.stringify({
              type: 'minecraft:crafting_shaped',
              pattern: ['II', ' C'],
              key: {
                I: { type: 'forge:ore_dict', ore: 'ingotIron' },
                C: { item: 'testmod:catalyst', data: 2 },
              },
              result: { item: 'testmod:alloy_plate', count: 2 },
            }),
          ),
        ],
        ['assets/testmod/recipes/broken.json', Buffer.from('{bad json')],
      ],
      report,
      new Map(),
      undefined,
      undefined,
      meta,
    );
    expect(meta.recipes).toHaveLength(1);
    expect(meta.recipes[0]).toMatchObject({
      id: 'testmod:alloy_plate',
      source: 'asset_recipe_json',
      type: 'minecraft:crafting_shaped',
      inputs: ['ore:ingotIron', 'ore:ingotIron', 'testmod:catalyst@2'],
      output: { reg: 'testmod:alloy_plate', count: 2 },
    });
  });
});

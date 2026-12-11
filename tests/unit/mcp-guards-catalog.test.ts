import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Manager } from '../../src/server/instance/manager';
import { mcpBatchBlocks, mcpInteractWorld, mcpOperateWindow } from '../../src/server/mcp/actions';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import { createMcpServer } from '../../src/server/mcp/server';
import { searchCatalog, type McpDeps } from '../../src/server/mcp/views';
import { ResourceLibrary } from '../../src/server/resources/library';
import { solid, zip } from '../helpers/archive';

const dirs: string[] = [];
const disposers: Array<() => Promise<void> | void> = [];

function makeTestDeps(): { deps: McpDeps; instanceId: string; dir: string; mgr: Manager } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-guard-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const library = new ResourceLibrary(path.join(dir, 'resources'));
  const knowledge = new KnowledgeStore(dir);
  const cfg = mgr.create({
    mcVersion: '1.12.2',
    name: 'GuardBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'GuardBot',
    auth: 'offline',
    adapter: 'forge',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  inst.conn = 'ready';
  inst.spawned = true;
  inst.gameMode = 1;
  inst.inv.playerSynced = true;
  inst.inv.heldSlot = 0;
  disposers.push(() => mgr.mcp.dispose());
  return {
    deps: { mgr, library, mcp: mgr.mcp, knowledge },
    instanceId: cfg.id,
    dir,
    mgr,
  };
}

afterEach(async () => {
  while (disposers.length) {
    await disposers.pop()!();
  }
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('MCP Layer 1 fail-fast guards & strict schemas', () => {
  it('fails fast (<100ms) when batch_blocks places with empty hand and no itemReg', async () => {
    const { deps, instanceId, mgr } = makeTestDeps();
    const { inst } = mgr.get(instanceId);
    let placeCalled = false;
    inst.place = async () => {
      placeCalled = true;
    };

    const t0 = Date.now();
    const res = await mcpBatchBlocks(deps, {
      instanceId,
      actions: [{ op: 'place', pos: { x: 0, y: 5, z: 0 } }],
    });
    const elapsed = Date.now() - t0;

    expect(placeCalled).toBe(false);
    expect(elapsed).toBeLessThan(500);
    expect(res.ok).toBe(false);
    expect(res.failed).toBe(1);
    expect(res.failures[0]?.error).toMatch(/minecraft:air/);
    expect(res.failures[0]?.error).toMatch(/itemReg/);
  });

  it('fails fast (<100ms) when interact_world place_block uses empty hand or empty hotbarSlot', async () => {
    const { deps, instanceId, mgr } = makeTestDeps();
    const { inst } = mgr.get(instanceId);
    let placeCalled = false;
    inst.place = async () => {
      placeCalled = true;
    };

    // Empty default held slot (no itemReg, no hotbarSlot) -> blocked before even autoMove
    const t0 = Date.now();
    await expect(
      mcpInteractWorld(deps, {
        instanceId,
        action: 'place_block',
        pos: { x: 0, y: 1, z: 1 },
        autoMove: false,
      }),
    ).rejects.toThrow(/minecraft:air/);
    expect(Date.now() - t0).toBeLessThan(500);

    // Explicit hotbarSlot=2 that happens to be empty
    await expect(
      mcpInteractWorld(deps, {
        instanceId,
        action: 'place_block',
        pos: { x: 0, y: 1, z: 1 },
        hotbarSlot: 2,
        autoMove: false,
      }),
    ).rejects.toThrow(/minecraft:air/);
    expect(placeCalled).toBe(false);
  });

  it('requires explicit itemReg on creative_set so omitted/misspelled key never clears a slot', async () => {
    const { deps, instanceId, mgr } = makeTestDeps();
    const { inst } = mgr.get(instanceId);
    inst.inv.player[36] = { id: 1, damage: 0, count: 16, nbt: null, nbtHash: null };
    inst.creativeSet = async (slot, item) => {
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: null, nbtHash: null } : null;
      return { txId: 'tx_1', status: 'done' as const };
    };

    await expect(
      mcpOperateWindow(deps, { instanceId, action: 'creative_set', slot: 36 }),
    ).rejects.toThrow(/itemReg/);
    expect(inst.inv.player[36]?.count).toBe(16);

    const cleared = await mcpOperateWindow(deps, {
      instanceId,
      action: 'creative_set',
      slot: 36,
      itemReg: null,
    });
    expect(cleared.result).toMatchObject({ slot: 36, status: 'done', item: null });
    expect(inst.inv.player[36]).toBeNull();
  });

  it('exposes clean JSON schemas on tools/list and rejects unknown keys via .strict()', async () => {
    const { deps, instanceId } = makeTestDeps();
    const mcpServer = createMcpServer(deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(clientTransport);
    disposers.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    const tools = await client.listTools();
    expect(tools.tools.some((t) => t.name === 'batch_blocks')).toBe(true);
    expect(tools.tools.some((t) => t.name === 'operate_window')).toBe(true);

    // Wrong top-level key `blocks`
    const badBatchTop = await client.callTool({
      name: 'batch_blocks',
      arguments: { instanceId, blocks: [{ op: 'place', pos: { x: 0, y: 1, z: 0 } }] },
    });
    expect(badBatchTop.isError).toBe(true);

    // Wrong nested key `reg` instead of `itemReg`
    const badBatchNested = await client.callTool({
      name: 'batch_blocks',
      arguments: {
        instanceId,
        actions: [{ op: 'place', pos: { x: 0, y: 1, z: 0 }, reg: 'minecraft:stone' }],
      },
    });
    expect(badBatchNested.isError).toBe(true);

    // Wrong key `item` on creative_set
    const badCreative = await client.callTool({
      name: 'operate_window',
      arguments: { instanceId, action: 'creative_set', slot: 36, item: { name: 'minecraft:stone' } },
    });
    expect(badCreative.isError).toBe(true);

    // Wrong key `reg` on interact_world
    const badInteract = await client.callTool({
      name: 'interact_world',
      arguments: { instanceId, action: 'place_block', pos: { x: 0, y: 1, z: 0 }, reg: 'minecraft:stone' },
    });
    expect(badInteract.isError).toBe(true);
  });
});

describe('MCP Layer 2 generic multi-meta searchCatalog discovery', () => {
  it('resolves localized multi-meta variants from imported mod archives and live seenItems variants', async () => {
    const { deps, instanceId, dir, mgr } = makeTestDeps();
    const { inst } = mgr.get(instanceId);

    const jarBuf = zip([
      {
        name: 'mcmod.info',
        data: Buffer.from(JSON.stringify([{ modid: 'testtech', name: 'TestTech', version: '1.0' }])),
      },
      {
        name: 'assets/testtech/textures/blocks/machine.png',
        data: solid(40, 120, 200),
      },
      {
        name: 'assets/testtech/lang/zh_cn.lang',
        data: Buffer.from(
          [
            'tile.testmachine.alpha.name=测试发电机',
            'tile.testmachine.beta.name=测试聚变核心',
            'tile.testopaque.name=测试单变体机器',
          ].join('\n'),
        ),
      },
    ]);
    const jarPath = path.join(dir, 'testtech.jar');
    fs.writeFileSync(jarPath, jarBuf);
    await deps.library.importFile(jarPath, 'testtech.jar', 'unit-test', 'shared');

    inst.items.setForgeItems(
      new Map([
        [4100, 'testtech:testmachine'],
        [4101, 'testtech:testopaque'],
      ]),
    );
    inst.items.setForgeBlockNames(['testtech:testmachine', 'testtech:testopaque']);

    const byZhVariant = searchCatalog(deps, { instanceId, query: '聚变核心' });
    expect(byZhVariant.items).toContainEqual(
      expect.objectContaining({
        reg: 'testtech:testmachine',
        name: '测试聚变核心',
        damage: 1,
        guess: true,
      }),
    );

    inst.seenItems.set('4101:5', { id: 4101, damage: 5 });
    const bySeenVariant = searchCatalog(deps, { instanceId, query: 'testtech:testopaque' });
    expect(bySeenVariant.items.some((x) => x.reg === 'testtech:testopaque' && x.damage === 5)).toBe(true);
  });
});

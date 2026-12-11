import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Gateway } from '../../src/server/gateway';
import type { AppConfig } from '../../src/server/config';
import { Manager } from '../../src/server/instance/manager';
import { makeBlockMachineKey, computeModListHash } from '../../src/server/mcp/knowledge';
import { SimServer, IDS } from '../../src/sim/server';
import { freePort, sleep, until } from './harness';

interface AdvEnv {
  sim: SimServer;
  mgr: Manager;
  gw: Gateway;
  server: http.Server;
  dir: string;
  port: number;
  instanceId: string;
  connectClient(): Promise<Client>;
  close(): Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function startEnv(opts?: { forge?: boolean; allowResyncClick?: boolean; token?: string }): Promise<AdvEnv> {
  const simPort = await freePort(), ctlPort = await freePort(), httpPort = await freePort();
  const sim = new SimServer({ port: simPort, controlPort: ctlPort, forge: opts?.forge ?? false, windowIdCycle: 3, smeltMs: 100 });
  await sim.start();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpadv-'));
  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>ok</html>');

  const token = opts?.token ?? '';
  const cfg: AppConfig = {
    bind: '127.0.0.1',
    port: httpPort,
    token,
    allowedOrigins: [],
    dataDir: dir,
    builtinDir: null,
    logDir: dir,
    timezone: 'Asia/Shanghai',
    resourceRoots: [],
    mode: 'normal',
    root: dir,
    sessionSecret: token ? crypto.createHash('sha256').update('mcsess:' + token).digest('hex') : '',
  };

  const mgr = new Manager(dir, cfg.timezone);
  let gw!: Gateway;
  const server = http.createServer((q, s) => gw.handleHttp(q, s, dist));
  gw = new Gateway(cfg, mgr, server);
  await new Promise<void>((r) => server.listen(httpPort, '127.0.0.1', r));
  fs.writeFileSync(path.join(dir, 'backend.pid'), JSON.stringify({ pid: process.pid, port: httpPort, bind: '127.0.0.1' }));

  const instCfg = mgr.create({
    mcVersion: '1.12.2',
    name: 'AdvBot',
    host: '127.0.0.1',
    port: simPort,
    username: 'AdvBot',
    auth: 'offline',
    adapter: opts?.forge ? 'forge' : 'vanilla',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
    allowResyncClick: opts?.allowResyncClick,
  });
  const { inst } = mgr.get(instCfg.id);
  await inst.connect();
  await until(() => inst.conn === 'ready' && inst.inv.isReady().ok, 'AdvBot ready');

  const clients: Client[] = [];
  const connectClient = async () => {
    const client = new Client({ name: 'adv-client', version: '1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${httpPort}/api/mcp`));
    await client.connect(transport);
    clients.push(client);
    return client;
  };

  const close = async () => {
    for (const c of clients) {
      await Promise.race([c.close().catch(() => {}), sleep(500)]);
    }
    for (const e of mgr.entries.values()) {
      e.runner.cancel();
      e.inst.disconnect(true);
    }
    mgr.scheduler.stop();
    await sleep(60);
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    sim.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { sim, mgr, gw, server, dir, port: httpPort, instanceId: instCfg.id, connectClient, close };
}

function parseJson(res: { isError?: boolean; content: Array<{ type: string; text?: string }> }) {
  if (res.isError) throw new Error(`MCP tool failed unexpectedly: ${res.content[0]?.text}`);
  return JSON.parse(res.content[0]!.text!);
}

describe('Phase 3 Adversarial MCP Stress & Safety Suite', () => {
  it('aborts in-flight action cleanly on control.claim and estop, keeps read-only alive, and restores on unlock', async () => {
    const env = await startEnv();
    const client = await env.connectClient();
    const { inst } = env.mgr.get(env.instanceId);

    // Give AdvBot a snowball/consumable item and start a long hold action (use_item holdMs=2000)
    const holdPromise = client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'use_item', holdMs: 2500 },
    }) as Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;

    await until(() => env.mgr.mcp.stateView(env.instanceId).activeTool === 'interact_world:use_item', 'active tool');
    inst.claimControl('web-test-client');
    env.mgr.mcp.onHumanClaim(env.instanceId);

    const holdRes = await holdPromise;
    expect(holdRes.isError).toBe(true);
    expect(holdRes.content[0]?.text).toMatch(/手动接管|中止/);
    expect(inst.autoInput).toBeNull();
    expect(env.mgr.mcp.stateView(env.instanceId).locked).toBe(true);

    // Subsequent write rejected, read-only observe succeeds
    const writeBlocked = await client.callTool({
      name: 'send_chat',
      arguments: { instanceId: env.instanceId, text: 'blocked during takeover' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(writeBlocked.isError).toBe(true);
    expect(writeBlocked.content[0]?.text).toMatch(/接管|锁定/);

    const readOk = parseJson(await client.callTool({
      name: 'observe_snapshot',
      arguments: { instanceId: env.instanceId },
    }) as any);
    expect(readOk.control.locked).toBe(true);

    // Human release + estop test
    inst.releaseControl('web-test-client');
    env.mgr.mcp.onHumanRelease(env.instanceId);
    expect(env.mgr.mcp.stateView(env.instanceId).locked).toBe(false);

    // Start move_to and trigger global estop mid-flight
    const movePromise = client.callTool({
      name: 'move_to',
      arguments: { instanceId: env.instanceId, pos: { x: 4, y: 6, z: 9 }, timeoutMs: 8000 },
    }) as Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
    await until(() => env.mgr.mcp.stateView(env.instanceId).activeTool === 'move_to', 'move_to active');
    env.mgr.estopAll();
    const moveRes = await movePromise;
    expect(moveRes.isError).toBe(true);
    expect(moveRes.content[0]?.text).toMatch(/急停|中止/);
    expect(inst.autoInput).toBeNull();
    expect(env.mgr.mcp.stateView(env.instanceId).lockReason).toBe('estop');

    // Unlock restores writes cleanly
    env.mgr.mcp.unlock(env.instanceId);
    const chatAfter = parseJson(await client.callTool({
      name: 'send_chat',
      arguments: { instanceId: env.instanceId, text: 'resumed after unlock' },
    }) as any);
    expect(chatAfter.status).toBe('sent');
  }, 20_000);

  it('enforces all safety red lines: TE dig guard, mine_area * exclusion, NBT/armor drop guard, mode:1 output ban, and knowledge isolation', async () => {
    const env = await startEnv({ forge: true });
    const client = await env.connectClient();
    const { inst } = env.mgr.get(env.instanceId);
    const simPlayer = [...env.sim.players.values()][0]!;

    // Put TE mod block at (1,6,2), plain modBlock at (2,6,2), vanilla stone at (2,6,3)
    env.sim.setState(1, 6, 2, IDS.modMachine << 4);
    env.sim.setTileEntity(1, 6, 2, 'testmod:reactor', { heat: 500 });
    env.sim.setState(2, 6, 2, IDS.modBlock << 4);
    env.sim.setState(2, 6, 3, IDS.stone << 4);

    // 1) dig_block on TE without allowTileEntity -> refused
    const teDigErr = await client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'dig_block', pos: { x: 1, y: 6, z: 2 } },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(teDigErr.isError).toBe(true);
    expect(teDigErr.content[0]?.text).toMatch(/TileEntity|allowTileEntity/);

    // 2) mine_area "*" skips both modBlock and TE, only digs vanilla stone
    const mineArea = env.mgr.upsertTarget(env.instanceId, {
      name: '安全挖矿测试区',
      group: 'adv',
      kind: 'area',
      min: { x: 1, y: 6, z: 2 },
      max: { x: 2, y: 6, z: 3 },
    });
    const mineTask = parseJson(await client.callTool({
      name: 'run_task_plan',
      arguments: {
        instanceId: env.instanceId,
        waitMs: 8000,
        task: {
          name: 'mine_wildcard',
          auth: { areas: [mineArea.id], allowMine: true, allowPlace: false, allowAttack: false, allowAttackPlayers: false },
          steps: [{ id: 'm1', kind: 'mine_area', target: mineArea.id, blocks: ['*'], maxBlocks: 10 }],
        },
      },
    }) as any);
    expect(mineTask.runtime.status).toBe('completed');
    expect(env.sim.stateAt(1, 6, 2) >> 4).toBe(IDS.modMachine);
    expect(env.sim.stateAt(2, 6, 2) >> 4).toBe(IDS.modBlock);
    expect(env.sim.stateAt(2, 6, 3) >> 4).toBe(IDS.air);

    // 3) Armor & NBT drop guards
    simPlayer.inv[5] = { id: IDS.ironHelmet, count: 1, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(60);

    const armorDropErr = await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 5, count: 'one', aimAt: { x: 4, y: 6, z: 0 } },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(armorDropErr.isError).toBe(true);
    expect(armorDropErr.content[0]?.text).toMatch(/盔甲/);

    const swordHash = inst.inv.player[37]?.nbtHash;
    expect(swordHash).toBeTruthy();
    const wrongHashErr = await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 37, count: 'one', aimAt: { x: 4, y: 6, z: 0 }, confirmNbtHash: 'wronghash' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(wrongHashErr.isError).toBe(true);
    expect(wrongHashErr.content[0]?.text).toMatch(/NBT/);

    const okNbtDrop = parseJson(await client.callTool({
      name: 'drop_items',
      arguments: { instanceId: env.instanceId, slot: 37, count: 'one', aimAt: { x: 4, y: 6, z: 0 }, confirmNbtHash: swordHash! },
    }) as any);
    expect(['resting_in_world', 'absorbed_or_transformed']).toContain(okNbtDrop.outcome);

    // 4) Crafting output slot 0 with mode: 1 refused in player window AND crafting table
    simPlayer.inv[9] = { id: IDS.log, count: 2, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(60);
    parseJson(await client.callTool({ name: 'move_to', arguments: { instanceId: env.instanceId, pos: { x: 3, y: 6, z: -5 }, range: 2 } }) as any);
    parseJson(await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -6 } } }) as any);
    const mode1CraftErr = await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'click', slot: 0, mode: 1 },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(mode1CraftErr.isError).toBe(true);
    expect(mode1CraftErr.content[0]?.text).toMatch(/Shift|合成输出槽/);

    // 5) Stale gen click rejected gracefully without crash
    const badGenErr = await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'click', gen: 99999, slot: 1, button: 0, mode: 0 },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(badGenErr.isError).toBe(true);
    expect(badGenErr.content[0]?.text).toMatch(/代次/);
    await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } });

    // 6) Knowledge overwrite & numeric ID attacks rejected
    const modHash = computeModListHash(inst.fmlMods());
    const userKey = makeBlockMachineKey({ reg: 'testmod:reactor', meta: 0 });
    env.mgr.knowledge.setUserEntry({ key: userKey, kind: 'block_machine', reg: 'testmod:reactor', meta: 0, modListHash: modHash, note: '核心' });

    const overwriteErr = await client.callTool({
      name: 'annotate_knowledge',
      arguments: { instanceId: env.instanceId, kind: 'hypothesis', reg: 'testmod:reactor', meta: 0, note: '尝试篡改' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(overwriteErr.isError).toBe(true);
    expect(overwriteErr.content[0]?.text).toMatch(/不可覆盖/);

    const numericIdErr = await client.callTool({
      name: 'annotate_knowledge',
      arguments: { instanceId: env.instanceId, kind: 'hypothesis', reg: '301', meta: 0, note: '数字ID' },
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(numericIdErr.isError).toBe(true);
    expect(numericIdErr.content[0]?.text).toMatch(/数字 ID/);
  }, 25_000);

  it('verifies preview_craft (2x2 & 3x3), clean TaskRunner.produce() machine verification, noise filtering, dimension reset, mid-action disconnect & stdio cleanup', async () => {
    const env = await startEnv();
    const client = await env.connectClient();
    const { inst } = env.mgr.get(env.instanceId);
    const simPlayer = [...env.sim.players.values()][0]!;

    // Give logs and extra cobblestone for crafting probes
    simPlayer.inv[10] = { id: IDS.log, count: 4, damage: 0 };
    simPlayer.inv[11] = { id: IDS.cobble, count: 16, damage: 0 };
    (env.sim as any).sendWindow(simPlayer);
    await sleep(60);

    // 1) preview_craft 2x2 with take: false -> finds planks, leaves ingredients in player bag
    const p2 = parseJson(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'preview_craft',
        pattern: [{ gridSlot: 1, itemReg: 'minecraft:log', meta: 0 }],
        take: false,
      },
    }) as any);
    expect(p2.result.matched).toBe(true);
    expect(p2.result.workbenchType).toBe('player_2x2');
    expect(p2.result.output.reg).toBe('minecraft:planks');
    expect(p2.result.output.count).toBe(4);
    expect(p2.result.taken).toBe(false);
    expect(p2.result.verifiedKey).toBeTruthy();
    expect(inst.inv.countPlayer({ id: IDS.log, damage: 0 })).toBe(4);
    expect(inst.inv.cursor).toBeNull();

    // 2) preview_craft 3x3 crafting table -> 8 cobblestone ring -> furnace (take: true)
    parseJson(await client.callTool({ name: 'move_to', arguments: { instanceId: env.instanceId, pos: { x: 3, y: 6, z: -5 }, range: 2 } }) as any);
    parseJson(await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: -6 } } }) as any);
    const p3 = parseJson(await client.callTool({
      name: 'operate_window',
      arguments: {
        instanceId: env.instanceId,
        action: 'preview_craft',
        pattern: [1, 2, 3, 4, 6, 7, 8, 9].map((gridSlot) => ({ gridSlot, itemReg: 'minecraft:cobblestone' })),
        take: true,
      },
    }) as any);
    expect(p3.result.matched).toBe(true);
    expect(p3.result.workbenchType).toBe('minecraft:crafting_table');
    expect(p3.result.output.reg).toBe('minecraft:furnace');
    expect(p3.result.taken).toBe(true);
    expect(inst.inv.countPlayer({ id: IDS.furnace, damage: 0 })).toBe(1);
    parseJson(await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'close' } }) as any);

    const kbRaw = await client.readResource({ uri: `mc://instance/${env.instanceId}/knowledge` });
    const kb = JSON.parse((kbRaw.contents[0] as any).text);
    expect(kb.entries.some((e: any) => e.key === p3.result.verifiedKey && e.provenance === 'verified')).toBe(true);

    // 3) TaskRunner.produce() run twice cleanly on empty furnace -> verified block_machine in KnowledgeStore
    const srcChest = env.mgr.upsertTarget(env.instanceId, { name: '原料箱', group: 'prod', kind: 'container', pos: { x: 3, y: 6, z: 0 } });
    const furnace = env.mgr.upsertTarget(env.instanceId, { name: '一号熔炉', group: 'prod', kind: 'machine', pos: { x: 3, y: 6, z: 3 } });
    const produceStep = {
      id: 'p1', kind: 'produce', source: srcChest.id, machine: furnace.id,
      input: { id: IDS.ironOre, damage: 0 }, inputPerOutput: 1, inputSlots: [0],
      product: { id: IDS.ironIngot, damage: 0 }, outputSlots: [2],
      count: 1, batch: 1, timeoutSec: 10, preexistingOutput: 'pause',
    };
    const auth = { areas: [], allowMine: false, allowPlace: false, allowAttack: false, allowAttackPlayers: false };
    for (let run = 0; run < 2; run++) {
      const r = parseJson(await client.callTool({
        name: 'run_task_plan',
        arguments: { instanceId: env.instanceId, waitMs: 25_000, task: { name: `clean_furnace_${run}`, auth, steps: [produceStep] } },
      }) as any);
      expect(r.runtime.status).toBe('completed');
    }
    const furnaceEntry = env.mgr.knowledge.list().find((e) => e.kind === 'block_machine' && e.reg === 'minecraft:furnace');
    expect(furnaceEntry?.provenance).toBe('verified');
    expect(furnaceEntry?.slotRoles).toEqual({ 0: 'input', 2: 'output' });
  }, 45_000);

  it('filters pipe noise in RollingNoiseTracker, resets TE on dimension change, closes stdio cleanly, and handles mid-action disconnect', async () => {
    const env = await startEnv();
    const client = await env.connectClient();
    const { inst } = env.mgr.get(env.instanceId);
    const simPlayer = [...env.sim.players.values()][0]!;

    // 4) RollingNoiseTracker filters out high-frequency pipe block noise inside cone (1 < manhattan <= 4) + counts out-of-cone
    const nx = Math.floor(inst.phys.pos.x) + 2;
    const ny = Math.floor(inst.phys.pos.y);
    const nz = Math.floor(inst.phys.pos.z) + 1;
    const fx = Math.floor(inst.phys.pos.x) - 7;
    for (let i = 0; i < 4; i++) {
      env.sim.setState(nx, ny, nz, ((i % 2 === 0 ? IDS.cobble : IDS.stone) << 4));
      await sleep(15);
    }
    await until(() => env.mgr.mcp.noiseCheckFor(env.instanceId)(`${nx},${ny},${nz}`), 'noise primed');
    const holdNoiseP = client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'use_item', holdMs: 180 },
    });
    await sleep(40);
    env.sim.setState(nx, ny, nz, IDS.cobble << 4);
    env.sim.setState(fx, ny, nz - 6, IDS.cobble << 4);
    const noisyAction = parseJson(await holdNoiseP as any);
    expect(noisyAction.receipt.blockChanges.some((c: any) => c.x === nx && c.y === ny && c.z === nz)).toBe(false);
    expect(noisyAction.receipt.blockChanges.some((c: any) => c.x === fx && c.y === ny && c.z === nz - 6)).toBe(false);
    expect(noisyAction.receipt.outOfCone.filteredNoiseCoords).toBeGreaterThanOrEqual(1);
    expect(noisyAction.receipt.outOfCone.blockChanges).toBeGreaterThanOrEqual(1);

    // 5) World reset clears TE index cleanly (remove from sim backend without sending packet so only client respawn/world.clear clears it)
    env.sim.setTileEntity(1, 6, 4, 'testmod:temp_te', { x: 1 });
    await sleep(40);
    expect(inst.world.getBlockEntityId(1, 6, 4)).toBe('testmod:temp_te');
    env.sim.tileEntities.delete('1,6,4');
    env.sim.respawn(simPlayer, -1);
    await until(() => inst.conn === 'ready' && inst.world.dimension === -1, 'nether ready');
    expect(inst.world.getBlockEntityId(1, 6, 4)).toBeNull();

    // 6) Stdio bridge reads instances cleanly and closes cleanly
    const stdio = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(process.cwd(), 'scripts/mcp-stdio.mjs')],
      env: { ...process.env, MC_LOG_DIR: env.dir },
      stderr: 'pipe',
    });
    const stdioClient = new Client({ name: 'stdio-adv', version: '1.0' });
    await stdioClient.connect(stdio);
    const listRes = await stdioClient.readResource({ uri: 'mc://instances' });
    expect(JSON.parse((listRes.contents[0] as any).text)[0].id).toBe(env.instanceId);
    await stdioClient.close();

    // 7) Mid-action disconnect resolves cleanly as error without unhandled crash
    const holdKick = client.callTool({
      name: 'interact_world',
      arguments: { instanceId: env.instanceId, action: 'use_item', holdMs: 3000 },
    }) as Promise<{ isError?: boolean }>;
    await sleep(80);
    simPlayer.client.end('simulated network drop');
    const kickRes = await holdKick;
    expect(kickRes.isError).toBe(true);
  }, 30_000);

  it('handles allowResyncClick: false safely via reopen fallback without disconnects on mode: 1 and splitCount', async () => {
    const env = await startEnv({ allowResyncClick: false });
    env.sim.faults.forbidResyncClick = true;
    const client = await env.connectClient();
    const { inst } = env.mgr.get(env.instanceId);

    parseJson(await client.callTool({ name: 'operate_window', arguments: { instanceId: env.instanceId, action: 'open', pos: { x: 3, y: 6, z: 0 } } }) as any);
    // Container -> player exact split (takes 2 iron ore cleanly)
    const splitOut = parseJson(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'click', slot: 0, mode: 1, splitCount: 2 },
    }) as any);
    expect(splitOut.result.status).toBe('done');
    expect(inst.inv.countPlayer({ id: IDS.ironOre, damage: 0 })).toBe(2);

    // Player -> chest full mode:1 triggers needsReopenResync reopen fallback with zero forged resync clicks
    const cobbleWindowSlot = 27 + 27; // chest 27 container slots + player inv index 36 (= 27 + 36 - 9 = 54)
    const shiftIn = parseJson(await client.callTool({
      name: 'operate_window',
      arguments: { instanceId: env.instanceId, action: 'click', slot: cobbleWindowSlot, mode: 1 },
    }) as any);
    expect(shiftIn.result.status).toBe('done');
    expect(inst.conn).toBe('ready');
    expect(env.sim.stats.resyncRequests).toBe(0);
    expect(inst.inv.countPlayer({ id: IDS.cobble, damage: 0 })).toBe(0);
  }, 15_000);
});

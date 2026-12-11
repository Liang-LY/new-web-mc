import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Manager } from '../../src/server/instance/manager';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import { RollingNoiseTracker } from '../../src/server/mcp/receipt';
import { createMcpServer } from '../../src/server/mcp/server';
import { inspectWorld, type McpDeps } from '../../src/server/mcp/views';
import { NO_INPUT, physicsTick } from '../../src/server/physics/physics';
import { ResourceLibrary } from '../../src/server/resources/library';
import { World } from '../../src/server/world/world';
import { DEFAULT_MC_VERSION } from '../../src/shared/versions';
import { S } from './helpers';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-backend-review-'));
  const mgr = new Manager(dir, 'Asia/Shanghai');
  cleanups.push(() => {
    mgr.mcp.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { id: instanceId } = mgr.create({
    name: 'Review', username: 'Review', host: 'localhost', port: 25565, auth: 'offline', adapter: 'vanilla',
    mcVersion: DEFAULT_MC_VERSION, autoReconnect: false, reconnectBaseDelaySec: 1, reconnectMaxAttempts: 0,
    viewDistance: 4, simulator: true,
  });
  const { inst } = mgr.get(instanceId);
  const deps: McpDeps = { mgr, mcp: mgr.mcp, knowledge: new KnowledgeStore(dir), library: new ResourceLibrary(path.join(dir, 'resources')) };
  inst.world.columns.set(World.key(0, 0), { sections: new Array(inst.world.sectionsCount).fill(null), receivedAt: 0 });
  return { deps, inst, instanceId };
}

async function withMcpClient(deps: McpDeps, check: (client: Client) => Promise<void>) {
  const server = createMcpServer(deps);
  const client = new Client({ name: 'unit', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    await check(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe('backend review regressions', () => {
  it('P0-6 publishes horizontal coordinate limits on the MCP wire', async () => {
    const { deps } = fixture();
    await withMcpClient(deps, async client => {
      const { tools } = await client.listTools();
      const schema = tools.find(t => t.name === 'inspect_world')!.inputSchema;
      const bounds = { minimum: -30_000_000, maximum: 30_000_000 };
      expect(schema.properties?.pos).toMatchObject({ properties: { x: bounds, z: bounds } });
    });
  });

  it('P0-6 checks explicit and implicit scan centers before touching the world', () => {
    const { deps, inst, instanceId } = fixture();
    const outside = { x: 30_000_001, y: 64, z: 0 };
    inst.phys.pos = outside;
    for (const args of [{ center: outside }, {}]) {
      expect(() => inspectWorld(deps, { instanceId, mode: 'surface', radius: 1, ...args })).toThrow(/坐标/);
    }
    const loaded = vi.spyOn(inst.world, 'isLoadedAt');
    const center = { x: 30_000_000, y: inst.world.minY, z: -30_000_000 };
    expect(inspectWorld(deps, { instanceId, mode: 'surface', center, radius: 1 })).toMatchObject({ center, columns: [] });
    expect(loaded.mock.calls).toHaveLength(3);
    expect(loaded.mock.calls.every(([x, z]) => Math.abs(x) <= 30_000_000 && Math.abs(z) <= 30_000_000)).toBe(true);
  });

  it('P1-12 keeps diagonal sneaking supported at the inside corner of an L-shaped platform', () => {
    const { inst } = fixture();
    for (const [x, z] of [[4, 4], [4, 5], [5, 4]]) inst.world.setBlock(x!, 63, z!, S(1));
    inst.phys.pos = { x: 5.25, y: 64, z: 5.25 };
    inst.phys.vel = { x: 0.18, y: -0.08, z: 0.18 };
    inst.phys.onGround = true;
    for (let i = 0; i < 6; i++) {
      expect(physicsTick(inst.world, inst.phys, { ...NO_INPUT, sneak: true }).blocked).toBe('none');
      expect(Math.min(inst.phys.pos.x, inst.phys.pos.z)).toBeLessThan(5.3);
      expect(inst.phys.pos.y).toBe(64);
    }
  });

  it('P1-10 reports an unconfirmed AE2 click to the MCP caller and activity log', async () => {
    const { deps, inst, instanceId } = fixture();
    inst.conn = 'ready';
    inst.spawned = true;
    inst.send = () => true;
    inst.inv.onWindowItems(0, Array(inst.inv.player.length).fill({ blockId: -1 }));
    inst.inv.onOpenWindow(7, 'fml:appliedenergistics2:128', 'terminal', 6, null);
    inst.inv.onWindowItems(7, Array(42).fill({ blockId: -1 }));
    inst.inv.onAe2InventoryUpdate([
      { id: 1, reg: 'minecraft:stone', damage: 0, count: 20, craftable: false, nbtHash: null, rawBytes: Buffer.from([1]) },
    ]);
    await withMcpClient(deps, async client => {
      const reply = await client.callTool({ name: 'mod_control', arguments: {
        instanceId, action: 'exec', control: 'me_click', params: { itemReg: 'stone' }, waitMs: 0,
      } });
      expect(reply.content).toHaveLength(1);
      expect(JSON.parse((reply.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ targetSynced: false, ok: false });
      expect(reply.isError).toBe(true);
      expect(deps.mcp.stateView(instanceId).recentActions?.[0]).toMatchObject({ status: 'error' });
    });
  });

  it('P1-9 applies channel withdrawal at packet dispatch for adapter calls', () => {
    const { inst } = fixture();
    inst.conn = 'ready';
    const wire = vi.spyOn(inst, 'send').mockReturnValue(true);
    const inbound = inst as unknown as { onPluginMessage(channel: string, data: Buffer): void };
    inbound.onPluginMessage('REGISTER', Buffer.from('TEST'));
    inbound.onPluginMessage('UNREGISTER', Buffer.from('TEST'));
    expect(() => inst.sendPluginMessage('TEST', Buffer.from([0]))).toThrow(/注销/);
    expect(wire).not.toHaveBeenCalledWith('custom_payload', expect.objectContaining({ channel: 'TEST' }));
    inbound.onPluginMessage('REGISTER', Buffer.from('TEST'));
    inst.sendPluginMessage('TEST', Buffer.from([1]));
    expect(wire).toHaveBeenCalledWith('custom_payload', { channel: 'TEST', data: Buffer.from([1]) });
  });

  it('P2-1 indexes a large burst without repeatedly traversing all active coordinates', () => {
    const { inst } = fixture();
    const noise = new RollingNoiseTracker(inst);
    const walks = vi.spyOn(Map.prototype, Symbol.iterator);
    try {
      for (let x = 0; x < 4250; x++) noise.record(x + ',64,0', 1000, x >> 4, 0);
      const largeWalks = walks.mock.contexts.filter(map => map instanceof Map && map.size > 4096).length;
      expect(largeWalks).toBeLessThan(4);
      noise.record('0,64,0', 3600);
      noise.record('0,64,0', 4000);
      expect(noise.isNoisy('0,64,0', 4000)).toBe(true);
      expect(noise.isNoisy('0,64,0', 4001)).toBe(false);
      noise.record('0,64,0', 5000);
      expect(noise.isNoisy('0,64,0', 5000)).toBe(true);
      inst.emit('unload', 0, 0);
      expect(noise.isNoisy('0,64,0', 5000)).toBe(false);
    } finally {
      walks.mockRestore();
      noise.dispose();
    }
  });

  it('P2-2 returns nearest matches in deterministic order and formats only selected distances', () => {
    const { deps, inst, instanceId } = fixture();
    const center = { x: 8, y: 64, z: 8 };
    for (let x = 2; x <= 14; x++) for (let z = 2; z <= 14; z++) inst.world.setBlock(x, 64, z, S(1));
    const sqrt = vi.spyOn(Math, 'sqrt');
    try {
      const found = inspectWorld(deps, { instanceId, center, mode: 'scan', blocks: ['stone'], radius: 6, maxResults: 4 });
      expect(found).toMatchObject({
        totalMatches: 113, truncated: true,
        matches: [
          { pos: center, dist: 0 },
          { pos: { x: 7, y: 64, z: 8 }, dist: 1 },
          { pos: { x: 8, y: 64, z: 7 }, dist: 1 },
          { pos: { x: 8, y: 64, z: 9 }, dist: 1 },
        ],
      });
      expect(sqrt.mock.calls.length).toBe(4);
    } finally {
      sqrt.mockRestore();
    }
  });
});

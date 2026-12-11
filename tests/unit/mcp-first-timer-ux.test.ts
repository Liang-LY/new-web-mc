import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/server/mcp/server';
import { McpHttpHandler } from '../../src/server/mcp/http';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import type { McpDeps } from '../../src/server/mcp/views';
import { Manager } from '../../src/server/instance/manager';
import { ResourceLibrary } from '../../src/server/resources/library';
import { World } from '../../src/server/world/world';

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* ignore */ }
  }
  while (dirs.length) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function createDeps() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-first-timer-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const library = new ResourceLibrary(dir, { builtinDir: null });
  const mcp = mgr.mcp;
  const knowledge = new KnowledgeStore(dir);
  cleanups.push(() => {
    mcp.dispose();
    mgr.scheduler.stop();
  });
  return { mgr, library, mcp, knowledge } satisfies McpDeps;
}

async function withClient<T>(deps: McpDeps, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createMcpServer(deps);
  const client = new Client({ name: 'first-timer-unit', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await fn(client);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

function addInstance(mgr: Manager, name: string, ready: boolean) {
  const cfg = mgr.create({
    mcVersion: '1.12.2',
    name,
    host: '127.0.0.1',
    port: 25565,
    username: name,
    auth: 'offline',
    adapter: 'vanilla',
    autoReconnect: false,
    reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2,
    viewDistance: 4,
    simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  if (ready) {
    inst.conn = 'ready';
    inst.spawned = true;
    inst.inv.playerSynced = true;
    inst.world.columns.set(World.key(0, 0), { sections: Array(inst.world.sectionsCount).fill(null), receivedAt: Date.now() });
    inst.phys.pos = { x: 1.5, y: 6, z: 0.5 };
  }
  return { id: cfg.id, inst };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

describe('MCP first-timer usability & safety regressions', () => {
  it('provides parameter descriptions for 100% of top-level tool properties across all 17 tools', async () => {
    const deps = createDeps();
    await withClient(deps, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(17);
      const missing: string[] = [];
      for (const t of tools) {
        const props = (t.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {};
        for (const [key, schema] of Object.entries(props)) {
          if (!schema?.description || !schema.description.trim()) {
            missing.push(`${t.name}.${key}`);
          }
        }
      }
      expect(missing).toEqual([]);
    });
  });

  it('auto-discovers instances via observe_snapshot with omitted, empty, or null instanceId and lists available ids on unknown id', async () => {
    const deps = createDeps();
    await withClient(deps, async (client) => {
      // 0 instances
      const zero = await client.callTool({ name: 'observe_snapshot', arguments: {} });
      expect(zero.isError).toBeFalsy();
      expect(JSON.parse((zero.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ needInstanceId: true, instances: [] });

      // 1 ready + 1 offline -> auto-selects the ready instance even for "" or null
      const ready1 = addInstance(deps.mgr, 'BotReady1', true);
      addInstance(deps.mgr, 'BotOffline', false);
      for (const args of [{}, { instanceId: '' }, { instanceId: null }]) {
        const res = await client.callTool({ name: 'observe_snapshot', arguments: args as Record<string, unknown> });
        expect(res.isError).toBeFalsy();
        const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
        expect(body.autoSelectedInstance).toBe(true);
        expect(body.instance.id).toBe(ready1.id);
        expect(body.availableInstances).toHaveLength(2);
      }

      // 2 ready instances -> returns selection list
      const ready2 = addInstance(deps.mgr, 'BotReady2', true);
      const multi = await client.callTool({ name: 'observe_snapshot', arguments: {} });
      expect(multi.isError).toBeFalsy();
      const multiBody = JSON.parse((multi.content as Array<{ text: string }>)[0]!.text);
      expect(multiBody.needInstanceId).toBe(true);
      expect(multiBody.instances.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([ready1.id, ready2.id]));

      // Wrong instanceId returns available instances hint
      const wrong = await client.callTool({ name: 'observe_snapshot', arguments: { instanceId: 'default' } });
      expect(wrong.isError).toBe(true);
      const errText = (wrong.content as Array<{ text: string }>)[0]!.text;
      expect(errText).toContain(ready1.id);
      expect(errText).toContain(ready2.id);
    });
  });

  it('rejects drop_items when both slot and itemReg are omitted to prevent accidental drop of held item', async () => {
    const deps = createDeps();
    const { id, inst } = addInstance(deps.mgr, 'DropGuard', true);
    inst.inv.player[36] = { id: 4, count: 16, damage: 0, nbtHash: null, name: 'Cobblestone' } as any;
    await withClient(deps, async (client) => {
      const res = await client.callTool({ name: 'drop_items', arguments: { instanceId: id } });
      expect(res.isError).toBe(true);
      expect((res.content as Array<{ text: string }>)[0]!.text).toMatch(/必须显式指定 slot.*itemReg/);
    });
  });

  it('protects vanilla containers like minecraft:chest from dig_block even when no TileEntity packet was received', async () => {
    const deps = createDeps();
    const { id, inst } = addInstance(deps.mgr, 'ChestGuard', true);
    // Write chest directly into chunk section (simulating chunk packet with no TE payload)
    const col = inst.world.columns.get(World.key(0, 0))!;
    const sec = new Uint16Array(4096);
    sec[(6 * 16 + 0) * 16 + 3] = (54 << 4) | 2;
    col.sections[0] = sec;
    expect(inst.world.hasBlockEntity(3, 6, 0)).toBe(false);
    expect(inst.world.isKnownTeBlock(3, 6, 0)).toBe(false);
    await withClient(deps, async (client) => {
      const blocked = await client.callTool({
        name: 'interact_world',
        arguments: { instanceId: id, action: 'dig_block', pos: { x: 3, y: 6, z: 0 } },
      });
      expect(blocked.isError).toBe(true);
      expect((blocked.content as Array<{ text: string }>)[0]!.text).toMatch(/allowTileEntity: true/);
    });
  });

  it('applies safe default read-only auth for run_task_plan and provides actionable schema hint on invalid steps', async () => {
    const deps = createDeps();
    const { id } = addInstance(deps.mgr, 'TaskHint', true);
    await withClient(deps, async (client) => {
      const bad = await client.callTool({
        name: 'run_task_plan',
        arguments: { instanceId: id, task: { name: 'bad', steps: [{ type: 'move' }] } },
      });
      expect(bad.isError).toBe(true);
      expect((bad.content as Array<{ text: string }>)[0]!.text).toMatch(/kind（不是 type）/);

      const ok = await client.callTool({
        name: 'run_task_plan',
        arguments: { instanceId: id, task: { name: 'wait-only', steps: [{ id: 's1', kind: 'end' }] }, waitMs: 2000 },
      });
      expect(ok.isError).toBeFalsy();
      const body = JSON.parse((ok.content as Array<{ text: string }>)[0]!.text);
      expect(body.runtime.status).toBe('completed');
    });
  });

  it('mcp-stdio bridge recovers automatically after backend session eviction and delayed backend startup', async () => {
    const deps = createDeps();
    const { id } = addInstance(deps.mgr, 'StdioBot', true);
    const port = await freePort();
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-log-'));
    dirs.push(logDir);
    fs.writeFileSync(path.join(logDir, 'backend.pid'), JSON.stringify({ pid: process.pid, port, bind: '127.0.0.1' }));

    // Launch stdio bridge BEFORE backend starts (simulates host starting before new-web-mc)
    const child = spawn(process.execPath, [path.resolve('scripts/mcp-stdio.mjs')], {
      cwd: os.tmpdir(),
      env: { ...process.env, MC_LOG_DIR: logDir, MC_MCP_URL: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => { try { child.kill(); } catch { /* ignore */ } });
    const responses: Array<Record<string, any>> = [];
    child.stdout.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
        try { responses.push(JSON.parse(line)); } catch { /* ignore */ }
      }
    });
    const waitForId = async (rid: number, timeoutMs = 5000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const hit = responses.find((r) => r.id === rid);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 30));
      }
      return null;
    };

    // 1. Initial handshake fails while backend is offline
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }) + '\n');
    const r1 = await waitForId(1);
    expect(r1?.error).toBeTruthy();

    // 2. Start backend HTTP MCP server now
    const mcpHttp = new McpHttpHandler(deps);
    const server = http.createServer((req, res) => {
      if ((req.url ?? '').startsWith('/api/mcp')) {
        void mcpHttp.handle(req, res);
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    cleanups.push(async () => {
      await mcpHttp.closeAll();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // 3. Subsequent tool call auto-initializes session against newly started backend
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'observe_snapshot', arguments: {} },
    }) + '\n');
    const r2 = await waitForId(2);
    expect(r2?.error).toBeUndefined();
    expect(JSON.parse(r2!.result.content[0].text).instance.id).toBe(id);

    // 4. Evict all sessions on backend (simulating 5-min idle cleanup) -> next call auto-recovers
    await mcpHttp.closeAll();
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'observe_snapshot', arguments: { instanceId: id } },
    }) + '\n');
    const r3 = await waitForId(3);
    expect(r3?.error).toBeUndefined();
    expect(JSON.parse(r3!.result.content[0].text).instance.id).toBe(id);

    child.stdin.end();
    await new Promise((resolve) => child.on('close', resolve));
  });
});

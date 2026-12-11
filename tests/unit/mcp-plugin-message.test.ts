import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Manager } from '../../src/server/instance/manager';
import {
  encodePluginPayload,
  ensureHeldItem,
  mcpSendPluginMessage,
} from '../../src/server/mcp/actions';
import { KnowledgeStore } from '../../src/server/mcp/knowledge';
import { createMcpServer } from '../../src/server/mcp/server';
import { inspectWindow, type McpDeps } from '../../src/server/mcp/views';
import { ResourceLibrary } from '../../src/server/resources/library';
import { World } from '../../src/server/world/world';

const dirs: string[] = [];
const disposers: Array<() => Promise<void> | void> = [];

function makeTestEnv(mcVersion: '1.12.2' | '1.20.1' = '1.12.2') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-plug-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const library = new ResourceLibrary(path.join(dir, 'resources'));
  const knowledge = new KnowledgeStore(dir);
  const cfg = mgr.create({
    mcVersion,
    name: 'PluginBot',
    host: '127.0.0.1',
    port: 25565,
    username: 'PluginBot',
    auth: 'offline',
    adapter: mcVersion === '1.12.2' ? 'forge' : 'vanilla',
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

  const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
  inst.send = (name: string, data: Record<string, unknown>) => {
    sent.push({ name, data });
    return true;
  };
  disposers.push(() => mgr.mcp.dispose());
  return {
    deps: { mgr, library, mcp: mgr.mcp, knowledge } as McpDeps,
    instanceId: cfg.id,
    inst,
    mgr,
    sent,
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

describe('encodePluginPayload generic ByteBuf encoder', () => {
  it('encodes all supported big-endian field types accurately', () => {
    const buf = encodePluginPayload({
      fields: [
        { type: 'u8', value: 5 },
        { type: 'i8', value: -3 },
        { type: 'u16', value: 65500 },
        { type: 'i16', value: -1200 },
        { type: 'i32', value: 272 },
        { type: 'i64', value: '9007199254740993' },
        { type: 'f32', value: 1.5 },
        { type: 'f64', value: 3.25 },
        { type: 'bool', value: true },
        { type: 'varint', value: 300 },
        { type: 'utf8', value: 'AB' },
        { type: 'mc_string', value: 'hi' },
        { type: 'hex', value: 'cafe' },
      ],
    });
    let off = 0;
    expect(buf.readUInt8(off)).toBe(5); off += 1;
    expect(buf.readInt8(off)).toBe(-3); off += 1;
    expect(buf.readUInt16BE(off)).toBe(65500); off += 2;
    expect(buf.readInt16BE(off)).toBe(-1200); off += 2;
    expect(buf.readInt32BE(off)).toBe(272); off += 4;
    expect(buf.readBigInt64BE(off)).toBe(9007199254740993n); off += 8;
    expect(buf.readFloatBE(off)).toBe(1.5); off += 4;
    expect(buf.readDoubleBE(off)).toBe(3.25); off += 8;
    expect(buf.readUInt8(off)).toBe(1); off += 1;
    // VarInt(300) = 0xac 0x02
    expect(buf.subarray(off, off + 2).toString('hex')).toBe('ac02'); off += 2;
    expect(buf.subarray(off, off + 2).toString('utf8')).toBe('AB'); off += 2;
    // mc_string("hi") = 0x02 0x68 0x69
    expect(buf.subarray(off, off + 3).toString('hex')).toBe('026869'); off += 3;
    expect(buf.subarray(off, off + 2).toString('hex')).toBe('cafe'); off += 2;
    expect(off).toBe(buf.length);
  });

  it('supports dataHex and dataBase64, rejects mixed modes or >32767 bytes', () => {
    expect(encodePluginPayload({ dataHex: '05 00 01 10' }).toString('hex')).toBe('05000110');
    expect(encodePluginPayload({ dataBase64: Buffer.from('hello').toString('base64') }).toString('utf8')).toBe('hello');
    expect(() => encodePluginPayload({ dataHex: 'aa', dataBase64: 'qg==' })).toThrow(/三选一/);
    expect(() => encodePluginPayload({ dataHex: 'zz' })).toThrow(/十六进制/);
    expect(() => encodePluginPayload({ dataHex: '00'.repeat(32768) })).toThrow(/32767/);
  });
});

describe('mcpSendPluginMessage, channel telemetry & world look-flush', () => {
  it('tracks REGISTER/UNREGISTER & inbound mod_channel telemetry in inspectWindow', () => {
    const { deps, instanceId, inst } = makeTestEnv('1.12.2');
    const onMsg = (inst as any).onPluginMessage.bind(inst);
    onMsg('REGISTER', Buffer.from('FML\0TESTMOD\0OTHERMOD', 'utf8'));
    onMsg('UNREGISTER', Buffer.from('OTHERMOD', 'utf8'));
    onMsg('TESTMOD', Buffer.from([0x05, 0x00, 0x00, 0x01, 0x10]));

    const view = inspectWindow(deps, { instanceId });
    expect(view.modChannels).toBeDefined();
    expect(view.modChannels?.registered).toEqual(['TESTMOD']);
    expect(view.modChannels?.seen).toContain('TESTMOD');
    expect(view.modChannels?.recent[0]).toMatchObject({
      channel: 'TESTMOD',
      bytes: 5,
      hex: '0500000110',
    });
  });

  it('rejects system channels and unregistered mod channels unless allowUnregistered=true', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv('1.12.2');
    for (const sysCh of ['MC|Brand', 'FML|HS', 'REGISTER', 'FORGE', 'minecraft:register']) {
      await expect(
        mcpSendPluginMessage(deps, { instanceId, channel: sysCh, dataHex: '00' }),
      ).rejects.toThrow(/系统内部频道/);
    }

    (inst as any).onPluginMessage('REGISTER', Buffer.from('TESTMOD', 'utf8'));
    await expect(
      mcpSendPluginMessage(deps, { instanceId, channel: 'UNKNOWNCH', dataHex: '01' }),
    ).rejects.toThrow(/不在服务端已注册/);
    expect(sent).toHaveLength(0);

    const forced = await mcpSendPluginMessage(deps, {
      instanceId,
      channel: 'UNKNOWNCH',
      dataHex: 'aa55',
      allowUnregistered: true,
      waitMs: 0,
    });
    expect(forced.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ name: 'custom_payload', data: { channel: 'UNKNOWNCH' } });
    expect(Buffer.from(sent[0]!.data.data as Buffer).toString('hex')).toBe('aa55');
  });

  it('keeps an explicitly unregistered channel blocked even after inbound traffic until REGISTER', async () => {
    const { deps, instanceId, inst, sent } = makeTestEnv();
    const inbound = (inst as any).onPluginMessage.bind(inst);
    const send = (channel: string) => mcpSendPluginMessage(deps, { instanceId, channel, dataHex: '00', waitMs: 0 });
    expect((await send('DISCOVERY')).ok).toBe(true);
    inbound('REGISTER', Buffer.from('OLD'));
    inbound('OLD', Buffer.from([1]));
    inbound('UNREGISTER', Buffer.from('OLD'));
    inbound('OLD', Buffer.from([2]));
    expect(inst.seenModChannels.has('OLD')).toBe(true);
    await expect(send('OLD')).rejects.toThrow(/注册|注销/);
    await expect(send('NEVER')).rejects.toThrow(/注册/);
    inbound('REGISTER', Buffer.from('OLD'));
    expect((await send('OLD')).ok).toBe(true);
    expect(sent.filter(p => p.name === 'custom_payload')).toHaveLength(2);
  });

  it('sends custom_payload on registered channel, captures mod_channel replies, enforces lock and flattened format', async () => {
    const { deps, instanceId, inst, mgr, sent } = makeTestEnv('1.12.2');
    (inst as any).onPluginMessage('REGISTER', Buffer.from('CHAN_A', 'utf8'));

    const p = mcpSendPluginMessage(deps, {
      instanceId,
      channel: 'CHAN_A',
      fields: [{ type: 'u8', value: 5 }, { type: 'i32', value: 42 }],
      waitMs: 120,
    });
    setTimeout(() => {
      (inst as any).onPluginMessage('CHAN_A', Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    }, 30);

    const res = await p;
    expect(res.ok).toBe(true);
    expect(res.bytesSent).toBe(5);
    expect(res.hexSent).toBe('050000002a');
    expect(res.replies).toHaveLength(1);
    expect(res.replies[0]).toMatchObject({ channel: 'CHAN_A', bytes: 4, hex: 'deadbeef' });
    expect(sent.some((s) => s.name === 'custom_payload' && s.data.channel === 'CHAN_A')).toBe(true);

    mgr.mcp.manualLock(instanceId, 'locked by user');
    await expect(
      mcpSendPluginMessage(deps, { instanceId, channel: 'CHAN_A', dataHex: '01', waitMs: 0 }),
    ).rejects.toThrow(/locked by user/);

    // Flattened version requires namespace:path channel format
    const flat = makeTestEnv('1.20.1');
    await expect(
      mcpSendPluginMessage(flat.deps, {
        instanceId: flat.instanceId,
        channel: 'NO_NAMESPACE',
        dataHex: '01',
        allowUnregistered: true,
        waitMs: 0,
      }),
    ).rejects.toThrow(/namespace:path/);
  });

  it('rejects unknown fields on send_plugin_message via MCP schema', async () => {
    const { deps, instanceId } = makeTestEnv('1.12.2');
    const server = createMcpServer(deps);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'plug-cli', version: '1.0.0' });
    await client.connect(ct);
    disposers.push(async () => {
      await client.close();
      await server.close();
    });

    const bad = await client.callTool({
      name: 'send_plugin_message',
      arguments: { instanceId, channel: 'TEST', payload: '00' },
    });
    expect(bad.isError).toBe(true);
  });

  it('flushes look packet before block_place in useBlock and before use_item in useItemHold', async () => {
    const { inst, sent } = makeTestEnv('1.12.2');
    inst.world.columns.set(World.key(0, 0), { sections: Array(16).fill(null), receivedAt: Date.now() });
    inst.world.setBlock(1, 1, 1, 16);
    inst.phys.pos = { x: 0, y: 1, z: 0 };

    inst.useBlock({ x: 1, y: 1, z: 1 }, 1);
    const blockIdx = sent.findIndex((s) => s.name === 'block_place');
    const lookBeforeBlock = sent.slice(0, blockIdx).some((s) => s.name === 'look');
    expect(blockIdx).toBeGreaterThan(0);
    expect(lookBeforeBlock).toBe(true);

    sent.length = 0;
    const ac = new AbortController();
    await inst.useItemHold({ hand: 0, holdMs: 0, yaw: -45, pitch: 32 }, ac.signal);
    const useIdx = sent.findIndex((s) => s.name === 'use_item');
    const lookBeforeUse = sent.slice(0, useIdx).find((s) => s.name === 'look');
    expect(useIdx).toBeGreaterThan(0);
    expect(lookBeforeUse?.data).toMatchObject({ yaw: -45, pitch: 32 });
  });

  it('clamps creative auto-replenish count to item max stackSize (e.g. water_bucket -> count 1)', async () => {
    const { inst } = makeTestEnv('1.12.2');

    let requestedCount = -1;
    inst.creativeSet = async (slot, item) => {
      requestedCount = item?.count ?? 0;
      inst.inv.player[slot] = item ? { id: item.id, damage: item.damage, count: item.count, nbt: null, nbtHash: null } : null;
      return { txId: 'tx_wb', status: 'done' as const };
    };
    await ensureHeldItem(inst, new AbortController().signal, { itemReg: 'minecraft:water_bucket', autoCreative: true });
    expect(requestedCount).toBe(1);
    expect(inst.inv.player[36 + inst.inv.heldSlot]?.count).toBe(1);
  });
});

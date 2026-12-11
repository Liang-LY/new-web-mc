// Round 30, REAL Forge 1.7.10 (Chisel + Storage Drawers): two generic bugs found by playing with mod items/blocks.
//  1. right-click in the air with an item sent 'use_item', which protocol 5 does not have: the serializer wrote a bare
//     packet id 0 (keep_alive without its int) and the server kicked the bot (DecoderException, logs/r30-real-1710-modplay.log).
//  2. digging a block whose hardness is unknown (mod block): creative took the 5 s estimate; survival gave up 3 s after
//     the early "finished" although the server keeps breaking the block by itself.
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { legacyOutbound } from '../../src/server/instance/proto1710.js';
import { Instance } from '../../src/server/instance/instance.js';

const mc = createRequire(import.meta.url)('minecraft-protocol');
const inst = (mcVersion: '1.7.10' | '1.12.2') => new Instance({ id: `outbound-${mcVersion}`, name: 'o', host: '127.0.0.1', port: 25566,
  mcVersion, username: 'Probe1710', auth: 'offline', adapter: 'forge', autoReconnect: false,
  reconnectMaxAttempts: 0, reconnectBaseDelaySec: 2, viewDistance: 6, simulator: false });

describe('1.7.10 right-click in the air', () => {
  it('becomes the vanilla 1.7 block_place (-1, 255, -1) face 255 with the held item', () => {
    const w = legacyOutbound('use_item', { hand: 0 }, 3, null, false)!;
    expect(w.name).toBe('block_place');
    expect(w.data).toMatchObject({ location: { x: -1, y: 255, z: -1 }, direction: -1, heldItem: { blockId: -1 }, cursorX: 0, cursorY: 0, cursorZ: 0 });
    // wire bytes as the 1.7.10 server reads them: id 0x08, int x, ubyte y, int z, ubyte face (255 = use item)
    const b: Buffer = mc.createSerializer({ state: mc.states.PLAY, isServer: false, version: '1.7' }).createPacketBuffer({ name: w.name, params: w.data });
    expect(b[0]).toBe(0x08);
    expect(b.readInt32BE(1)).toBe(-1);
    expect(b[5]).toBe(255);
    expect(b.readInt32BE(6)).toBe(-1);
    expect(b[10]).toBe(255);
  });

  it('packets that protocol 5 does not have are refused instead of written as a broken packet', () => {
    expect(() => legacyOutbound('no_such_packet', {}, 3, null, false)).toThrow(/1\.7\.10/);
    const i = inst('1.7.10');
    const sent: string[] = [];
    i.conn = 'ready'; i.client = { write: (name: string) => sent.push(name) };
    expect(i.send('no_such_packet', {})).toBe(false);
    i.send('use_item', { hand: 0 });
    expect(sent).toEqual(['block_place']);
    const j = inst('1.12.2'); const sent12: string[] = [];
    j.conn = 'ready'; j.client = { write: (name: string) => sent12.push(name) };
    j.send('use_item', { hand: 0 });
    expect(sent12).toEqual(['use_item']); // 1.12.2 path unchanged
  });
});

describe('digging blocks of unknown hardness (mod blocks)', () => {
  afterEach(() => { vi.useRealTimers(); });
  const setup = () => {
    const i = inst('1.7.10');
    i.blocks.setForgeBlocks(new Map([[1, 'minecraft:stone'], [528, 'StorageDrawers:fullDrawers1']]));
    return i;
  };
  it('creative breaks every block at once; survival keeps the estimate for unknown blocks', () => {
    const i = setup();
    i.gameMode = 1;
    expect(i.breakTimeMs(528 << 4)).toBe(60);
    i.gameMode = 0;
    expect(i.breakTimeMs(528 << 4)).toBe(5000);
    expect(i.breakTimeMs(1 << 4)).toBeGreaterThan(60); // vanilla stone: from minecraft-data as before
  });
  it('survival: waits for the server to finish a mod block after the early "finished" (up to 22 s)', async () => {
    vi.useFakeTimers();
    const i = setup();
    i.conn = 'ready'; i.spawned = true; i.gameMode = 0; i.phys.pos = { x: 0.5, y: 64, z: 0.5 };
    const sent: Array<[string, any]> = [];
    i.client = { write: (name: string, data: any) => sent.push([name, data]) };
    let brokenAt = Infinity;
    (i.world as any).getState = () => (Date.now() >= brokenAt ? 0 : 528 << 4);
    const t0 = Date.now();
    brokenAt = t0 + 5000 + 12000; // the server needs 12 s more after the estimate
    const p = i.dig({ x: 1, y: 64, z: 0 }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(5000 + 12500);
    await expect(p).resolves.toBeUndefined();
    expect(sent.filter(([n, d]) => n === 'block_dig').map(([, d]) => d.status)).toEqual([0, 2]);
    // a block the server never breaks still ends with the clear error, within the page's 30 s request timeout
    brokenAt = Infinity;
    const q = i.dig({ x: 1, y: 64, z: 0 }, new AbortController().signal);
    const r = expect(q).rejects.toThrow(/未确认/);
    await vi.advanceTimersByTimeAsync(5000 + 22500);
    await r;
  });
});

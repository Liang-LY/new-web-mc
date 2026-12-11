import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InventoryView, ItemStack, WindowView } from '../../src/shared/types';
import { handleServerMessage, useStore } from '../../src/web/state/store';
import { world } from '../../src/web/state/world';
import { ws } from '../../src/web/state/ws';
import { buildMeClick } from '../../src/web/components/Inventory';
import { whiteLaceSkin } from '../../src/web/skins/white-lace';
import { frameContainsSecret, inspectChunk } from '../helpers/ws-evidence';

const stack: ItemStack = {
  id: 1, damage: 0, count: 4, nbtHash: 'armor', name: '盔甲',
  armor: { tex: 'armor/iron', layer: 1 }, durability: { remaining: 28, max: 32 },
};

function inventory(): InventoryView {
  const slots = Array<WindowView['slots'][number]>(46).fill(null);
  slots[10] = { ...stack, count: 7 };
  slots[36] = structuredClone(stack);
  const player = { windowId: 0, gen: 4, type: 'player', title: '', containerSlots: 0, slots, synced: true, needsResync: false };
  return { player, open: { ...player, windowId: 3, slots: [structuredClone(stack)] }, cursor: null, cursorKnown: true, heldSlot: 0, lastTx: [] };
}

// One full little-endian section at (-2, 1). The fixture has no dependency on the server encoder.
function chunkBytes(id: string, state: number) {
  const name = Buffer.from(id);
  const header = (2 + name.length + 3) & ~3;
  const frame = Buffer.alloc(header + 16 + 8192);
  frame[0] = 1;
  frame[1] = name.length;
  name.copy(frame, 2);
  frame.writeInt32LE(-2, header);
  frame.writeInt32LE(1, header + 4);
  frame.writeUInt16LE(1, header + 8);
  frame.writeUInt16LE(1, header + 10);
  frame[header + 14] = 16;
  frame.writeUInt16LE(state, header + 16);
  return frame;
}

afterEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  world.reset(null, 0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('browser resource and inventory review regressions', () => {
  it('decodes the instance, floor state and column from a Playwright binary frame; a type byte alone is insufficient', () => {
    const bytes = chunkBytes('other-world', 112);
    const view = Buffer.concat([Buffer.alloc(5), bytes]).subarray(5);
    expect(inspectChunk(view)).toEqual({ instanceId: 'other-world', x: -2, z: 1, full: true, floorState: 112 });
    expect(() => inspectChunk(bytes.subarray(0, 18))).toThrow();
    expect(inspectChunk(Buffer.from([2]))).toBeNull();
  });

  it('finds credentials inside binary WS payloads without mistaking bytes outside the view for a leak', () => {
    const secrets = ['示例口令', 'sample-token'].map(s => Buffer.from(s));
    for (const secret of secrets) {
      const bytes = Buffer.concat([Buffer.from([0xff, 0]), secret, Buffer.from([0, 0xfe])]);
      expect(frameContainsSecret(bytes, secrets)).toBe(true);
      expect(frameContainsSecret(bytes.subarray(1, 2), secrets)).toBe(false);
    }
    expect(frameContainsSecret('sample-token', secrets)).toBe(true);
  });
  it('advertises binaryChunks on hello and applies both wire formats only to the selected instance', () => {
    const sent: string[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      send(s: string) { sent.push(s); }
      close() {}
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
    const unsubscribe = ws.on(handleServerMessage);
    world.reset('review-A', 0, -64, 384, true);
    useStore.setState({ selected: 'review-A', worldView: true });
    try {
      ws.connect();
      const socket = ws.ws!;
      socket.onopen!.call(socket, new Event('open'));
      expect(JSON.parse(sent[0]!).msg).toEqual({ type: 'hello', clientId: ws.clientId, caps: { binaryChunks: true } });
      expect(socket.binaryType).toBe('arraybuffer');
      const deliver = (data: unknown) => socket.onmessage!.call(socket, new MessageEvent('message', { data }));
      deliver(Uint8Array.from(chunkBytes('review-A', 91)).buffer);
      expect(world.get(-32, -64, 16)).toBe(91);
      const other = chunkBytes('review-B', 37);
      deliver(Buffer.concat([Buffer.from([0]), other]).subarray(1));
      expect(world.get(-32, -64, 16)).toBe(91);
      const section = Buffer.alloc(8192);
      section.writeUInt16LE(53);
      const json = { type: 'chunk', instanceId: 'review-A', x: -2, z: 1, full: true, sections: [{ y: 0, data: section.toString('base64') }] };
      deliver(JSON.stringify(json));
      expect(world.get(-32, -64, 16)).toBe(53);
      deliver(JSON.stringify({ ...json, instanceId: 'review-B', x: 8 }));
      expect(world.get(128, -64, 16)).toBeUndefined();
    } finally {
      unsubscribe();
      ws.close();
    }
  });

  it.each([
    ['等待首个窗口快照', false, false, true, false],
    ['等待重同步', true, true, true, false],
    ['光标未知', true, false, false, false],
    ['任务选槽', true, false, true, true],
  ] as const)('blocks ME grid and background deposits during %s', (_label, synced, needsResync, cursorKnown, pickingSlot) => {
    const inv = inventory();
    Object.assign(inv.open!, { synced, needsResync });
    inv.cursorKnown = cursorKnown;
    expect(buildMeClick(inv, 'review-A', pickingSlot, 'iron', 0, true)).toBeNull();
    inv.cursor = stack;
    expect(buildMeClick(inv, 'review-A', pickingSlot, 'iron', 1)).toBeNull();
    expect(buildMeClick(inv, 'review-A', pickingSlot, null, 0)).toBeNull();
  });

  it('clears outstanding request deadlines and cancels the deferred reconnect when the WS client closes', async () => {
    vi.useFakeTimers();
    class Socket {
      static OPEN = 1;
      static CLOSING = 2;
      readyState = 1;
      send() {}
      close() { this.readyState = 3; }
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
    ws.connect();
    const socket = ws.ws!;
    const response = expect(ws.req({ type: 'subscribe', instanceId: 'a' })).rejects.toThrow('断开');
    socket.onclose!.call(socket, {} as CloseEvent);
    await response;
    expect(vi.getTimerCount()).toBe(1);
    ws.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(ws.ws).toBeNull();
  });

  it('preserves ME pickup, split, shift and cursor deposit when the window is ready', () => {
    const inv = inventory();
    const click = (key: string | null, button: 0 | 1, shift = false) => buildMeClick(inv, 'review-A', false, key, button, shift);
    expect(click('iron', 0)).toEqual({ type: 'inv.meClick', instanceId: 'review-A', windowId: 3, gen: 4, key: 'iron', action: 'pickup' });
    expect(click('iron', 1)?.action).toBe('split');
    expect(click('iron', 0, true)?.action).toBe('shift');
    expect(click(null, 0)).toBeNull();
    inv.cursor = stack;
    expect(click('iron', 0)?.key).toBeNull();
    expect(click(null, 1)).toMatchObject({ key: null, action: 'split' });
  });

  it('reuses hotbar and open-window item references across equivalent JSON snapshots', () => {
    useStore.setState({ selected: 'review-A' });
    const send = (inv: InventoryView | null) => handleServerMessage({ type: 'inventory', instanceId: 'review-A', inv });
    send(inventory());
    const first = useStore.getState().inventory!;
    const next = structuredClone(first);
    next.player.slots[10]!.count++;
    send(next);
    const merged = useStore.getState().inventory!;
    expect(merged.player.slots[36]).toBe(first.player.slots[36]);
    expect(merged.player.slots[10]).not.toBe(first.player.slots[10]);
    expect(merged.player.slots[10]?.count).toBe(8);
    expect(merged.open!.slots[0]).toBe(first.open!.slots[0]);
    for (const update of [{ icon: 'ironic' }, { durability: { remaining: 27, max: 32 } }, { armor: { tex: 'armor/iron', layer: 1 as const, tint: 0 } }]) {
      const changed = structuredClone(first);
      Object.assign(changed.player.slots[36]!, update);
      send(changed);
      expect(useStore.getState().inventory!.player.slots[36]).toEqual(changed.player.slots[36]);
      expect(useStore.getState().inventory!.player.slots[36]).not.toBe(first.player.slots[36]);
    }
    send(null);
    expect(useStore.getState().inventory).toBeNull();
  });

  it('keeps low-GPU HUD surfaces on the skin palette and allows state-specific node borders', () => {
    const appCss = readFileSync(new URL('../../src/web/styles/app.css', import.meta.url), 'utf8');
    const lowGpu = /html\[data-low-gpu="1"\] \.world-mode\s*\{([^}]+)\}/.exec(appCss)![1]!;
    expect(lowGpu).toMatch(/--hud-blur:\s*none/);
    expect(lowGpu).not.toMatch(/--(?:hud|hb|inv)-bg:\s*(?:#|rgb)/);
    expect(whiteLaceSkin.customCss).toMatch(/:where\(html\[data-skin="white-lace"\]\)\s+\.gnode\s*\{/);
    const tokens = whiteLaceSkin.tokens!;
    const luminance = (rgb: number[]) => rgb.reduce((sum, channel, i) => {
      const c = channel / 255;
      return sum + [0.2126, 0.7152, 0.0722][i]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
    for (const [bg, fg] of [['--hud-bg', '--hud-text'], ['--hb-bg', '--hud-text'], ['--inv-bg', '--inv-text']] as const) {
      const [r, g, b, a] = tokens[bg]!.match(/[\d.]+/g)!.map(Number);
      // Black scenery yields the darkest composite for these light, translucent surfaces.
      const background = luminance([r! * a!, g! * a!, b! * a!]);
      const text = luminance(tokens[fg]!.slice(1).match(/../g)!.map(hex => parseInt(hex, 16)));
      expect((background + 0.05) / (text + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

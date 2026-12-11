import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { clientMessage, type ServerMessage } from '../../src/shared/messages';
import { Gateway } from '../../src/server/gateway';
import { SocketRequestBudget } from '../../src/server/gateway/security';
import { Manager } from '../../src/server/instance/manager';
import { logger } from '../../src/server/diag/log';

type Ack = Extract<ServerMessage, { type: 'ack' }>;
type Chunk = Extract<ServerMessage, { type: 'chunk' }>;

class SocketFixture extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  frames: (ServerMessage | Buffer)[] = [];
  private sequence = 0;
  private pending = new Map<string, (ack: Ack) => void>();

  send(raw: string | Buffer) {
    const frame: ServerMessage | Buffer = Buffer.isBuffer(raw) ? raw : JSON.parse(raw);
    this.frames.push(frame);
    if (!Buffer.isBuffer(frame) && frame.type === 'ack') {
      this.pending.get(frame.rid)?.(frame);
      this.pending.delete(frame.rid);
    }
    if (Buffer.isBuffer(frame) || frame.type === 'chunk') this.emit('chunkFrame');
  }

  request(msg: object) {
    const rid = String(++this.sequence);
    return new Promise<Ack>((resolve) => {
      this.pending.set(rid, resolve);
      this.emit('message', JSON.stringify({ v: 1, rid, msg }));
    });
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  chunks() {
    return this.frames.filter((m): m is Chunk => !Buffer.isBuffer(m) && m.type === 'chunk');
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllEnvs();
});

function setup() {
  vi.stubEnv('MC_LOG_STDOUT', '0');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-gateway-unit-'));
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const server = http.createServer();
  const resourceRoots: string[] = [];
  const gw = new Gateway({
    bind: '127.0.0.1', port: 0, token: '', allowedOrigins: [], dataDir: dir, logDir: dir,
    timezone: 'Asia/Shanghai', resourceRoots, mode: 'normal', root: dir, sessionSecret: '', builtinDir: null,
  }, mgr, server);
  const cfg = mgr.create({
    name: 'unit', username: 'UnitBot', host: 'localhost', port: 25565, auth: 'offline', adapter: 'vanilla',
    autoReconnect: false, reconnectBaseDelaySec: 2, reconnectMaxAttempts: 0, viewDistance: 4, simulator: true,
  });
  const { inst } = mgr.get(cfg.id);
  const peers: SocketFixture[] = [];
  const socket = () => {
    const peer = new SocketFixture();
    peers.push(peer);
    gw['onConnection'](peer as unknown as WebSocket);
    return peer;
  };
  cleanups.push(() => {
    for (const peer of peers) peer.close();
    server.emit('close');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, mgr, gw, inst, id: cfg.id, resourceRoots, socket, server };
}

const hello = { type: 'hello', clientId: 'fixture-page' };

function column(value: number) {
  const section = new Uint16Array(4096);
  section[0] = value;
  return { sections: [section], receivedAt: 0 };
}

async function showWorld(socket: SocketFixture, instanceId: string, caps?: { binaryChunks?: boolean }) {
  expect((await socket.request({ ...hello, caps })).ok).toBe(true);
  expect((await socket.request({ type: 'settings.set', renderMode: 'fluid', viewDistance: 4, worldView: true })).ok).toBe(true);
  expect((await socket.request({ type: 'subscribe', instanceId })).ok).toBe(true);
}

describe('WebSocket ownership', () => {
  it('preserves the display ID while isolating two connections carrying the same ID', async () => {
    const { socket, id, inst, mgr } = setup();
    const a = socket(), b = socket();
    await a.request(hello);
    await b.request(hello);
    expect((await a.request({ type: 'control.claim', instanceId: id })).ok).toBe(true);
    expect(inst.controlOwner).toBe(hello.clientId);
    expect((await b.request({ type: 'control.claim', instanceId: id })).ok).toBe(false);
    expect((await b.request({ type: 'input.look', instanceId: id, yaw: 55, pitch: 0 })).ok).toBe(false);
    expect((await b.request({ type: 'control.release', instanceId: id })).ok).toBe(false);
    const released = vi.spyOn(mgr.mcp, 'onHumanRelease');
    b.close();
    socket().close();
    expect(released).not.toHaveBeenCalled();
    expect((await a.request({ type: 'input.look', instanceId: id, yaw: 90, pitch: 0 })).ok).toBe(true);
    expect(inst.phys.yaw).toBe(90);
    a.close();
    expect(inst.controlOwner).toBeNull();
    expect(released.mock.calls).toEqual([[id]]);
  });

  it('rejects a second hello before identity or capabilities change', async () => {
    const { socket } = setup();
    const peer = socket();
    expect((await peer.request(hello)).ok).toBe(true);
    expect((await peer.request({ ...hello, clientId: 'other-page', caps: { binaryChunks: true } })).ok).toBe(false);
    expect(peer.frames.filter((m) => !Buffer.isBuffer(m) && m.type === 'hello.ok')).toHaveLength(1);
  });

  it('releases only a matching nonempty connection and cancels ongoing manual work on release', async () => {
    const { socket, id, inst } = setup();
    const peer = socket();
    await peer.request(hello);
    await peer.request({ type: 'control.claim', instanceId: id });
    inst.releaseControl('');
    expect(inst.controlOwner).toBe(hello.clientId);
    let signal: AbortSignal | undefined;
    const open = vi.spyOn(inst, 'openContainer').mockImplementation((_block, ownerSignal) => {
      signal = ownerSignal;
      return new Promise((resolve) => ownerSignal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const pending = peer.request({ type: 'inv.open', instanceId: id, block: { x: 0, y: 2, z: 0 } });
    expect(open).toHaveBeenCalledOnce();
    await peer.request({ type: 'control.release', instanceId: id });
    expect(signal?.aborted).toBe(true);
    await pending;
  });

  it('does not authorize queued inventory operations with a later claim by the same connection', async () => {
    const { socket, id, inst } = setup();
    const peer = socket();
    await peer.request(hello);
    await peer.request({ type: 'control.claim', instanceId: id });
    let dispatch!: () => void;
    const barrier = new Promise<void>((resolve) => { dispatch = resolve; });
    const dispatchResult = async (shouldSend?: () => string | null) => {
      await barrier;
      return { txId: 'fixture', status: 'rejected' as const, reason: shouldSend?.() ?? 'fixture sent' };
    };
    vi.spyOn(inst.inv, 'click').mockImplementation((_req, check) => dispatchResult(check));
    vi.spyOn(inst.inv, 'guiButton').mockReturnValue(null);
    vi.spyOn(inst.inv, 'buttonClick').mockImplementation((_req, check) => dispatchResult(check));
    vi.spyOn(inst.inv, 'creativeSet').mockImplementation((_slot, _item, _source, check) => dispatchResult(check));
    inst.spawned = true;
    inst.gameMode = 1;
    const pending = [
      peer.request({ type: 'inv.click', instanceId: id, windowId: 0, gen: 0, slot: 9, button: 0 }),
      peer.request({ type: 'inv.button', instanceId: id, windowId: 1, gen: 0, button: 1 }),
      peer.request({ type: 'inv.creative', instanceId: id, slot: 9, item: null }),
    ];
    await peer.request({ type: 'control.release', instanceId: id });
    await peer.request({ type: 'control.claim', instanceId: id });
    dispatch();
    for (const ack of await Promise.all(pending)) expect(ack.data).toMatchObject({ reason: '手动控制已释放' });
  });
});

describe('protocol 1 chunks and backpressure', () => {
  it('accepts optional boolean capabilities and rejects malformed values', () => {
    expect(clientMessage.parse({ ...hello, caps: { binaryChunks: false } })).toMatchObject({ caps: { binaryChunks: false } });
    expect(clientMessage.safeParse({ ...hello, caps: { binaryChunks: 'true' } }).success).toBe(false);
  });

  it('negotiates the backfill and live wire format independently for each page', async () => {
    const { socket, inst, id } = setup();
    inst.spawned = true;
    const wide = new Uint32Array(4096);
    wide[0] = 0x12345678;
    inst.world.columns.set('0,0', { sections: [column(16).sections[0]!, null, wide], receivedAt: 0 });
    const legacy = socket(), binary = socket();
    await showWorld(legacy, id);
    await showWorld(binary, id, { binaryChunks: true });
    inst.emit('chunk', 0, 0);
    expect(legacy.frames.some(Buffer.isBuffer)).toBe(false);
    expect(legacy.chunks()).toHaveLength(2);
    for (const frame of legacy.chunks()) {
      expect(frame).toMatchObject({ instanceId: id, x: 0, z: 0, full: true });
      expect(frame.sections.map((s) => [s.y, s.bits])).toEqual([[0, undefined], [2, 32]]);
      expect(Buffer.from(frame.sections[0]!.data, 'base64').readUInt16LE()).toBe(16);
      expect(Buffer.from(frame.sections[1]!.data, 'base64').readUInt32LE()).toBe(0x12345678);
    }
    expect(binary.chunks()).toHaveLength(0);
    expect(binary.frames.filter(Buffer.isBuffer).map((b) => b[0])).toEqual([1, 1]);
  });

  it('coalesces updates to an already-sent column and retries its latest state after drain', async () => {
    const { socket, inst, id, gw } = setup();
    inst.spawned = true;
    inst.world.columns.set('0,0', column(16));
    const peer = socket();
    await showWorld(peer, id);
    peer.frames = [];
    peer.bufferedAmount = 8 * 1024 * 1024;
    inst.world.columns.set('0,0', column(32));
    inst.emit('chunk', 0, 0);
    inst.world.columns.set('0,0', column(48));
    inst.emit('chunk', 0, 0);
    gw['reconcileChunks']();
    expect(peer.frames.length).toBe(0);
    peer.bufferedAmount = 0;
    gw['reconcileChunks']();
    gw['reconcileChunks']();
    expect(peer.chunks()).toHaveLength(1);
    expect(Buffer.from(peer.chunks()[0]!.sections[0]!.data, 'base64').readUInt16LE()).toBe(48);
  });

  it('stops a backfill batch when one column crosses the socket watermark', async () => {
    const { socket, inst, id, gw } = setup();
    inst.spawned = true;
    for (let x = 0; x < 3; x++) inst.world.columns.set(x + ',0', column(16));
    const peer = socket();
    peer.once('chunkFrame', () => { peer.bufferedAmount = 8 * 1024 * 1024; });
    await showWorld(peer, id, { binaryChunks: true });
    expect(peer.frames.filter(Buffer.isBuffer)).toHaveLength(1);
    peer.bufferedAmount = 0;
    gw['reconcileChunks']();
    expect(peer.frames.filter(Buffer.isBuffer)).toHaveLength(3);
  });
});

describe('gateway resource and lifecycle boundaries', () => {
  it('checks the selected root for each canonical file and refuses non-regular entries', async () => {
    const { socket, dir, gw, resourceRoots } = setup();
    const root = path.join(dir, 'authorized'), other = path.join(dir, 'other');
    fs.mkdirSync(root);
    fs.mkdirSync(other);
    resourceRoots.push(root, other);
    const entry = path.join(root, 'pack.zip'), outside = path.join(other, 'data.zip');
    fs.writeFileSync(entry, 'fixture');
    fs.writeFileSync(outside, 'fixture');
    const read = vi.spyOn(gw.library, 'importFile').mockRejectedValue(new Error('fixture archive'));
    const peer = socket();
    await peer.request(hello);
    const request = { type: 'resources.import', rootIndex: 0, relPath: '.', instanceId: null };
    // Substitute the OS canonicalization result so file-link privileges are unnecessary on Windows.
    const realpath = fs.realpathSync;
    const canonical = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike) =>
      p === entry ? outside : realpath(p)) as typeof fs.realpathSync);
    expect((await peer.request(request)).ok).toBe(false);
    canonical.mockRestore();
    fs.mkdirSync(path.join(root, 'folder.jar'));
    expect((await peer.request(request)).ok).toBe(false);
    expect(read).not.toHaveBeenCalled();
    fs.rmdirSync(path.join(root, 'folder.jar'));
    expect((await peer.request(request)).ok).toBe(true);
    await gw['resQueue'];
    expect(read.mock.calls.map(([file]) => file)).toEqual([realpath(entry)]);
  });

  it('keeps rate and outstanding request budgets independent per connection', () => {
    const first = new SocketRequestBudget(2, 3, 1);
    const second = new SocketRequestBudget(2, 3, 1);
    const now = performance.now();
    expect([first.takeToken(now), first.takeToken(now), first.takeToken(now), first.takeToken(now)]).toEqual([true, true, true, false]);
    expect(second.takeToken(now)).toBe(true);
    expect(first.takeToken(now + 500)).toBe(true);
    expect(first.begin()).toBe(true);
    expect(first.begin()).toBe(false);
    expect(second.begin()).toBe(true);
    first.end();
    expect(first.begin()).toBe(true);
  });

  it('rechecks a selected file when its import reaches the head of the queue', async () => {
    const { socket, dir, gw, resourceRoots } = setup();
    const root = path.join(dir, 'selected-root');
    fs.mkdirSync(root);
    resourceRoots.push(root);
    const first = path.join(root, 'first.jar'), second = path.join(root, 'next.zip');
    for (const file of [first, second]) fs.writeFileSync(file, 'fixture');
    let finish!: () => void;
    const barrier = new Promise<void>((resolve) => { finish = resolve; });
    const read = vi.spyOn(gw.library, 'importFile').mockImplementation(async () => {
      await barrier;
      throw new Error('fixture archive');
    });
    const peer = socket();
    await peer.request(hello);
    try {
      for (const file of [first, second]) {
        const ack = await peer.request({ type: 'resources.import', rootIndex: 0, relPath: path.basename(file), instanceId: null });
        expect(ack.ok).toBe(true);
      }
      expect(read.mock.calls.map(([file]) => file)).toEqual([first]);
      const realpath = fs.realpathSync;
      vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike) =>
        p === second ? path.join(dir, 'moved.zip') : realpath(p)) as typeof fs.realpathSync);
    } finally {
      finish();
      await gw['resQueue'];
    }
    expect(read.mock.calls.map(([file]) => file)).toEqual([first]);
    expect(gw['resourcesView'](null).job.errors.join(' ')).toContain('next.zip');
  });

  it('admits 64 slow handlers per connection and frees capacity once they settle', async () => {
    const { socket, mgr } = setup();
    const busy = socket(), other = socket();
    await busy.request(hello);
    await other.request(hello);
    let finish!: () => void;
    const barrier = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(mgr.accounts, 'resolveSite').mockImplementation(async () => {
      await barrier;
      return { root: 'fixture', name: 'fixture', skinDomains: [] };
    });
    const request = { type: 'account.site.resolve', url: 'fixture' };
    const pending = Array.from({ length: 64 }, () => busy.request(request));
    const quick = { type: 'subscribe', instanceId: null };
    try {
      expect((await busy.request(quick)).ok).toBe(false);
      expect((await other.request(quick)).ok).toBe(true);
    } finally { finish(); }
    expect((await Promise.all(pending)).filter((ack) => ack.ok)).toHaveLength(64);
    expect((await busy.request(quick)).ok).toBe(true);
  });

  it('unsubscribes the closed gateway from process-wide logs', () => {
    const { gw, server } = setup();
    server.emit('close');
    const count = gw['logBuf'].length;
    logger.info('fixture', 'after closing gateway');
    expect(gw['logBuf']).toHaveLength(count);
  });
});

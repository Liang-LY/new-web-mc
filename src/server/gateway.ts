import { NameResolver, type NameHow } from './resources/names.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { clientEnvelope, type ClientMessage, type ServerMessage, type ResourcesView, type BlockInfoWire, type ChunkSectionWire, type ItemSearchResult } from '../shared/messages.js';
import type { ChunkSection } from '../shared/block-state.js';
import { DEFAULT_MC_VERSION, PROTOCOL_VERSION, versionSpecOf, type ChatLine, type ChatSeg, type EntityView, type PlayerView } from '../shared/types.js';
import type { AppConfig } from './config.js';
import { authorized as isAuthorized, hostOk as isHostOk, originOk as isOriginOk, SocketRequestBudget } from './gateway/security.js';
import { serveStatic } from './gateway/static.js';
import type { Manager } from './instance/manager.js';
import { newId } from './instance/manager.js';
import type { Instance } from './instance/instance.js';
import { ActionError, REACH } from './instance/instance.js';
import { logger, onLog, recentLogs } from './diag/log.js';
import { World, type Column } from './world/world.js';
import { safeResolve, SKIN_KEY } from './resources/importer.js';
import { creativeTabs } from './world/creative.js';
import { lookFor, MAX_TILES, tilePng } from './resources/appearance.js';
import { rankTextures, textureGroups, type AutoLookMatch } from '../shared/looks.js';
import { EmptyResourcePackError, ResourceLibrary, type Profile } from './resources/library.js';
import { I18nSyncService } from './resources/i18nSync.js';
import { McpHttpHandler } from './mcp/http.js';
import { computeModListHash } from './mcp/knowledge.js';

const SERVER_VERSION = '0.1.0';
/** boxes per partial block state sent to the renderer (fences/panes/stairs have a few) */
const MAX_WIRE_BOXES = 16;
const IS_NATIVE_LE = os.endianness() === 'LE';
const INV_COALESCE_MS = 25;
const CHUNK_HIGH_WATERMARK = 4 * 1024 * 1024;

/**
 * Encode a chunk column into a Little-Endian, strictly 4-byte-aligned binary WebSocket frame (magic 0x01):
 *  - byte 0 (u8): 0x01
 *  - byte 1 (u8): idLen (UTF-8 byte length of instanceId)
 *  - bytes 2 .. 2+idLen-1: instanceId UTF-8 bytes
 *  - zero-padded to headerOffset = (2 + idLen + 3) & ~3
 *  - headerOffset + 0 (i32 LE): x
 *  - headerOffset + 4 (i32 LE): z
 *  - headerOffset + 8 (u16 LE): sectionCount (N)
 *  - headerOffset + 10 (u16 LE): flags (bit 0 = full ? 1 : 0)
 *  - dirOffset = headerOffset + 12: N * 4 bytes [sy: u16 LE, bits: u8 (16|32), reserved: u8 (0)]
 *  - dataOffset = dirOffset + N * 4: concatenated raw LE section buffers (8192B for 16-bit, 16384B for 32-bit)
 */
export function encodeBinaryChunkFrame(
  instanceId: string,
  x: number,
  z: number,
  sections: readonly (ChunkSection | null)[],
  full: boolean,
): Buffer {
  const idBytes = Buffer.from(instanceId, 'utf8');
  const idLen = Math.min(255, idBytes.length);
  const headerOffset = (2 + idLen + 3) & ~3;
  let sectionCount = 0;
  let payloadBytes = 0;
  for (let sy = 0; sy < sections.length; sy++) {
    const s = sections[sy];
    if (!s) continue;
    sectionCount++;
    payloadBytes += s instanceof Uint32Array ? 16384 : 8192;
  }
  const dirOffset = headerOffset + 12;
  const dataOffset = dirOffset + sectionCount * 4;
  const buf = Buffer.allocUnsafe(dataOffset + payloadBytes);
  buf[0] = 0x01;
  buf[1] = idLen;
  if (idLen > 0) idBytes.copy(buf, 2, 0, idLen);
  for (let p = 2 + idLen; p < headerOffset; p++) buf[p] = 0;

  buf.writeInt32LE(x | 0, headerOffset);
  buf.writeInt32LE(z | 0, headerOffset + 4);
  buf.writeUInt16LE(sectionCount, headerOffset + 8);
  buf.writeUInt16LE(full ? 1 : 0, headerOffset + 10);

  let dirPos = dirOffset;
  let payPos = dataOffset;
  for (let sy = 0; sy < sections.length; sy++) {
    const s = sections[sy];
    if (!s) continue;
    const is32 = s instanceof Uint32Array;
    const byteLen = is32 ? 16384 : 8192;
    buf.writeUInt16LE(sy, dirPos);
    buf[dirPos + 2] = is32 ? 32 : 16;
    buf[dirPos + 3] = 0;
    dirPos += 4;
    if (IS_NATIVE_LE && s.byteLength === byteLen) {
      Buffer.from(s.buffer, s.byteOffset, byteLen).copy(buf, payPos);
    } else if (is32) {
      for (let i = 0; i < 4096; i++) buf.writeUInt32LE(s[i] ?? 0, payPos + i * 4);
    } else {
      for (let i = 0; i < 4096; i++) buf.writeUInt16LE(s[i] ?? 0, payPos + i * 2);
    }
    payPos += byteLen;
  }
  return buf;
}

function encodeJsonChunkFrame(instanceId: string, x: number, z: number, column: Column): string {
  const sections: ChunkSectionWire[] = [];
  for (const [y, section] of column.sections.entries()) {
    if (!section) continue;
    const wide = section instanceof Uint32Array;
    let bytes = Buffer.from(section.buffer, section.byteOffset, section.byteLength);
    if (!IS_NATIVE_LE) bytes = wide ? Buffer.from(bytes).swap32() : Buffer.from(bytes).swap16();
    sections.push({ y, data: bytes.toString('base64'), ...(wide ? { bits: 32 as const } : {}) });
  }
  return JSON.stringify({ type: 'chunk', instanceId, x, z, full: true, sections } satisfies ServerMessage);
}

interface ChunkFrames { binary?: Buffer; json?: string }

interface Client {
  ws: WebSocket;
  readonly connId: string;
  clientId: string;
  binaryChunks: boolean;
  sub: string | null;
  sentChunks: Set<string>;
  dirtyChunks: Set<string>;
  sentStates: Set<number>;
  viewDistance: number;
  worldView: boolean;
  pendingPlayer: boolean;
  lastPlayerAt: number;
  lastPhysTick: number;
  /** profile version the page's block info was built with (resend when it changes) */
  resVersion: number;
}

interface ResourceBatch {
  id: string;
  instanceId: string | null;
  label: string;
  releaseProfiles: () => void;
  busy: number;
  timer: NodeJS.Timeout;
  closed: boolean;
  discarded: string[];
}

export class Gateway {
  private wss: WebSocketServer;
  private clients = new Set<Client>();
  private logBuf: ServerMessage[] = [];
  /** persistent resource library (data/resources): survives restarts, imports accumulate, per-instance lists */
  readonly library: ResourceLibrary;
  private readonly i18nSync: I18nSyncService;
  private resJob: ResourcesView['job'] = { status: 'idle', label: null, target: null, message: null, errors: [], at: 0 };
  private resQueue: Promise<void> = Promise.resolve();
  private resourceBatches = new Map<string, ResourceBatch>();
  private finishedResourceBatches = new Map<string, { ok: true }>();
  private summaryDirty = new Set<string>();
  private entityBuf = new Map<string, { upsert: Set<number>; remove: Set<number> }>();
  private invFlushTimers = new Map<string, NodeJS.Timeout>();
  private invDirty = new Set<string>();
  private lastInvAt = new Map<string, number>();
  private lastInvOpenKey = new Map<string, string>();
  private manualDigs = new Map<string, AbortController>();
  private mcpHttp: McpHttpHandler;

  constructor(private cfg: AppConfig, private mgr: Manager, public server: http.Server) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
    this.library = new ResourceLibrary(path.join(cfg.dataDir, 'resources'), { builtinDir: cfg.builtinDir ?? null });
    this.i18nSync = new I18nSyncService(path.join(cfg.dataDir, 'resources', 'i18n-cache'));
    for (const e of this.library.errors) logger.warn('resources', e);
    if (this.library.packs().length) logger.info('resources', `资源库：${this.library.packs().length} 个已保存的资源包（重启后无需重新导入）`);
    mgr.accounts.on('changed', () => this.broadcast(this.accountsMsg()));
    server.on('upgrade', (req, sock, head) => {
      if (!this.hostOk(req) || !this.authorized(req) || !this.originOk(req)) {
        sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        sock.destroy();
        return;
      }
      this.wss.handleUpgrade(req, sock, head, (ws) => this.onConnection(ws));
    });
    for (const id of mgr.entries.keys()) this.bindInstance(id);
    mgr.on('instance.added', (id: string) => this.bindInstance(id));
    mgr.on('summary', (id: string) => this.summaryDirty.add(id));
    mgr.on('runtime', (id: string) => { try { this.broadcast({ type: 'task.runtime', rt: mgr.runtimeView(id) }); this.summaryDirty.add(id); } catch { /* removed */ } });
    mgr.on('targets', (id: string) => this.broadcast({ type: 'targets', instanceId: id, list: mgr.targets.filter((t) => t.instanceId === id) }));
    mgr.on('tasks', () => this.broadcast({ type: 'tasks', list: mgr.tasks }));
    mgr.on('notify', (iid: string, msg: string) => this.broadcast({ type: 'log', entries: [{ t: Date.now(), level: 'info', instanceId: iid, area: 'notify', msg }] }));
    this.mcpHttp = new McpHttpHandler({ mgr, library: this.library, mcp: mgr.mcp, knowledge: mgr.knowledge });
    mgr.mcp.on('state', (state) => this.toSubscribers(state.instanceId, { type: 'mcp.state', state }));
    mgr.mcp.on('sessions', (count: number) => this.broadcast({ type: 'mcp.sessions', count }));
    const unsubscribeLog = onLog((e) => this.logBuf.push({ type: 'log', entries: [e] }));
    const timers = [
      setInterval(() => this.flush(), 200),
      setInterval(() => this.reconcileChunks(), 400),
      setInterval(() => this.sendDiag(), 1000),
    ];
    for (const t of timers) t.unref?.();
    server.once('close', () => {
      unsubscribeLog();
      for (const t of timers) clearInterval(t);
      if (this.playerPumpTimer) { clearInterval(this.playerPumpTimer); this.playerPumpTimer = null; }
      for (const t of this.invFlushTimers.values()) clearTimeout(t);
      this.invFlushTimers.clear();
      this.invDirty.clear();
      for (const batch of this.resourceBatches.values()) clearTimeout(batch.timer);
      void this.mcpHttp.closeAll();
      mgr.mcp.dispose();
      this.library.dispose();
    });
  }

  // ---------------------------------------------------------------- security
  authorized(req: http.IncomingMessage): boolean {
    return isAuthorized(req, this.cfg);
  }
  /**
   * Anti DNS-rebinding: in token-less loopback mode the browser must address us by a loopback name.
   * (A rebinding attacker's page carries Host: attacker.example, which would otherwise equal its Origin.)
   * With a token, the HttpOnly SameSite=Strict cookie is host-bound, so any Host is acceptable.
   */
  hostOk(req: http.IncomingMessage): boolean {
    return isHostOk(req, this.cfg);
  }
  originOk(req: http.IncomingMessage): boolean {
    return isOriginOk(req, this.cfg);
  }

  handleHttp(req: http.IncomingMessage, res: http.ServerResponse, distDir: string) {
    const url = new URL(req.url ?? '/', 'http://x');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!this.hostOk(req)) return this.json(res, 421, { ok: false, error: '无效的 Host（仅允许通过本机地址访问；远程访问请配置 MC_ACCESS_TOKEN）' });
    // CSRF: every state-changing request must come from our own origin (browsers always send Origin on POST)
    if (req.method !== 'GET' && req.method !== 'HEAD' && !this.originOk(req)) return this.json(res, 403, { ok: false, error: '跨站请求被拒绝' });
    if (url.pathname === '/api/health') return this.json(res, 200, { ok: true, version: SERVER_VERSION, protocol: PROTOCOL_VERSION });
    if (url.pathname === '/api/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try {
          const { token } = JSON.parse(body);
          const a = Buffer.from(String(token)), b = Buffer.from(this.cfg.token);
          if (this.cfg.token && a.length === b.length && crypto.timingSafeEqual(a, b)) {
            res.setHeader('Set-Cookie', `mcsess=${this.cfg.sessionSecret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
            return this.json(res, 200, { ok: true });
          }
        } catch { /* fallthrough */ }
        this.json(res, 401, { ok: false, error: '访问令牌错误' });
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (!this.authorized(req)) return this.json(res, 401, { ok: false, error: '需要登录' });
      if (url.pathname === '/api/mcp') {
        void this.mcpHttp.handle(req, res).catch((e) => {
          logger.error('mcp', `MCP HTTP 处理异常: ${(e as Error).message}`);
          if (!res.headersSent) this.json(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: (e as Error).message }, id: null });
        });
        return;
      }
      if (url.pathname === '/api/resources/upload' && req.method === 'POST') return this.upload(req, res);
      if (url.pathname === '/api/resources/batch' && req.method === 'POST') return this.beginResourceBatch(url, res);
      const batchFinish = /^\/api\/resources\/batch\/([0-9a-f]{32})\/finish$/.exec(url.pathname);
      if (batchFinish && req.method === 'POST') return this.finishResourceBatch(batchFinish[1]!, res);
      if (url.pathname === '/api/resources/atlas.png' && req.method === 'GET') {
        const key = url.searchParams.get('p') ?? 'shared';
        if (!this.library.isValidKey(key)) return this.json(res, 404, { ok: false, error: '没有这个材质列表' });
        const prof = this.library.profile(key);
        const png = prof.appearance?.png;
        if (!png) return this.json(res, 404, { ok: false, error: '尚未导入材质' });
        const h = url.searchParams.get('h');
        if (url.searchParams.get('v') !== String(prof.version) || (h !== null && h !== prof.atlasHash)) return this.json(res, 404, { ok: false, error: '图集已更新，请使用新地址' });
        // versioned URL (?v=N): a new import gets a new version, so the image can be cached
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=31536000, immutable' });
        return res.end(png);
      }
      if (url.pathname === '/api/resources/icon.png' && req.method === 'GET') {
        // inventory icon (32x32) rendered on demand; only keys the backend handed out for this profile version
        const key = url.searchParams.get('p') ?? 'shared';
        if (!this.library.isValidKey(key)) return this.json(res, 404, { ok: false, error: '没有这个材质列表' });
        const prof = this.library.profile(key);
        if (url.searchParams.get('v') !== String(prof.version)) return this.json(res, 404, { ok: false, error: '资源已更新，请使用新地址' });
        const png = prof.icons.render(url.searchParams.get('k') ?? '');
        if (!png) return this.json(res, 404, { ok: false, error: '没有这个图标' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=31536000, immutable' });
        return res.end(png);
      }
      if (url.pathname === '/api/resources/gui.png' && req.method === 'GET') {
        // GUI texture of a machine window (decoded + re-encoded at import time), from the given profile
        const key = url.searchParams.get('p') ?? 'shared';
        if (!this.library.isValidKey(key)) return this.json(res, 404, { ok: false, error: '没有这个材质列表' });
        const prof = this.library.profile(key);
        if (url.searchParams.get('v') !== String(prof.version)) return this.json(res, 404, { ok: false, error: '资源已更新，请使用新地址' });
        const texKey = url.searchParams.get('t') ?? '';
        const guiMap = prof.gui as Map<string, Buffer> & { getAsync?: (k: string) => Promise<Buffer | undefined> };
        if (typeof guiMap.getAsync === 'function') {
          void guiMap.getAsync(texKey).then(
            (png) => {
              if (res.writableEnded) return;
              if (!png) return this.json(res, 404, { ok: false, error: '没有这个界面贴图' });
              res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
              res.end(png);
            },
            (err) => {
              if (res.writableEnded) return;
              const code = (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 404 : 500;
              this.json(res, code, { ok: false, error: code === 404 ? '没有这个界面贴图' : '读取界面贴图失败' });
            },
          );
          return;
        }
        const png = prof.gui.get(texKey);
        if (!png) return this.json(res, 404, { ok: false, error: '没有这个界面贴图' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
        return res.end(png);
      }
      const sk = /^\/api\/skins\/([0-9a-f]{24})\.png$/.exec(url.pathname);
      if (sk && req.method === 'GET') {
        // player skins the backend fetched (allowed skin domains only) and re-encoded; unknown ids are 404
        const png = this.mgr.skins.get(sk[1]!);
        if (!png) return this.json(res, 404, { ok: false, error: '没有这个皮肤' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        return res.end(png);
      }
      return this.json(res, 404, { ok: false });
    }
    // static SPA (built frontend). Login page is served when unauthenticated.
    return serveStatic(req, res, distDir, this.authorized(req), LOGIN_HTML);
  }

  private json(res: http.ServerResponse, code: number, v: unknown) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(v));
  }

  private beginResourceBatch(url: URL, res: http.ServerResponse) {
    const instanceId = url.searchParams.get('instanceId') || null;
    if (instanceId && !this.mgr.entries.has(instanceId)) return this.json(res, 404, { ok: false, error: '实例不存在' });
    if (this.resourceBatches.size >= 8) return this.json(res, 429, { ok: false, error: '同时最多进行 8 个资源导入批次' });
    const id = crypto.randomBytes(16).toString('hex');
    const label = `浏览器批量上传 (${id.slice(0, 8)})`;
    let releaseProfiles: () => void;
    try { releaseProfiles = this.library.beginProfileBatch(); }
    catch (e) { return this.json(res, 500, { ok: false, error: `准备资源快照失败：${(e as Error).message}` }); }
    const batch: ResourceBatch = { id, instanceId, label, releaseProfiles, busy: 0, timer: undefined as unknown as NodeJS.Timeout, closed: false, discarded: [] };
    this.resourceBatches.set(id, batch);
    this.resJob = { status: 'running', label, target: this.targetLabel(instanceId), message: null, errors: [], at: Date.now() };
    this.armBatchTimer(batch);
    this.pushResources();
    this.json(res, 200, { ok: true, batchId: id });
  }

  private armBatchTimer(batch: ResourceBatch) {
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      if (batch.busy > 0) return this.armBatchTimer(batch);
      try { this.closeResourceBatch(batch, '导入批次因空闲超时已结束'); }
      catch (e) {
        logger.error('resources', `自动应用导入批次失败 ${batch.id}: ${(e as Error).message}`);
        this.armBatchTimer(batch);
      }
    }, 120_000);
    batch.timer.unref();
  }

  private finishResourceBatch(id: string, res: http.ServerResponse) {
    const batch = this.resourceBatches.get(id);
    if (!batch) return this.json(res, this.finishedResourceBatches.has(id) ? 200 : 404, this.finishedResourceBatches.get(id) ?? { ok: false, error: '导入批次不存在或已结束' });
    if (batch.busy) return this.json(res, 409, { ok: false, error: '仍有上传正在处理' });
    try {
      const applied = this.closeResourceBatch(batch);
      this.json(res, applied ? 200 : 202, applied ? { ok: true } : { ok: true, pending: true });
    } catch (e) {
      logger.error('resources', `应用导入批次失败 ${id}: ${(e as Error).message}`);
      this.json(res, 500, { ok: false, error: '统一应用资源失败，可重试结束批次' });
    }
  }

  private closeResourceBatch(batch: ResourceBatch, message?: string): boolean {
    if (!batch.closed) batch.closed = true;
    clearTimeout(batch.timer);
    batch.releaseProfiles();
    const pending = [...this.resourceBatches.values()].filter((b) => !b.closed);
    if (pending.length > 0) return false;
    const previousJob = this.resJob;
    const discardedSummary = batch.discarded.length
      ? `（已自动丢弃 ${batch.discarded.length} 个无贴图/语言文件：${batch.discarded.slice(0, 5).join('、')}${batch.discarded.length > 5 ? ' 等' : ''}）`
      : '';
    if (message) this.resJob = { status: 'error', label: batch.label, target: this.targetLabel(batch.instanceId), message, errors: [], at: Date.now() };
    else if (this.resJob.label === batch.label) this.resJob = { status: 'done', label: batch.label, target: this.targetLabel(batch.instanceId), message: `批量导入已完成${discardedSummary}`, errors: this.resJob.errors, at: Date.now() };
    try { this.pushResources(); }
    catch (e) { this.resJob = previousJob; throw e; }
    for (const id of this.resourceBatches.keys()) {
      this.resourceBatches.delete(id);
      this.finishedResourceBatches.set(id, { ok: true });
    }
    while (this.finishedResourceBatches.size > 32) this.finishedResourceBatches.delete(this.finishedResourceBatches.keys().next().value!);
    return true;
  }

  private upload(req: http.IncomingMessage, res: http.ServerResponse) {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const waitForImport = q.get('wait') === '1';
    const instanceId = q.get('instanceId') || null;
    const batchId = q.get('batchId');
    const batch = batchId ? this.resourceBatches.get(batchId) : undefined;
    if (batchId && (!batch || batch.closed)) return this.json(res, 404, { ok: false, error: '导入批次不存在或已结束' });
    if (batchId && !waitForImport) return this.json(res, 400, { ok: false, error: '批量上传必须使用 wait=1' });
    if (instanceId && !this.mgr.entries.has(instanceId)) return this.json(res, 404, { ok: false, error: '实例不存在' });
    if (batch && batch.instanceId !== instanceId) return this.json(res, 409, { ok: false, error: '导入批次目标与上传目标不匹配' });
    let name = 'upload.zip';
    try { name = path.basename(decodeURIComponent(String(req.headers['x-file-name'] ?? 'upload.zip'))).replace(/[\x00-\x1f]/g, '').slice(0, 120) || name; } catch { /* keep default */ }
    const dir = path.join(this.cfg.dataDir, 'uploads');
    let file: string;
    let out: fs.WriteStream;
    try {
      fs.mkdirSync(dir, { recursive: true });
      file = path.join(dir, `upload-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.bin`);
      out = fs.createWriteStream(file);
    } catch (e) { return this.json(res, 500, { ok: false, error: `无法创建上传文件：${(e as Error).message}` }); }
    if (batch) { batch.busy++; this.armBatchTimer(batch); }
    let size = 0;
    let failed = false;
    let busyReleased = false;
    const releaseBusy = () => {
      if (!batch || busyReleased) return;
      busyReleased = true;
      batch.busy--;
      this.armBatchTimer(batch);
    };
    const MAX = 300 * 1024 * 1024;
    // every failure path: close the file, delete the partial upload, answer once (a stream 'error' without a
    // listener would crash the backend; an aborted request never ends the pipe)
    const fail = (status: number, error: string) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      fs.rm(file, { force: true }, () => undefined);
      releaseBusy();
      if (!res.headersSent) this.json(res, status, { ok: false, error });
      if (status === 413) req.resume(); // drain the rest so the client reads the answer
    };
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX) fail(413, '文件过大（最大 300MB）'); });
    req.on('aborted', () => fail(400, '上传中断'));
    req.on('error', (e) => fail(400, `上传失败：${e.message}`));
    out.on('error', (e) => fail(500, `保存上传文件失败：${e.message}`));
    req.pipe(out);
    out.on('finish', () => {
      if (failed) return;
      void (async () => {
        let status = 200;
        let reply: unknown = { ok: true };
        try {
          const fd = fs.openSync(file, 'r');
          const head = Buffer.alloc(4);
          try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
          const isZip = head.readUInt32LE(0) === 0x04034b50 || head.readUInt32LE(0) === 0x06054b50;
          const isLangFile = /\.lang$/i.test(name) || /^(zh_cn|en_us)\.json$/i.test(path.basename(name));
          if (!isZip && !isLangFile) {
            status = 400;
            reply = { ok: false, error: `${name} 不是 zip/jar 文件。如果它是语言文件，请改名为 zh_cn.lang / zh_cn.json（或 en_us.lang / en_us.json）再上传` };
          } else {
            if (!waitForImport) this.json(res, 200, { ok: true });
            try {
              const result = await this.runImport([{ file, name }], batch ? batch.label : `浏览器上传 ${name} (${(size / 1048576).toFixed(1)}MB)`, instanceId, batch ?? undefined);
              if (waitForImport) {
                status = result.ok ? 200 : 422;
                reply = result;
              }
            } catch (e) {
              logger.error('resources', `上传导入失败 ${name}: ${(e as Error).message}`);
              if (waitForImport) {
                status = 500;
                reply = { ok: false, message: '导入失败', errors: [(e as Error).message] };
              }
            }
          }
        } catch (e) {
          logger.error('resources', `读取上传文件失败 ${name}: ${(e as Error).message}`);
          if (waitForImport) {
            status = 500;
            reply = { ok: false, message: '读取上传文件失败', errors: [(e as Error).message] };
          } else if (!res.headersSent) {
            status = 500;
            reply = { ok: false, error: '读取上传文件失败' };
          }
        } finally {
          try { await fs.promises.rm(file, { force: true }); }
          catch (e) {
            logger.error('resources', `清理上传临时文件失败 ${name}: ${(e as Error).message}`);
            if (waitForImport) {
              status = 500;
              reply = { ok: false, message: '清理上传临时文件失败', errors: [(e as Error).message] };
            }
          }
          releaseBusy();
        }
        if (!res.headersSent) this.json(res, status, reply);
      })().catch((e) => {
        logger.error('resources', `上传请求失败 ${name}: ${(e as Error).message}`);
        if (!res.headersSent) this.json(res, 500, { ok: false, error: '上传请求失败' });
        void fs.promises.rm(file, { force: true }).catch(() => undefined);
      });
    });
  }

  /** list label for messages: which list an import/change goes to */
  private targetLabel(instanceId: string | null) {
    const key = this.library.keyFor(instanceId);
    if (key === 'shared') return '共享材质库';
    return `实例「${this.mgr.entries.get(instanceId!)?.inst.config.name ?? instanceId}」的独立材质`;
  }

  /** imports are serialised; every archive becomes one pack in the library (accumulates, persisted) */
  private runImport(
    files: { file: string; name: string; rootIndex?: number }[],
    label: string,
    instanceId: string | null,
    batch?: ResourceBatch,
  ): Promise<{ ok: boolean; message: string; errors: string[]; discarded?: boolean; discardedFiles?: { name: string; reason: string }[] }> {
    const batched = !!batch;
    const run = async (): Promise<{ ok: boolean; message: string; errors: string[]; discarded?: boolean; discardedFiles?: { name: string; reason: string }[] }> => {
      const key = this.library.keyFor(instanceId);
      const target = this.targetLabel(instanceId);
      if (!batched) {
        this.resJob = { status: 'running', label, target, message: null, errors: [], at: Date.now() };
        this.pushResources();
      }
      const done: string[] = [];
      const discarded: { name: string; reason: string }[] = [];
      const errors: string[] = [];
      const releaseLocalBatch = !batched && files.length > 1 ? this.library.beginProfileBatch() : null;
      try {
        for (const f of files.slice(0, 500)) {
          try {
            // Local imports can wait behind a previous batch. Recheck before passing the path to the library.
            const file = f.rootIndex === undefined ? f.file : this.checkedResourceFile(f.rootIndex, f.file);
            const r = await this.library.importFile(file, f.name, label, key);
            done.push(`${r.pack.name}${r.isNew ? '' : '（已在资源库，未重复保存）'}`);
            errors.push(...r.pack.errors.slice(0, 3).map((e) => `${r.pack.name}: ${e}`));
          } catch (e) {
            if (e instanceof EmptyResourcePackError) discarded.push({ name: f.name, reason: e.message });
            else errors.push(`${f.name}: ${(e as Error).message}`);
          }
        }
      } finally {
        releaseLocalBatch?.();
      }
      if (batch && discarded.length) {
        for (const d of discarded) if (!batch.discarded.includes(d.name)) batch.discarded.push(d.name);
      }
      const prof = batched ? null : this.library.profile(key);
      const discardedNames = discarded.slice(0, 5).map((d) => d.name).join('、') + (discarded.length > 5 ? ' 等' : '');
      const onlyDiscarded = done.length === 0 && discarded.length > 0 && errors.length === 0;
      const result: { ok: boolean; message: string; errors: string[]; discarded?: boolean; discardedFiles?: { name: string; reason: string }[] } = onlyDiscarded
        ? {
            ok: true,
            discarded: true,
            discardedFiles: discarded,
            message: discarded.length === 1
              ? `${discarded[0]!.name} 不含贴图和语言文件，已自动丢弃`
              : `已自动丢弃 ${discarded.length} 个不含贴图和语言文件的文件：${discardedNames}`,
            errors: [],
          }
        : {
            ok: done.length > 0,
            message: (done.length ? `已加入${target}：${done.join('、')}` : '没有导入任何资源包')
              + (discarded.length ? `；自动丢弃 ${discarded.length} 个无贴图/语言文件（${discardedNames}）` : ''),
            errors: errors.slice(0, 20),
            ...(discarded.length ? { discardedFiles: discarded } : {}),
          };
      if (discarded.length) {
        logger.info('resources', `导入 ${label}: 自动丢弃 ${discarded.length} 个无贴图/语言文件（${discardedNames}）`);
      }
      if (!batched) {
        this.resJob = { status: result.ok ? 'done' : 'error', label, target, errors: result.errors, at: Date.now(), message: result.message };
        logger.info('resources', `导入 ${label} -> ${target}: ${done.length}/${files.length} 个包；列表合计 ${prof!.stats.textures} 材质, ${prof!.stats.textured} 个方块使用真实分面材质（${prof!.stats.stateMapped} 个有已核对的状态映射）, 图集 ${prof!.appearance?.tiles ?? 0} 格${discarded.length ? `；自动丢弃 ${discarded.length} 个空包` : ''}${errors.length ? `；问题：${errors.slice(0, 3).join('；')}` : ''}`);
        this.pushResources();
      } else if (this.resJob.label === label) {
        this.resJob = { ...this.resJob, errors: [...this.resJob.errors, ...result.errors].slice(0, 20), at: Date.now() };
      }
      return result;
    };
    const p = this.resQueue.then(run, run);
    this.resQueue = p.then(() => undefined, () => undefined);
    return p;
  }

  private resourcesView(instanceId: string | null): ResourcesView {
    const lib = this.library;
    const prof = lib.profileFor(instanceId);
    const usedBy = (id: string) => (lib.listIds('shared').includes(id) ? 1 : 0) + [...this.mgr.entries.keys()].filter((i) => lib.keyFor(i) !== 'shared' && lib.listIds(`inst:${i}`).includes(id)).length;
    const packs = [...prof.packIds].reverse().map((id) => {
      const m = lib.meta(id)!;
      return {
        id, name: m.name, bytes: m.bytes, storedBytes: m.storedBytes, importedAt: m.importedAt, source: m.source,
        textures: m.textures, blocks: m.blocks, langEntries: m.langEntries, errors: m.errors, usedBy: usedBy(id),
        ...(m.langOnly ? { langOnly: true } : {}),
        ...(m.i18nManaged ? { i18nManaged: m.i18nManaged } : {}),
      };
    });
    const a = prof.appearance;
    const i18nCfg = lib.i18nConfig();
    const i18nCache = this.i18nSync.cacheInfo();
    return {
      instanceId, mode: lib.mode(instanceId), packs, sharedCount: lib.listIds('shared').length, stats: prof.stats,
      atlas: a ? { version: prof.version, tiles: a.tiles, limit: MAX_TILES, cols: a.cols, rows: a.rows, url: `api/resources/atlas.png?p=${encodeURIComponent(prof.key)}&v=${prof.version}&h=${prof.atlasHash}` } : undefined,
      gui: { base: `api/resources/gui.png?p=${encodeURIComponent(prof.key)}&v=${prof.version}`, textures: [...prof.gui.keys()].slice(0, 400), oldFormatPacks: prof.oldFormat },
      ...(prof.gui.has(SKIN_KEY) ? { skin: `api/resources/gui.png?p=${encodeURIComponent(prof.key)}&v=${prof.version}&t=${encodeURIComponent(SKIN_KEY)}` } : {}),
      icons: { base: `api/resources/icon.png?p=${encodeURIComponent(prof.key)}&v=${prof.version}` }, builtin: prof.builtin,
      job: this.resJob, errors: [...lib.errors, ...prof.errors],
      i18n: { ...i18nCfg, cacheFiles: i18nCache.files, cacheBytes: i18nCache.totalBytes, cachedVersions: i18nCache.versions },
    };
  }

  /** resources changed (import/mode/order...): every page gets its view; pages whose look changed get block info again */
  private pushResources() {
    for (const id of this.mgr.entries.keys()) this.syncNames(id);
    for (const c of this.clients) {
      if (c.ws.readyState !== WebSocket.OPEN || !c.clientId) continue;
      const sub = c.sub && this.mgr.entries.has(c.sub) ? c.sub : null;
      this.send(c, { type: 'resources', view: this.resourcesView(sub) });
      const prof = this.library.profileFor(sub);
      if (sub && c.worldView && prof.version !== c.resVersion) {
        const e = this.mgr.entries.get(sub)!;
        const prev = [...c.sentStates];
        c.sentStates.clear();
        this.sendStates(c, e.inst, prev);
      }
    }
  }

  // ---------------------------------------------------------------- connections
  private onConnection(ws: WebSocket) {
    const c: Client = {
      ws, connId: crypto.randomUUID(), clientId: '', binaryChunks: false, sub: null,
      sentChunks: new Set(), dirtyChunks: new Set(), sentStates: new Set(), viewDistance: 6,
      worldView: false, pendingPlayer: false, lastPlayerAt: 0, lastPhysTick: -1, resVersion: 0,
    };
    const budget = new SocketRequestBudget();
    this.clients.add(c);
    ws.on('message', async (raw) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!budget.takeToken()) {
        ws.close(1008, '请求过于频繁');
        return;
      }
      let rid: string | undefined;
      try {
        const payload = JSON.parse(String(raw));
        if (typeof payload?.rid === 'string' && payload.rid.length <= 40) rid = payload.rid;
        const env = clientEnvelope.safeParse(payload);
        if (!env.success) {
          const issue = env.error.issues[0];
          throw new Error(`消息校验失败：${issue?.path.join('.')} ${issue?.message}（协议版本 ${PROTOCOL_VERSION}）`);
        }
        if (!c.clientId && env.data.msg.type !== 'hello') throw new Error('需要先发送 hello');
        if (!budget.begin()) throw new Error('同时处理的请求过多，请稍后重试');
        try {
          const data = await this.handle(c, env.data.msg);
          if (rid) this.send(c, { type: 'ack', rid, ok: true, data });
        } finally { budget.end(); }
      } catch (e) {
        if (rid) this.send(c, { type: 'ack', rid, ok: false, error: (e as Error).message });
      }
    });
    ws.on('close', () => {
      this.clients.delete(c);
      // closing the page releases manual control but does NOT disconnect or stop tasks
      for (const { inst } of this.mgr.entries.values()) this.releaseOwnedControl(c, inst);
    });
  }

  private accountsMsg(): ServerMessage {
    return { type: 'accounts', list: this.mgr.accounts.list(), jobs: this.mgr.accounts.jobList() };
  }

  private send(c: Client, m: ServerMessage) {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(m));
  }
  broadcast(m: ServerMessage) {
    const s = JSON.stringify(m);
    for (const c of this.clients) if (c.ws.readyState === WebSocket.OPEN && c.clientId) c.ws.send(s);
  }
  private toSubscribers(id: string, m: ServerMessage) {
    let s: string | null = null;
    for (const c of this.clients) if (c.sub === id && c.ws.readyState === WebSocket.OPEN) c.ws.send((s ??= JSON.stringify(m)));
  }

  private requireOwner(c: Client, inst: Instance): AbortSignal {
    const signal = inst.controlSignal(c.connId);
    if (!signal) throw new Error('需要先获取手动控制权（点击“接管”）');
    return signal;
  }

  private manualDispatchCheck(c: Client, inst: Instance): () => string | null {
    const signal = this.requireOwner(c, inst);
    return () => signal.aborted ? '手动控制已释放' : null;
  }

  private checkedResourceFile(rootIndex: number, candidate: string): string {
    try {
      const file = safeResolve(this.cfg.resourceRoots, rootIndex, candidate);
      if (!fs.statSync(file).isFile()) throw new Error('只能导入普通文件');
      return file;
    } catch (e) {
      throw new Error(`${path.basename(candidate)}: ${(e as Error).message}`);
    }
  }

  private releaseOwnedControl(c: Client, inst: Instance): boolean {
    if (!inst.controlSignal(c.connId)) return false;
    this.abortManualDig(inst.config.id);
    inst.releaseControl(c.connId);
    this.mgr.mcp.onHumanRelease(inst.config.id);
    return true;
  }

  private async handle(c: Client, m: ClientMessage): Promise<unknown> {
    const mgr = this.mgr;
    switch (m.type) {
      case 'hello': {
        if (c.clientId) throw new Error('该连接已经发送过 hello');
        c.clientId = m.clientId;
        c.binaryChunks = Boolean(m.caps?.binaryChunks);
        this.send(c, {
          type: 'hello.ok',
          protocol: PROTOCOL_VERSION,
          serverVersion: SERVER_VERSION,
          mode: this.cfg.mode,
          clientId: c.clientId,
          timezone: this.cfg.timezone,
          resourceRoots: this.cfg.resourceRoots.map((r) => path.basename(r)),
          mcp: {
            requiresToken: !!this.cfg.token,
            endpointPath: '/api/mcp',
            stdioScript: path.join(this.cfg.root, 'scripts', 'mcp-stdio.mjs'),
            logDir: this.cfg.logDir,
            activeSessions: this.mcpHttp.sessionCount(),
          },
        });
        this.send(c, { type: 'instances', list: mgr.summaries() });
        this.send(c, { type: 'tasks', list: mgr.tasks });
        for (const id of mgr.entries.keys()) {
          this.send(c, { type: 'task.runtime', rt: mgr.runtimeView(id) });
          this.send(c, { type: 'targets', instanceId: id, list: mgr.targets.filter((t) => t.instanceId === id) });
          this.send(c, { type: 'mcp.state', state: mgr.mcp.stateView(id) });
        }
        this.send(c, { type: 'log', entries: recentLogs(200) });
        this.send(c, { type: 'resources', view: this.resourcesView(null) });
        this.send(c, this.accountsMsg());
        return null;
      }
      case 'subscribe': {
        if (c.sub && c.sub !== m.instanceId) {
          // switching view releases manual keys/temporary actions of the old instance (task keeps running)
          const old = mgr.entries.get(c.sub);
          if (old) this.releaseOwnedControl(c, old.inst);
        }
        c.sub = m.instanceId;
        c.sentChunks.clear();
        c.dirtyChunks.clear();
        c.sentStates.clear();
        c.lastPhysTick = -1;
        c.pendingPlayer = false;
        if (m.instanceId) {
          const { inst } = mgr.get(m.instanceId);
          this.syncNames(inst.config.id);
          this.send(c, { type: 'world.reset', instanceId: inst.config.id, dimension: inst.world.dimension, reason: '切换实例', minY: inst.world.minY, worldHeight: inst.world.worldHeight, isFlattened: versionSpecOf(inst.mcVersion).isFlattened });
          this.send(c, { type: 'mcp.state', state: mgr.mcp.stateView(inst.config.id) });
          this.send(c, { type: 'inventory', instanceId: inst.config.id, inv: inst.inv.view() });
          if (c.worldView) this.send(c, { type: 'entities', instanceId: inst.config.id, upsert: [...inst.entities.values()], remove: [] });
          if (inst.spawned) {
            c.lastPhysTick = inst.physTick;
            c.lastPlayerAt = Date.now();
            this.send(c, { type: 'player', instanceId: inst.config.id, p: inst.playerView() });
          }
          this.send(c, { type: 'chat', instanceId: inst.config.id, lines: inst.chatLog.slice(-100), reset: true });
          this.send(c, { type: 'resources', view: this.resourcesView(inst.config.id) });
          this.reconcileClient(c);
        }
        return null;
      }
      case 'settings.set': {
        c.viewDistance = m.viewDistance;
        if (m.worldView !== undefined && m.worldView !== c.worldView) {
          c.worldView = m.worldView;
          c.sentChunks.clear();
          c.dirtyChunks.clear();
          c.sentStates.clear();
          c.lastPhysTick = -1;
          c.pendingPlayer = false;
          const inst = c.sub ? mgr.entries.get(c.sub)?.inst : undefined;
          if (c.worldView && inst) {
            const instanceId = inst.config.id;
            this.send(c, { type: 'world.reset', instanceId, dimension: inst.world.dimension, reason: '打开 3D', minY: inst.world.minY, worldHeight: inst.world.worldHeight, isFlattened: versionSpecOf(inst.mcVersion).isFlattened });
            if (inst.spawned) {
              c.lastPhysTick = inst.physTick;
              c.lastPlayerAt = Date.now();
              this.send(c, { type: 'player', instanceId, p: inst.playerView() });
            }
            this.send(c, { type: 'entities', instanceId, upsert: [...inst.entities.values()], remove: [] });
          }
        }
        this.reconcileClient(c);
        return null;
      }
      // ---- login accounts (tokens never leave the backend; the password only goes to the skin site once)
      case 'account.msa.start': return { jobId: mgr.accounts.startMicrosoft() };
      case 'account.job.cancel': mgr.accounts.cancelJob(m.jobId); return null;
      case 'account.site.resolve': { const s = await mgr.accounts.resolveSite(m.url); return { root: s.root, name: s.name }; }
      case 'account.site.login': return mgr.accounts.siteLogin(m.root, m.login, m.password);
      case 'account.site.select': return mgr.accounts.selectProfile(m.jobId, m.profileId);
      case 'account.remove': {
        const users = [...mgr.entries.values()].filter((e) => e.inst.config.accountId === m.accountId && e.inst.client);
        if (users.length) throw new Error(`账号正在被实例「${users[0]!.inst.config.name}」使用，请先断开`);
        await mgr.accounts.remove(m.accountId);
        return null;
      }
      case 'instance.create': return mgr.create(m.config);
      case 'instance.update': mgr.update(m.instanceId, m.config); this.summaryDirty.add(m.instanceId); return null;
      case 'blocks.collision': {
        mgr.setCollision(m.instanceId, m.reg, m.mode);
        this.summaryDirty.add(m.instanceId);
        this.resendStates(m.instanceId);
        return null;
      }
      case 'instance.delete': {
        const invTimer = this.invFlushTimers.get(m.instanceId);
        if (invTimer) { clearTimeout(invTimer); this.invFlushTimers.delete(m.instanceId); }
        this.invDirty.delete(m.instanceId);
        this.lastInvAt.delete(m.instanceId);
        this.lastInvOpenKey.delete(m.instanceId);
        this.entityBuf.delete(m.instanceId);
        mgr.remove(m.instanceId);
        this.library.forgetInstance(m.instanceId);
        this.broadcast({ type: 'instances', list: mgr.summaries() });
        this.pushResources();
        return null;
      }
      case 'chat.send': case 'chat.complete': {
        // typing as the player: allowed when nobody controls the instance or this page does (a running task is
        // not paused: chat does not move the player or touch items). The Minecraft server decides what a
        // command may do (its own permissions); this program adds no command execution of its own.
        const { inst } = mgr.get(m.instanceId);
        if (inst.controlOwner && !inst.controlSignal(c.connId)) throw new Error('另一个浏览器会话正在控制该实例，不能以它的身份发言');
        return m.type === 'chat.send' ? inst.sendChat(m.text) : { matches: await inst.tabComplete(m.text) };
      }
      // 连接要先扫描客户端 Mods 目录（349 个 JAR 约 40 秒），不能阻塞这条请求：
      // 立刻回 ack，进度通过实例状态推送；否则网页端 20 秒请求超时会先报错。
      case 'instance.connect': {
        void mgr.get(m.instanceId).inst.connect().catch(() => { /* 失败由实例 setConn('error') 推送 */ });
        return null;
      }
      case 'instance.disconnect': this.abortManualDig(m.instanceId); mgr.get(m.instanceId).inst.disconnect(true); return null;
      case 'control.claim': {
        const e = mgr.get(m.instanceId);
        const r = e.inst.claimControl(c.connId, c.clientId);
        if (!r.ok) throw new Error(r.reason);
        mgr.mcp.onHumanClaim(m.instanceId);
        if (e.runner.isBusy()) e.runner.requestPause('paused', '手动接管：用户获取了控制权');
        this.pushSummaryNow(m.instanceId);
        return null;
      }
      case 'control.release':
        if (!this.releaseOwnedControl(c, mgr.get(m.instanceId).inst)) throw new Error('该连接没有手动控制权');
        this.pushSummaryNow(m.instanceId);
        return null;
      case 'input.state': {
        const { inst } = mgr.get(m.instanceId);
        this.requireOwner(c, inst);
        const s = m.state;
        inst.manualInput = { forward: s.forward, back: s.back, left: s.left, right: s.right, jump: s.jump, sneak: s.sneak, sprint: s.sprint };
        if (m.lookSeq === undefined || m.lookSeq >= inst.lookSeq) inst.setLook(s.yaw, s.pitch); // stale look (before a server teleport): ignored
        return null;
      }
      case 'input.look': {
        const { inst } = mgr.get(m.instanceId);
        this.requireOwner(c, inst);
        if (m.lookSeq === undefined || m.lookSeq >= inst.lookSeq) inst.setLook(m.yaw, m.pitch);
        return null;
      }
      case 'input.action': return this.manualAction(c, m);
      case 'inv.click': {
        const { inst } = mgr.get(m.instanceId);
        const check = this.manualDispatchCheck(c, inst);
        const r = await inst.inv.click({ windowId: m.windowId, gen: m.gen, slot: m.slot, button: m.button as 0 | 1, mode: m.mode ?? 0, source: 'manual' }, check);
        this.flushInventoryNow(m.instanceId);
        return r;
      }
      case 'inv.meClick': {
        const { inst } = mgr.get(m.instanceId);
        const signal = this.requireOwner(c, inst);
        const r = await inst.ae2GridClick(m.windowId, m.gen, m.key, m.action, undefined, signal);
        this.flushInventoryNow(m.instanceId);
        return r;
      }
      case 'inv.button': {
        const { inst } = mgr.get(m.instanceId);
        const check = this.manualDispatchCheck(c, inst);
        const r = await inst.buttonClick({ windowId: m.windowId, gen: m.gen, button: m.button, source: 'manual' }, check);
        this.flushInventoryNow(m.instanceId);
        return r;
      }
      case 'inv.rename': {
        const { inst } = mgr.get(m.instanceId);
        this.requireOwner(c, inst);
        const r = inst.inv.renameItem({ windowId: m.windowId, gen: m.gen, name: m.name });
        this.flushInventoryNow(m.instanceId);
        return r;
      }
      case 'inv.close': { const { inst } = mgr.get(m.instanceId); this.requireOwner(c, inst); inst.inv.closeWindow(); this.flushInventoryNow(m.instanceId); return null; }
      case 'inv.creative': {
        const { inst } = mgr.get(m.instanceId);
        const check = this.manualDispatchCheck(c, inst);
        const r = await inst.creativeSet(m.slot, m.item, 'manual', check);
        this.flushInventoryNow(m.instanceId);
        return r;
      }
      case 'inv.closeBackpack': { const { inst } = mgr.get(m.instanceId); this.requireOwner(c, inst); const r = inst.inv.closeBackpack(); this.flushInventoryNow(m.instanceId); return r; }
      case 'inv.open': {
        const { inst } = mgr.get(m.instanceId);
        await inst.openContainer(m.block, this.requireOwner(c, inst));
        this.flushInventoryNow(m.instanceId);
        return null;
      }
      case 'inv.resync': { const { inst } = mgr.get(m.instanceId); const r = await inst.inv.requestResync(); this.flushInventoryNow(m.instanceId); return r; }
      case 'target.upsert': return mgr.upsertTarget(m.instanceId, m.target);
      case 'target.delete': mgr.deleteTarget(m.instanceId, m.targetId); return null;
      case 'task.save': return mgr.saveTask(m.task);
      case 'task.delete': mgr.deleteTask(m.taskId); return null;
      case 'task.copy': return mgr.copyTask(m.taskId, m.toInstance, m.mapping);
      case 'task.start': {
        const t = mgr.tasks.find((x) => x.id === m.taskId);
        if (!t) throw new Error('任务不存在');
        const e = mgr.get(t.instanceId);
        if (e.inst.controlOwner) throw new Error('请先释放手动控制权');
        const r = e.runner.start(m.taskId);
        if (!r.ok) throw new Error(r.error);
        return null;
      }
      case 'task.pause': mgr.get(m.instanceId).runner.pause(); return null;
      case 'task.resume': { const r = await mgr.get(m.instanceId).runner.resume(m.ack); if (!r.ok) throw new Error(r.error); return null; }
      case 'task.step': { const r = await mgr.get(m.instanceId).runner.step(); if (!r.ok) throw new Error(r.error); return null; }
      case 'task.cancel': mgr.get(m.instanceId).runner.cancel(); return null;
      case 'task.breakpoints': mgr.get(m.instanceId).runner.setBreakpoints(m.stepIds); return null;
      case 'estop':
        mgr.estopAll();
        for (const { inst } of mgr.entries.values()) {
          this.abortManualDig(inst.config.id);
          inst.forceReleaseControl();
        }
        logger.warn('task', '紧急停止（全部实例）');
        return null;
      case 'queue.set': mgr.get(m.instanceId).runner.setQueue(m.taskIds); return null;
      case 'queue.start': { const r = mgr.get(m.instanceId).runner.startQueue(); if (!r.ok) throw new Error(r.error); return null; }
      case 'schedule.upsert': mgr.upsertSchedule(m.instanceId, m.schedule); return null;
      case 'schedule.delete': mgr.scheduler.remove(m.scheduleId); return null;
      case 'items.search': return this.searchItems(m.instanceId, m.query);
      case 'items.creative': {
        const e = this.mgr.entries.get(m.instanceId);
        if (!e) throw new Error('实例不存在');
        this.syncNames(m.instanceId);
        return creativeTabs(e.inst.items);
      }
      case 'resources.import': {
        if (m.instanceId) mgr.get(m.instanceId);
        const p = safeResolve(this.cfg.resourceRoots, m.rootIndex, m.relPath);
        const isDirectory = fs.statSync(p).isDirectory();
        const names = isDirectory ? fs.readdirSync(p).filter((f) => /\.(jar|zip)$/i.test(f)).sort() : [path.basename(p)];
        const files = names.map((name) => ({
          file: this.checkedResourceFile(m.rootIndex, isDirectory ? path.join(p, name) : p),
          name, rootIndex: m.rootIndex,
        }));
        if (!files.length) throw new Error('该目录里没有 .jar / .zip 文件');
        void this.runImport(files, `后端目录 ${path.basename(p)}（${files.length} 个文件）`, m.instanceId);
        return null;
      }
      case 'resources.mode': mgr.get(m.instanceId); this.library.setMode(m.instanceId, m.mode); this.pushResources(); return null;
      case 'resources.reset': mgr.get(m.instanceId); this.library.reset(m.instanceId, m.from); this.pushResources(); return null;
      case 'resources.remove': if (m.instanceId) mgr.get(m.instanceId); this.library.remove(this.library.keyFor(m.instanceId), m.packId); this.pushResources(); return null;
      case 'resources.move': if (m.instanceId) mgr.get(m.instanceId); this.library.move(this.library.keyFor(m.instanceId), m.packId, m.dir); this.pushResources(); return null;
      case 'resources.looks': {
        if (m.instanceId) mgr.get(m.instanceId);
        const prof = this.library.profileFor(m.instanceId);
        const groups = textureGroups(prof.textures.keys());
        const manual = this.library.manualLooks();
        // small PNG data URLs (16x16) of the suggested textures and of the assigned ones
        const previews: Record<string, string> = {};
        const add = (k: string | undefined) => {
          const t = k ? prof.textures.get(k) : undefined;
          if (k && t && !previews[k] && Object.keys(previews).length < 3000) previews[k] = `data:image/png;base64,${tilePng(t).toString('base64')}`;
        };
        for (const l of manual) for (const k of Object.values(l.faces)) add(k);
        // automatic matches of the mod block states the page has seen, without a manual look (switched-off ones too:
        // the page lists them so they can be switched on again)
        const matches: AutoLookMatch[] = [];
        for (const [block, meta] of m.blocks ?? []) {
          if (manual.some((l) => l.block === block && (l.meta === meta || l.meta === null))) continue;
          const a = prof.matcher.match(block, meta, 'block', true);
          if (!a || (!a.faces && !a.name)) continue;
          for (const k of Object.values(a.faces ?? {})) add(k);
          matches.push({ block, meta, name: a.name, key: a.key, faces: a.faces ?? {}, how: a.how, off: prof.matcher.isOff(block, meta) });
        }
        for (const g of groups) for (const k of Object.values(g.faces)) add(k);
        const textures = [...prof.textures.keys()].filter((k) => k.includes(':')).sort().slice(0, 5000);
        const st = this.library.autoState();
        return { groups, previews, textures, manual, auto: { enabled: st.enabled, off: st.off, matches } };
      }
      case 'resources.looks.set': this.library.setManualLook({ block: m.block, meta: m.meta, faces: m.faces }); this.pushResources(); return null;
      case 'resources.looks.delete': this.library.deleteManualLook(m.block, m.meta); this.pushResources(); return null;
      case 'resources.auto.enabled': this.library.setAutoEnabled(m.enabled); this.pushResources(); return null;
      case 'resources.itemLooks': {
        if (m.instanceId) mgr.get(m.instanceId);
        const prof = this.library.profileFor(m.instanceId);
        const manual = this.library.manualItems();
        const all = [...prof.textures.keys()].filter((k) => k.includes(':')).sort();
        const isItem = (k: string) => /(^|:)items?\//.test(k);
        const items = all.filter(isItem);
        const previews: Record<string, string> = {};
        const add = (k: string | undefined) => {
          const t = k ? prof.textures.get(k) : undefined;
          if (k && t && !previews[k] && Object.keys(previews).length < 400) previews[k] = `data:image/png;base64,${tilePng(t).toString('base64')}`;
        };
        for (const l of manual) add(l.tex);
        for (const k of m.preview ?? []) add(k);
        const suggestions = m.item ? rankTextures(m.item.reg, m.item.name, items).slice(0, 8) : [];
        for (const k of suggestions) add(k);
        return { manual, previews, suggestions, textures: [...items, ...all.filter((k) => !isItem(k))].slice(0, 6000) };
      }
      case 'resources.itemLooks.set': this.library.setManualItem({ item: m.item, meta: m.meta, tex: m.tex }); this.pushResources(); return null;
      case 'resources.itemLooks.delete': this.library.deleteManualItem(m.item, m.meta); this.pushResources(); return null;
      case 'resources.auto.off': this.library.setAutoOff(m.block, m.meta, m.off); this.pushResources(); return null;
      case 'resources.i18n.config': {
        this.library.setI18nConfig({
          ...(m.excludeMods !== undefined ? { excludeMods: m.excludeMods } : {}),
          ...(m.customMirror !== undefined ? { customMirror: m.customMirror } : {}),
        });
        this.pushResources();
        return this.library.i18nConfig();
      }
      case 'resources.i18n.clearCache': {
        const res = this.i18nSync.clearCache();
        this.pushResources();
        return res;
      }
      case 'resources.i18n.sync': {
        const entry = m.instanceId ? mgr.get(m.instanceId) : null;
        if (this.resJob.status === 'running') throw new Error('正在处理资源，请等待完成后再同步汉化');
        const key = this.library.keyFor(m.instanceId);
        const target = this.targetLabel(m.instanceId);
        const mcVer = m.version === 'auto' ? (entry?.inst.config.mcVersion ?? DEFAULT_MC_VERSION) : m.version;
        const doms = new Set<string>(this.library.profileModDomains(key));
        if (entry) {
          for (const mod of entry.inst.fmlMods()) if (mod.modid && mod.modid !== 'minecraft') doms.add(mod.modid.toLowerCase());
        }
        const cfg = this.library.i18nConfig();
        const label = `CFPA 社区汉化 (${mcVer})`;
        this.resJob = { status: 'running', label, target, message: null, errors: [], at: Date.now() };
        this.pushResources();
        try {
          const synced = await this.i18nSync.sync({
            mcVersion: mcVer,
            targetDomains: doms,
            excludeMods: cfg.excludeMods,
            customMirror: cfg.customMirror,
            forceRefresh: m.forceRefresh,
          });
          if (!synced.entries.size) {
            throw new Error(doms.size === 0 ? '当前尚未导入任何模组，且同步结果中没有可用语言文件，请先导入模组 JAR' : 'CFPA 汉化包中未匹配到当前已装模组的语言文件');
          }
          const packName = `CFPA 社区汉化 (${synced.targetVersion} / ${synced.matchedModDomains.length} 模组)`;
          const pack = this.library.importManagedI18nPack(
            synced.entries,
            packName,
            synced.fromCache ? `CFPA 缓存 (${synced.targetVersion})` : `CFPA 在线 (${synced.mirror})`,
            key,
            { targetVersion: synced.targetVersion, ...(synced.md5 ? { md5: synced.md5 } : {}), domains: synced.matchedModDomains.length },
            synced.rawZipBytes,
          );
          const msg = `已更新「${pack.name}」，覆盖 ${synced.matchedModDomains.length} 个模组共 ${pack.langEntries} 条中文（${synced.fromCache ? '使用本地缓存' : '已从镜像拉取'}${synced.excludedCount ? `，已排除 ${synced.excludedCount} 个模组` : ''}）`;
          this.resJob = { status: 'done', label, target, message: msg, errors: synced.warning ? [synced.warning] : [], at: Date.now() };
          logger.info('resources', msg);
          this.pushResources();
          return {
            ok: true,
            packId: pack.id,
            targetVersion: synced.targetVersion,
            matchedDomains: synced.matchedModDomains.length,
            langEntries: pack.langEntries,
            fromCache: synced.fromCache,
            ...(synced.warning ? { warning: synced.warning } : {}),
          };
        } catch (e) {
          const errMsg = (e as Error).message;
          this.resJob = { status: 'error', label, target, message: errMsg, errors: [errMsg], at: Date.now() };
          this.pushResources();
          throw e;
        }
      }
      case 'mcp.unlock': mgr.mcp.unlock(m.instanceId); return null;
      case 'mcp.lock': mgr.mcp.manualLock(m.instanceId, m.detail); return null;
      case 'mcp.activity.clear': mgr.mcp.clearActivity(m.instanceId); return null;
      case 'mcp.sessions.close': await this.mcpHttp.closeSessions(); return null;
      case 'mcp.resync.set':
        mgr.setAllowResyncClick(m.instanceId, m.allowResyncClick);
        this.broadcast({ type: 'instance', summary: mgr.summary(m.instanceId) });
        return null;
      case 'mcp.help.respond': mgr.mcp.respondHelp(m.instanceId, m.helpId, m.decision, m.note); return null;
      case 'mcp.knowledge.set': {
        const { inst } = mgr.get(m.instanceId);
        const roles: Record<number, string> = {};
        if (m.slotRoles) for (const [k, v] of Object.entries(m.slotRoles)) roles[Number(k)] = v;
        return mgr.knowledge.setUserEntry({
          key: m.key,
          kind: 'block_machine',
          reg: m.reg,
          meta: m.meta ?? null,
          modListHash: computeModListHash(inst.fmlMods()),
          note: m.note,
          noDig: m.noDig,
          wrenchOnly: m.wrenchOnly,
          slotRoles: Object.keys(roles).length ? roles : undefined,
        });
      }
    }
  }

  private abortManualDig(instanceId: string) {
    const ac = this.manualDigs.get(instanceId);
    if (ac) {
      this.manualDigs.delete(instanceId);
      ac.abort(new ActionError('挖掘已取消', 'abort'));
    }
  }

  private async manualAction(c: Client, m: Extract<ClientMessage, { type: 'input.action' }>) {
    const e = this.mgr.get(m.instanceId);
    const inst = e.inst;
    const signal = this.requireOwner(c, inst);
    inst.requireReady();
    switch (m.action) {
      case 'hotbar': inst.holdHotbar(m.slot ?? 0); return null;
      case 'swing': inst.send('arm_animation', { hand: 0 }); return null;
      case 'use_item': inst.send('use_item', { hand: 0 }); return null;
      case 'attack': if (m.entityId === undefined) throw new Error('缺少目标'); inst.attack(m.entityId); return null;
      case 'use_entity': if (m.entityId === undefined) throw new Error('缺少目标'); inst.useEntity(m.entityId); return null;
      case 'tap_block': {
        if (!m.block) throw new Error('缺少方块');
        if (inst.distTo(m.block) > REACH) throw new Error(`超出交互距离 ${REACH}（手动操作不会自动走过去）`);
        await inst.tapBlock(m.block, m.face ?? 1, signal, { cursor: m.cursor });
        return { status: 'tapped' };
      }
      case 'dig_start': {
        if (!m.block) throw new Error('缺少方块');
        if (inst.distTo(m.block) > REACH) throw new Error(`超出交互距离 ${REACH}（手动操作不会自动走过去）`);
        this.abortManualDig(m.instanceId);
        const ac = new AbortController();
        this.manualDigs.set(m.instanceId, ac);
        try {
          await inst.dig(m.block, AbortSignal.any([signal, ac.signal]), { allowTileEntity: true, face: m.face, cursor: m.cursor });
          return { status: 'dug' };
        } catch (err) {
          if (err instanceof ActionError && err.code === 'abort') return { status: 'aborted' };
          throw err;
        } finally {
          if (this.manualDigs.get(m.instanceId) === ac) this.manualDigs.delete(m.instanceId);
        }
      }
      case 'dig_stop': {
        this.abortManualDig(m.instanceId);
        return { status: 'stopped' };
      }
      case 'use_block': {
        // vanilla right-click on a block: the server decides (open its GUI, or place the held item against the face)
        if (!m.block || m.face === undefined) throw new Error('缺少方块或面');
        if (inst.distTo(m.block) > REACH) throw new Error(`超出交互距离 ${REACH}（手动操作不会自动走过去）`);
        inst.useBlock(m.block, m.face, m.cursor);
        return { status: 'sent' };
      }
      case 'place': {
        if (!m.block) throw new Error('缺少位置');
        if (inst.distTo(m.block) > REACH) throw new Error(`超出交互距离 ${REACH}`);
        await inst.place(m.block, signal);
        return null;
      }
      case 'toggle_flight': {
        return { allowFlying: inst.allowFlying, flying: inst.setFlying(!inst.phys.flying) };
      }
    }
  }

  private searchItems(instanceId: string | null, q: string): ItemSearchResult[] {
    if (instanceId && this.mgr.entries.has(instanceId)) {
      this.syncNames(instanceId);
    } else {
      const firstId = this.mgr.entries.keys().next().value;
      if (firstId) this.syncNames(firstId);
    }
    const inst = instanceId ? this.mgr.entries.get(instanceId)?.inst : undefined;
    const reg = inst?.items;
    const ql = q.trim().toLowerCase();
    const out: ItemSearchResult[] = [];
    const seen = inst?.seenItems ?? new Map<string, { id: number; damage: number }>();
    const seenAnyId = new Set<number>();
    for (const s of seen.values()) seenAnyId.add(s.id);
    const all = (reg ?? this.mgr.entries.values().next().value?.inst.items)?.all() ?? [];
    for (const it of all) {
      if (ql && !it.name.toLowerCase().includes(ql) && !it.displayName.toLowerCase().includes(ql) && String(it.id) !== ql) continue;
      const known = it.damage === null ? seenAnyId.has(it.id) : seen.has(`${it.id}:${it.damage}`);
      const icon = reg?.icon(it.id, it.damage ?? 0);
      out.push({ id: it.id, damage: it.damage, name: it.displayName, registry: it.name, source: it.source, availability: known || it.source === 'forge-registry' ? 'known-on-server' : 'unknown', ...(icon ? { icon } : {}) });
      if (out.length >= 60) break;
    }
    // server-seen items not in vanilla/forge lists (unknown mod ids without registry)
    for (const s of seen.values()) {
      if (out.length >= 80) break;
      const info = inst!.items.info(s.id, s.damage);
      if (info.known) continue;
      if (ql && !info.displayName.toLowerCase().includes(ql) && String(s.id) !== ql) continue;
      out.push({ id: s.id, damage: s.damage, name: info.displayName, registry: info.name, source: 'server-seen', availability: 'known-on-server' });
    }
    if (ql) for (const [k, v] of this.library.profileFor(instanceId && this.mgr.entries.has(instanceId) ? instanceId : null).lang) {
      if (out.length >= 100) break;
      if (v.toLowerCase().includes(ql)) out.push({ id: -1, damage: null, name: v, registry: k, source: 'resource', availability: 'unknown' });
    }
    return out;
  }

  private hasSubscriber(id: string, requireWorldView = false): boolean {
    for (const c of this.clients) {
      if (c.sub === id && c.ws.readyState === WebSocket.OPEN && (!requireWorldView || c.worldView)) return true;
    }
    return false;
  }

  private flushInventoryNow(id: string) {
    const pending = this.invFlushTimers.get(id);
    if (pending) {
      clearTimeout(pending);
      this.invFlushTimers.delete(id);
    }
    if (!this.invDirty.delete(id)) return;
    const e = this.mgr.entries.get(id);
    if (!e || !this.hasSubscriber(id)) return;
    const inst = e.inst;
    const openKey = inst.inv.open ? `${inst.inv.open.windowId}:${inst.inv.open.gen}` : 'none';
    this.lastInvOpenKey.set(id, openKey);
    this.lastInvAt.set(id, Date.now());
    this.toSubscribers(id, { type: 'inventory', instanceId: id, inv: inst.inv.view() });
  }

  private scheduleInventoryPush(id: string, inst: Instance) {
    if (!this.hasSubscriber(id)) {
      const pending = this.invFlushTimers.get(id);
      if (pending) {
        clearTimeout(pending);
        this.invFlushTimers.delete(id);
      }
      this.invDirty.delete(id);
      return;
    }
    this.invDirty.add(id);
    const now = Date.now();
    const openKey = inst.inv.open ? `${inst.inv.open.windowId}:${inst.inv.open.gen}` : 'none';
    const prevOpenKey = this.lastInvOpenKey.get(id) ?? 'none';
    const elapsed = now - (this.lastInvAt.get(id) ?? 0);
    if (openKey !== prevOpenKey || elapsed >= INV_COALESCE_MS) {
      this.flushInventoryNow(id);
      return;
    }
    if (!this.invFlushTimers.has(id)) {
      const delay = Math.max(1, INV_COALESCE_MS - elapsed);
      const t = setTimeout(() => {
        this.invFlushTimers.delete(id);
        this.flushInventoryNow(id);
      }, delay);
      t.unref?.();
      this.invFlushTimers.set(id, t);
    }
  }

  // ---------------------------------------------------------------- instance streams
  private bindInstance(id: string) {
    const e = this.mgr.entries.get(id);
    if (!e) return;
    const inst = e.inst;
    if (inst.conn !== 'disconnected') this.syncNames(id);
    inst.on('summary', () => {
      if (inst.conn !== 'disconnected') this.syncNames(id);
    });
    inst.on('player', () => {
      const now = Date.now();
      let view: PlayerView | null = null;
      let json: string | null = null;
      const tick = inst.physTick;
      for (const c of this.clients) {
        if (c.sub !== id) continue;
        if (tick !== c.lastPhysTick || now - c.lastPlayerAt >= 35) {
          c.lastPlayerAt = now;
          c.lastPhysTick = tick;
          c.pendingPlayer = false;
          if (c.ws.readyState === WebSocket.OPEN) {
            view ??= inst.playerView();
            json ??= JSON.stringify({ type: 'player', instanceId: id, p: view });
            c.ws.send(json);
          }
        } else {
          c.pendingPlayer = true;
        }
      }
    });
    inst.on('inventory', () => this.scheduleInventoryPush(id, inst));
    inst.on('chatline', (line: ChatLine) => this.toSubscribers(id, { type: 'chat', instanceId: id, lines: [line] }));
    inst.on('actionbar', (a: { text: string; segs: ChatSeg[] }) => this.toSubscribers(id, { type: 'actionbar', instanceId: id, text: a.text, segs: a.segs }));
    inst.on('world.reset', (dim: number, reason: string) => {
      let json: string | null = null;
      for (const c of this.clients) {
        if (c.sub === id) {
          c.sentChunks.clear();
          c.dirtyChunks.clear();
          c.lastPhysTick = -1;
          c.pendingPlayer = false;
          if (c.ws.readyState === WebSocket.OPEN) {
            json ??= JSON.stringify({ type: 'world.reset', instanceId: id, dimension: dim, reason, minY: inst.world.minY, worldHeight: inst.world.worldHeight, isFlattened: versionSpecOf(inst.mcVersion).isFlattened });
            c.ws.send(json);
          }
        }
      }
    });
    inst.on('chunk', (x: number, z: number) => {
      const k = World.key(x, z);
      const col = inst.world.columns.get(k);
      if (!col) return;
      const frames: ChunkFrames = {};
      for (const c of this.clients) {
        if (c.sub === id && c.worldView && (c.sentChunks.has(k) || this.inRange(c, inst, x, z))) {
          this.sendChunk(c, inst, x, z, k, col, frames);
        }
      }
    });
    inst.on('unload', (x: number, z: number) => {
      const k = World.key(x, z);
      let json: string | null = null;
      for (const c of this.clients) {
        if (c.sub !== id) continue;
        c.dirtyChunks.delete(k);
        if (c.sentChunks.delete(k) && c.ws.readyState === WebSocket.OPEN) {
          json ??= JSON.stringify({ type: 'chunk.unload', instanceId: id, x, z });
          c.ws.send(json);
        }
      }
    });
    inst.on('blocks', (changes: [number, number, number, number][]) => {
      let stateList: number[] | null = null;
      let json: string | null = null;
      for (const c of this.clients) {
        if (c.sub !== id || !c.worldView || c.ws.readyState !== WebSocket.OPEN) continue;
        if (c.ws.bufferedAmount < CHUNK_HIGH_WATERMARK) {
          stateList ??= changes.map((x) => x[3]);
          this.sendStates(c, inst, stateList);
        }
        if (c.ws.bufferedAmount >= CHUNK_HIGH_WATERMARK) {
          for (const [x, , z] of changes) {
            const k = World.key(Math.floor(x / 16), Math.floor(z / 16));
            if (c.sentChunks.has(k)) c.dirtyChunks.add(k);
          }
          continue;
        }
        json ??= JSON.stringify({ type: 'blocks', instanceId: id, changes });
        c.ws.send(json);
      }
    });
    inst.on('blockinfo.reset', (resend?: boolean) => {
      if (resend === true) {
        for (const c of this.clients) {
          if (c.sub !== id) continue;
          if (!c.worldView) {
            c.sentStates.clear();
            continue;
          }
          const prev = [...c.sentStates];
          c.sentStates.clear();
          if (prev.length) this.sendStates(c, inst, prev);
        }
      } else {
        for (const c of this.clients) if (c.sub === id) c.sentStates.clear();
      }
    });
    inst.on('entities', (up: { id: number }[], rm: number[]) => {
      if (!this.hasSubscriber(id, true)) {
        this.entityBuf.delete(id);
        return;
      }
      let b = this.entityBuf.get(id);
      if (!b) this.entityBuf.set(id, (b = { upsert: new Set(), remove: new Set() }));
      for (const u of up) { b.upsert.add(u.id); b.remove.delete(u.id); }
      for (const r of rm) { b.remove.add(r); b.upsert.delete(r); }
    });
  }

  private inRange(c: Client, inst: Instance, cx: number, cz: number) {
    const pcx = Math.floor(inst.phys.pos.x) >> 4, pcz = Math.floor(inst.phys.pos.z) >> 4;
    return Math.max(Math.abs(cx - pcx), Math.abs(cz - pcz)) <= c.viewDistance;
  }

  /** block info changed for an instance (collision marks): pages showing it get every state they know again */
  private resendStates(id: string) {
    const e = this.mgr.entries.get(id);
    if (!e) return;
    for (const c of this.clients) {
      if (c.sub !== id || !c.worldView) continue;
      const prev = [...c.sentStates];
      c.sentStates.clear();
      this.sendStates(c, e.inst, prev);
    }
  }

  private sendStates(c: Client, inst: Instance, states: Iterable<number>) {
    const add: Record<number, BlockInfoWire> = {};
    const prof: Profile = this.library.profileFor(inst.config.id);
    const resFmt = versionSpecOf(inst.mcVersion).resourceFormat;
    c.resVersion = prof.version;
    let n = 0;
    for (const s of states) {
      if (c.sentStates.has(s)) continue;
      c.sentStates.add(s);
      const i = inst.blocks.info(s);
      const col = prof.colors[i.name] ?? prof.colors[i.name.replace(/^minecraft:/, '')] ?? i.color;
      const look = lookFor(prof.appearance, i.name, i.meta, resFmt);
      const nm = this.blockName(prof, i.name, i.meta, i.displayName);
      add[s] = { name: nm.name, reg: i.name, collision: i.collision, color: col };
      if (i.collisionSource === 'assumed' || i.collisionSource === 'user') add[s]!.csrc = i.collisionSource;
      if (i.collision === 'partial' && i.boxes.length) add[s]!.boxes = i.boxes.slice(0, MAX_WIRE_BOXES).map((b) => b.map((v) => Math.round(v * 10000) / 10000));
      if (look) { add[s]!.faces = look.faces; add[s]!.look = look.auto ? 'auto' : look.approxShape ? 'shape' : look.stateKnown || look.stateless ? 'state' : 'default'; if (look.translucent) add[s]!.translucent = true; }
      // automatic matching (modMatch.ts): a guess anywhere makes the whole block a guess on the page
      const auto = look?.auto === 'guess' || nm.how === 'guess' ? 'guess' : look?.auto || nm.how === 'exact' || nm.how === 'pattern' ? 'match' : undefined;
      if (auto) add[s]!.auto = auto;
      n++;
    }
    if (n) this.send(c, { type: 'blockinfo', instanceId: inst.config.id, states: add });
  }

  /** block name from the imported lang files (vanilla key table / generic mod key search / the user's manual look /
   *  automatic matching), else the fallback; `how` for mod names */
  private blockName(prof: Profile, reg: string, meta: number, fallback: string): { name: string; how?: NameHow } {
    // vanilla block names come without "minecraft:" from the block registry (round 28: they fell through to English)
    const m = reg.startsWith('unknown:') ? null : this.resolver(prof).blockInfo(reg, meta);
    return m ? { name: m.name, ...(m.how !== 'lang' ? { how: m.how } : {}) } : { name: fallback };
  }

  private resolvers = new WeakMap<Map<string, string>, NameResolver>();
  /** one resolver per profile (a new profile version has a new lang map) with the profile's automatic matcher */
  private resolver(prof: Profile): NameResolver {
    let r = this.resolvers.get(prof.lang);
    if (!r) this.resolvers.set(prof.lang, (r = new NameResolver(prof.lang, prof.matcher)));
    return r;
  }

  /** item names of an instance follow its resource list; pages get the renamed inventory */
  private syncNames(id: string) {
    const e = this.mgr.entries.get(id);
    if (!e) return;
    const prof = this.library.profileFor(id);
    const r = this.resolver(prof);
    if (e.inst.items.names === r && e.inst.items.icons === prof.icons && e.inst.blocks.getInferredCollisions() === prof.inferredCollisions) return;
    e.inst.items.names = r;
    e.inst.items.icons = prof.icons; // inventory icons of this instance's resources
    e.inst.inv.resourceEpoch++;
    e.inst.blocks.setInferredCollisions(prof.inferredCollisions);
    this.resendStates(id);
    const lang = r.lang;
    e.inst.langLookup = (k) => lang.get(k); // chat / window titles
    e.inst.emit('inventory');
  }

  private columnStates(col: Column): Iterable<number> {
    if (col.uniqueStates) return col.uniqueStates;
    const states = new Set<number>();
    for (const s of col.sections) {
      if (!s) continue;
      let prev = 0;
      for (let i = 0; i < s.length; i++) {
        const v = s[i]!;
        if (v !== 0 && v !== prev) {
          states.add(v);
          prev = v;
        }
      }
    }
    col.uniqueStates = states;
    return states;
  }

  private sendChunk(c: Client, inst: Instance, x: number, z: number, k: string, col: Column, shared?: ChunkFrames) {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    // Live updates share their payload; backfill sends block metadata once for the whole batch.
    if (shared && c.ws.bufferedAmount < CHUNK_HIGH_WATERMARK) this.sendStates(c, inst, this.columnStates(col));
    if (c.ws.bufferedAmount >= CHUNK_HIGH_WATERMARK) {
      // Missing columns are already discovered by backfill. Sent columns need an explicit refresh.
      if (c.sentChunks.has(k)) c.dirtyChunks.add(k);
      return;
    }
    const frames = shared ?? {};
    const frame = c.binaryChunks
      ? (frames.binary ??= encodeBinaryChunkFrame(inst.config.id, x, z, col.sections, true))
      : (frames.json ??= encodeJsonChunkFrame(inst.config.id, x, z, col));
    c.ws.send(frame);
    c.sentChunks.add(k);
    c.dirtyChunks.delete(k);
  }

  private reconcileClient(c: Client) {
    if (!c.sub || !c.worldView || c.ws.readyState !== WebSocket.OPEN) return;
    const e = this.mgr.entries.get(c.sub);
    if (!e || !e.inst.spawned) return;
    const inst = e.inst;
    const pcx = Math.floor(inst.phys.pos.x) >> 4, pcz = Math.floor(inst.phys.pos.z) >> 4;
    const want: [number, number, number, string, Column][] = [];
    // drop out-of-range
    for (const k of c.sentChunks) {
      const comma = k.indexOf(',');
      const x = Number(k.slice(0, comma)), z = Number(k.slice(comma + 1));
      const distance = Math.max(Math.abs(x - pcx), Math.abs(z - pcz));
      if (distance > c.viewDistance + 1) {
        c.sentChunks.delete(k);
        c.dirtyChunks.delete(k);
        this.send(c, { type: 'chunk.unload', instanceId: inst.config.id, x, z });
      } else if (c.dirtyChunks.has(k)) {
        const col = inst.world.columns.get(k);
        if (col) want.push([distance, x, z, k, col]);
      }
    }
    const loadedCount = inst.world.columns.size;
    if (loadedCount === 0 || c.ws.bufferedAmount >= CHUNK_HIGH_WATERMARK) return;
    // send missing, nearest first, bounded per cycle to keep the socket/browser responsive
    const vd = c.viewDistance;
    const span = 2 * vd + 1;
    if (span * span <= loadedCount * 2) {
      for (let dx = -vd; dx <= vd; dx++) {
        const x = pcx + dx;
        const ax = Math.abs(dx);
        for (let dz = -vd; dz <= vd; dz++) {
          const z = pcz + dz;
          const col = inst.world.getColumn(x, z);
          if (!col) continue;
          const k = World.key(x, z);
          if (c.sentChunks.has(k)) continue;
          want.push([Math.max(ax, Math.abs(dz)), x, z, k, col]);
        }
      }
    } else {
      for (const [k, col] of inst.world.columns) {
        if (c.sentChunks.has(k)) continue;
        const comma = k.indexOf(',');
        const x = Number(k.slice(0, comma)), z = Number(k.slice(comma + 1));
        const d = Math.max(Math.abs(x - pcx), Math.abs(z - pcz));
        if (d <= vd) want.push([d, x, z, k, col]);
      }
    }
    if (want.length === 0) return;
    want.sort((a, b) => a[0] - b[0]);
    const limit = Math.min(want.length, 24);
    const batchStates = new Set<number>();
    for (let i = 0; i < limit; i++) {
      for (const st of this.columnStates(want[i]![4])) {
        if (!c.sentStates.has(st)) batchStates.add(st);
      }
    }
    if (batchStates.size > 0) this.sendStates(c, inst, batchStates);
    for (let i = 0; i < limit; i++) {
      if (c.ws.bufferedAmount >= CHUNK_HIGH_WATERMARK) break;
      const [, x, z, k, col] = want[i]!;
      this.sendChunk(c, inst, x, z, k, col);
    }
  }
  private reconcileChunks() { for (const c of this.clients) this.reconcileClient(c); }

  private flush() {
    if (this.logBuf.length) {
      const entries = this.logBuf.flatMap((m) => (m.type === 'log' ? m.entries : []));
      this.logBuf = [];
      this.broadcast({ type: 'log', entries });
    }
    for (const id of this.summaryDirty) {
      try { this.broadcast({ type: 'instance', summary: this.mgr.summary(id) }); } catch { /* deleted */ }
    }
    this.summaryDirty.clear();
    for (const [id, b] of this.entityBuf) {
      if (!b.upsert.size && !b.remove.size) continue;
      const e = this.mgr.entries.get(id);
      if (!e || !this.hasSubscriber(id, true)) continue;
      const upsert: EntityView[] = [];
      for (const eid of b.upsert) {
        const live = e.inst.entities.get(eid);
        if (live) upsert.push(live);
        else b.remove.add(eid);
      }
      if (!upsert.length && !b.remove.size) continue;
      let json: string | null = null;
      for (const c of this.clients) {
        if (c.sub === id && c.worldView && c.ws.readyState === WebSocket.OPEN) {
          json ??= JSON.stringify({ type: 'entities', instanceId: id, upsert, remove: [...b.remove] });
          c.ws.send(json);
        }
      }
    }
    this.entityBuf.clear();
  }

  /** Send one instance summary now instead of at the next 200ms flush. Used for control changes: the page gates
   * slot clicks and other manual actions on controlOwner, so the requester must see it before its ack. */
  private pushSummaryNow(id: string) {
    this.summaryDirty.delete(id);
    try { this.broadcast({ type: 'instance', summary: this.mgr.summary(id) }); } catch { /* deleted */ }
  }

  private playerPumpTimer: NodeJS.Timeout | null = null;

  /** player updates flush immediately on tick; 25ms tail pump drains coalesced bursts */
  startPlayerPump() {
    if (this.playerPumpTimer) clearInterval(this.playerPumpTimer);
    this.playerPumpTimer = setInterval(() => {
      const now = Date.now();
      for (const c of this.clients) {
        if (!c.pendingPlayer || !c.sub || now - c.lastPlayerAt < 35) continue;
        c.pendingPlayer = false;
        c.lastPlayerAt = now;
        const e = this.mgr.entries.get(c.sub);
        if (e) {
          c.lastPhysTick = e.inst.physTick;
          this.send(c, { type: 'player', instanceId: c.sub, p: e.inst.playerView() });
        }
      }
    }, 25);
    this.playerPumpTimer.unref?.();
  }

  private sendDiag() {
    if (this.clients.size === 0) return;
    const now = Date.now();
    const mem = process.memoryUsage();
    const rssMB = Math.round(mem.rss / 1048576);
    const heapMB = Math.round(mem.heapUsed / 1048576);
    const statsByInst = new Map<string, { columns: number; sections: number; worldMB: number }>();
    for (const c of this.clients) {
      if (!c.sub || c.ws.readyState !== WebSocket.OPEN) continue;
      const e = this.mgr.entries.get(c.sub);
      if (!e) continue;
      let ws = statsByInst.get(c.sub);
      if (!ws) {
        const raw = e.inst.world.stats();
        ws = { columns: raw.columns, sections: raw.sections, worldMB: +(raw.bytes / 1048576).toFixed(1) };
        statsByInst.set(c.sub, ws);
      }
      this.send(c, {
        type: 'diag', instanceId: c.sub, data: {
          columns: ws.columns, sections: ws.sections, worldMB: ws.worldMB, entities: e.inst.entities.size,
          packetsIn: e.inst.diag.packetsIn, packetErrors: e.inst.diag.packetErrors, chunkErrors: e.inst.diag.chunkErrors,
          invFormatErrors: e.inst.inv.formatErrors, lastError: e.inst.diag.lastError.slice(0, 160), rssMB,
          heapMB, sentChunks: c.sentChunks.size, wsBuffered: c.ws.bufferedAmount, serverTime: now, mcLatencyMs: typeof e.inst.client?.latency === 'number' ? e.inst.client.latency : -1,
        },
      });
    }
  }

  newScheduleId() { return newId('sch'); }
}

const LOGIN_HTML = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>new-web-mc 登录</title>
<style>body{font:14px system-ui;background:#111418;color:#e6e6e6;display:grid;place-items:center;height:100vh;margin:0}
form{background:#1b2027;padding:24px;border-radius:8px;width:320px}input,button{width:100%;box-sizing:border-box;padding:8px;margin-top:8px;border-radius:4px;border:1px solid #333;background:#0e1115;color:#eee}button{background:#2d6cdf;border:0;cursor:pointer}</style>
<form id=f><b>new-web-mc</b><p>此后端需要访问令牌（MC_ACCESS_TOKEN）。</p><input id=t type=password placeholder="访问令牌" autocomplete="current-password"><button>登录</button><p id=e style="color:#f66"></p></form>
<script>f.onsubmit=async(ev)=>{ev.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t.value})});if(r.ok)location.reload();else e.textContent='令牌错误';}</script></html>`;

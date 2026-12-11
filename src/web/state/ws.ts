import type { ClientMessage, ServerMessage } from '../../shared/messages';
import { PROTOCOL_VERSION } from '../../shared/types';

type Handler = (m: ServerMessage) => void;
type BinaryHandler = (buf: ArrayBuffer) => void;

function clientId(): string {
  const storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  let id = storage?.getItem('mc.clientId') ?? null;
  if (!id) { id = 'c' + Math.random().toString(36).slice(2) + Date.now().toString(36); storage?.setItem('mc.clientId', id); }
  return id;
}

/** Typed, versioned WebSocket client. Relative URL only (works behind LAN/VPN/reverse proxy). */
class WsClient {
  ws: WebSocket | null = null;
  handlers = new Set<Handler>();
  binaryHandlers = new Set<BinaryHandler>();
  pending = new Map<string, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  seq = 0;
  status: 'connecting' | 'open' | 'closed' = 'closed';
  statusListeners = new Set<(s: WsClient['status']) => void>();
  readonly clientId = clientId();
  private retry = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  connect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.ws) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    // backend serves WS on any path; dev proxy forwards /ws
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.setStatus('connecting');
    ws.onopen = () => {
      this.retry = 0;
      this.raw({ type: 'hello', clientId: this.clientId, caps: { binaryChunks: true } });
      this.setStatus('open');
    };
    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        for (const h of this.binaryHandlers) h(ev.data);
        return;
      }
      if (ArrayBuffer.isView(ev.data)) {
        const v = ev.data;
        const buf = v.byteOffset === 0 && v.byteLength === v.buffer.byteLength
          ? (v.buffer as ArrayBuffer)
          : (v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer);
        for (const h of this.binaryHandlers) h(buf);
        return;
      }
      const m = JSON.parse(ev.data) as ServerMessage;
      if (m.type === 'ack') {
        const p = this.pending.get(m.rid);
        if (p) { this.pending.delete(m.rid); m.ok ? p.res(m.data) : p.rej(new Error(m.error ?? '失败')); }
        return;
      }
      for (const h of this.handlers) h(m);
    };
    ws.onclose = () => {
      this.close();
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
      this.reconnectTimer.unref?.();
    };
  }
  close() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    }
    for (const p of this.pending.values()) p.rej(new Error('与后端的连接已断开'));
    this.pending.clear();
    this.setStatus('closed');
  }
  private setStatus(s: WsClient['status']) { this.status = s; for (const l of this.statusListeners) l(s); }
  private raw(msg: ClientMessage, rid?: string) {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error('未连接到后端');
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, rid, msg }));
  }
  /** fire-and-forget (high frequency input) */
  send(msg: ClientMessage) { try { this.raw(msg); } catch { /* dropped while offline */ } }
  /** request with ack */
  req<T = unknown>(msg: ClientMessage, timeoutMs = 20000): Promise<T> {
    const rid = String(++this.seq);
    return new Promise<T>((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(rid); rej(new Error('请求超时')); }, timeoutMs);
      t.unref?.();
      this.pending.set(rid, { res: (v) => { clearTimeout(t); res(v as T); }, rej: (e) => { clearTimeout(t); rej(e); } });
      try { this.raw(msg, rid); } catch (e) { clearTimeout(t); this.pending.delete(rid); rej(e as Error); }
    });
  }
  on(h: Handler) { this.handlers.add(h); return () => { this.handlers.delete(h); }; }
  onBinary(h: BinaryHandler) { this.binaryHandlers.add(h); return () => { this.binaryHandlers.delete(h); }; }
}

export const ws = new WsClient();
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => ws.close());
  window.addEventListener('pageshow', (event) => { if (event.persisted) ws.connect(); });
}

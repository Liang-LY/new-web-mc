import crypto from 'node:crypto';
import type http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpServer } from './server.js';
import type { McpDeps } from './views.js';
import { logger } from '../diag/log.js';

interface McpHttpSession {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActiveAt: number;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 16;

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        done = true;
        reject(new Error('MCP 请求体超过 2MB 上限'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', (e) => {
      if (!done) { done = true; reject(e); }
    });
  });
}

function sendJsonRpcError(res: http.ServerResponse, status: number, code: number, message: string) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

export class McpHttpHandler {
  private sessions = new Map<string, McpHttpSession>();
  private sweepTimer: NodeJS.Timeout;

  constructor(private deps: McpDeps) {
    this.sweepTimer = setInterval(() => this.sweepIdle(), 30_000);
    this.sweepTimer.unref?.();
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  private evictOverflow(keepSid: string) {
    if (this.sessions.size <= MAX_SESSIONS) return;
    const candidates = [...this.sessions.entries()]
      .filter(([sid]) => sid !== keepSid)
      .sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt);
    const toEvict = this.sessions.size - MAX_SESSIONS;
    for (let i = 0; i < toEvict && i < candidates.length; i++) {
      const [sid, sess] = candidates[i]!;
      this.sessions.delete(sid);
      void sess.transport.close().catch(() => {});
      void sess.server.close().catch(() => {});
    }
  }

  private sweepIdle() {
    const now = Date.now();
    let changed = false;
    for (const [sid, sess] of this.sessions) {
      if (now - sess.lastActiveAt > SESSION_IDLE_MS) {
        this.sessions.delete(sid);
        changed = true;
        void sess.transport.close().catch(() => {});
        void sess.server.close().catch(() => {});
      }
    }
    if (changed) this.deps.mcp.setSessionCount(this.sessions.size);
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const method = req.method?.toUpperCase() ?? 'GET';
    const rawSid = req.headers['mcp-session-id'];
    const sid = Array.isArray(rawSid) ? rawSid[0] : rawSid;

    if (method === 'POST') {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJsonRpcError(res, 400, -32700, (e as Error).message);
        return;
      }

      if (sid && this.sessions.has(sid)) {
        const sess = this.sessions.get(sid)!;
        sess.lastActiveAt = Date.now();
        await sess.transport.handleRequest(req, res, body);
        return;
      }

      if (!sid && isInitializeRequest(body)) {
        const server = createMcpServer(this.deps);
        let assignedSid: string | null = null;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
          keepAliveMs: 0,
          onsessioninitialized: (newSid) => {
            assignedSid = newSid;
            this.sessions.set(newSid, { server, transport, lastActiveAt: Date.now() });
            this.evictOverflow(newSid);
            this.deps.mcp.setSessionCount(this.sessions.size);
            logger.info('mcp', `新 MCP 会话已建立 (${newSid.slice(0, 8)})`);
          },
          onsessionclosed: (closedSid) => {
            if (this.sessions.delete(closedSid)) this.deps.mcp.setSessionCount(this.sessions.size);
          },
        });
        transport.onclose = () => {
          if (assignedSid && this.sessions.delete(assignedSid)) this.deps.mcp.setSessionCount(this.sessions.size);
        };
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      sendJsonRpcError(res, sid ? 404 : 400, -32000, sid ? 'MCP 会话不存在或已过期' : '缺少有效初始化请求或 mcp-session-id');
      return;
    }

    if (method === 'GET' || method === 'DELETE') {
      if (!sid || !this.sessions.has(sid)) {
        sendJsonRpcError(res, 404, -32000, 'MCP 会话不存在或缺少 mcp-session-id');
        return;
      }
      const sess = this.sessions.get(sid)!;
      sess.lastActiveAt = Date.now();
      await sess.transport.handleRequest(req, res);
      return;
    }

    res.writeHead(405, { Allow: 'GET, POST, DELETE' });
    res.end();
  }

  async closeSessions() {
    const list = [...this.sessions.values()];
    this.sessions.clear();
    this.deps.mcp.setSessionCount(0);
    await Promise.allSettled(list.flatMap((s) => [s.transport.close(), s.server.close()]));
  }

  async closeAll() {
    clearInterval(this.sweepTimer);
    await this.closeSessions();
  }
}

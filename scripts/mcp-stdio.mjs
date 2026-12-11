#!/usr/bin/env node
// Stateless stdio <-> Streamable HTTP MCP bridge.
// Discovers the active backend port via MC_MCP_URL or logs/backend.pid automatically.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_LOGS_DIR = path.resolve(SCRIPT_DIR, '..', 'logs');

function resolveEndpoint() {
  if (process.env.MC_MCP_URL) return process.env.MC_MCP_URL;
  const candidates = process.env.MC_LOG_DIR
    ? [process.env.MC_LOG_DIR]
    : [REPO_LOGS_DIR, path.resolve(process.cwd(), 'logs')];
  for (const logDir of candidates) {
    const pidFile = path.join(logDir, 'backend.pid');
    try {
      const data = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (data && typeof data.port === 'number') {
        let host = data.bind && data.bind !== '0.0.0.0' && data.bind !== '::' ? data.bind : '127.0.0.1';
        if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
        return `http://${host}:${data.port}/api/mcp`;
      }
    } catch {
      // Try next candidate
    }
  }
  const port = Number(process.env.MC_PORT || 25555);
  return `http://127.0.0.1:${port}/api/mcp`;
}

let endpoint = resolveEndpoint();
const token = process.env.MC_ACCESS_TOKEN || '';
let sessionId = null;
let lastInitMsg = null;
let sawInitialized = false;

function baseHeaders(includeSession = true) {
  const h = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  };
  if (token) h.Authorization = `Bearer ${token}`;
  if (includeSession && sessionId) h['mcp-session-id'] = sessionId;
  return h;
}

function writeOut(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function emitSsePayloads(rawText) {
  const lines = rawText.split(/\r?\n/);
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload) return;
    try {
      writeOut(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE comments/priming frames
    }
  };
  for (const line of lines) {
    if (line === '') flush();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  flush();
}

async function reinitializeSession() {
  if (!lastInitMsg) return false;
  endpoint = resolveEndpoint();
  sessionId = null;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: baseHeaders(false),
      body: JSON.stringify(lastInitMsg),
    });
    const newSid = res.headers.get('mcp-session-id');
    await res.text().catch(() => {});
    if (!res.ok || !newSid) return false;
    sessionId = newSid;
    if (sawInitialized) {
      const nres = await fetch(endpoint, {
        method: 'POST',
        headers: baseHeaders(true),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      await nres.text().catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

async function postMessage(msg, allowRecover) {
  if (msg.method === 'initialize') {
    endpoint = resolveEndpoint();
    sessionId = null;
  } else if (!sessionId && allowRecover && lastInitMsg) {
    await reinitializeSession();
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: baseHeaders(msg.method !== 'initialize'),
    body: JSON.stringify(msg),
  });
  if ((res.status === 404 || res.status === 400) && allowRecover && msg.method !== 'initialize' && lastInitMsg) {
    await res.text().catch(() => {});
    if (await reinitializeSession()) {
      return postMessage(msg, false);
    }
  }
  return res;
}

async function forwardLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    process.stderr.write(`[mcp-stdio] Invalid JSON from stdin: ${e.message}\n`);
    return;
  }
  if (msg.method === 'initialize') lastInitMsg = msg;
  if (msg.method === 'notifications/initialized') sawInitialized = true;
  try {
    let res;
    try {
      res = await postMessage(msg, true);
    } catch (netErr) {
      if (msg.method !== 'initialize' && lastInitMsg && (await reinitializeSession())) {
        res = await postMessage(msg, false);
      } else {
        throw netErr;
      }
    }
    const newSid = res.headers.get('mcp-session-id');
    if (newSid) sessionId = newSid;

    if (res.status === 202 || res.status === 204) return;
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    const text = await res.text();
    if (!text.trim()) return;

    if (ctype.includes('text/event-stream')) {
      emitSsePayloads(text);
    } else {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) parsed.forEach(writeOut);
        else writeOut(parsed);
      } catch {
        if (!res.ok && msg.id !== undefined) {
          writeOut({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: text } });
        }
      }
    }
  } catch (e) {
    if (msg.id !== undefined) {
      writeOut({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `MCP bridge error (${endpoint}): ${e.message}` } });
    } else {
      process.stderr.write(`[mcp-stdio] Request failed: ${e.message}\n`);
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(() => forwardLine(trimmed));
});
rl.on('close', () => {
  void chain.finally(async () => {
    if (sessionId) {
      try {
        const res = await fetch(endpoint, {
          method: 'DELETE',
          headers: { ...baseHeaders(), Connection: 'close' },
          signal: AbortSignal.timeout(1500),
        });
        await res.text().catch(() => {});
      } catch {
        // Ignore shutdown errors
      }
    }
    process.stdin.destroy();
    process.exitCode = 0;
  });
});

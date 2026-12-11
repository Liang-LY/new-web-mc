import fs from 'node:fs';
import path from 'node:path';
import type { LogEntry } from '../../shared/messages.js';

type Listener = (e: LogEntry) => void;
const listeners = new Set<Listener>();
const ring: LogEntry[] = [];
const RING_MAX = 2000;
let fileStream: fs.WriteStream | null = null;

// Never log secrets: redact anything that looks like a token/password/accessToken field.
const SECRET_RE = /(token|password|passwd|secret|accessToken|authorization)(["'\s:=]+)([^\s"',}]+)/gi;
export function redact(s: string): string {
  return s.replace(SECRET_RE, '$1$2***');
}

export function initFileLog(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fileStream = fs.createWriteStream(path.join(dir, `backend-${new Date().toISOString().slice(0, 10)}.log`), { flags: 'a' });
}

export function log(level: LogEntry['level'], area: string, msg: string, instanceId: string | null = null) {
  const e: LogEntry = { t: Date.now(), level, area, instanceId, msg: redact(msg).slice(0, 2000) };
  ring.push(e);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  fileStream?.write(JSON.stringify(e) + '\n');
  if (process.env.MC_LOG_STDOUT !== '0') {
    const line = `[${new Date(e.t).toISOString()}] ${level.toUpperCase()} ${instanceId ?? '-'} ${area}: ${e.msg}`;
    if (level === 'error') console.error(line); else console.log(line);
  }
  for (const l of listeners) l(e);
}
export const logger = {
  info: (area: string, msg: string, inst: string | null = null) => log('info', area, msg, inst),
  warn: (area: string, msg: string, inst: string | null = null) => log('warn', area, msg, inst),
  error: (area: string, msg: string, inst: string | null = null) => log('error', area, msg, inst),
};
export function onLog(l: Listener) { listeners.add(l); return () => listeners.delete(l); }
export function recentLogs(n = 300): LogEntry[] { return ring.slice(-n); }

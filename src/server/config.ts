import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface AppConfig {
  bind: string;
  port: number;
  token: string;
  allowedOrigins: string[];
  dataDir: string;
  /** built-in vanilla resources (builtin/vanilla); null/absent = none (MC_BUILTIN_VANILLA=0) */
  builtinDir?: string | null;
  logDir: string;
  timezone: string;
  resourceRoots: string[];
  mode: 'normal' | 'demo';
  root: string;
  sessionSecret: string;
}

function loadDotEnv(root: string) {
  const f = path.join(root, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
  }
}

export function isLoopback(addr: string) {
  return addr === '127.0.0.1' || addr === '::1' || addr === 'localhost';
}

export function loadConfig(root = process.cwd()): AppConfig {
  loadDotEnv(root);
  const e = process.env;
  const bind = e.MC_BIND || '127.0.0.1';
  const token = e.MC_ACCESS_TOKEN || '';
  if (!isLoopback(bind) && token.length < 16) {
    throw new Error(`拒绝启动：MC_BIND=${bind} 不是本机地址，必须设置至少16位的 MC_ACCESS_TOKEN（见 .env.example）`);
  }
  const dataDir = path.resolve(root, e.MC_DATA_DIR || 'data');
  const roots = (e.MC_RESOURCE_ROOTS || '').split(',').map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p));
  return {
    bind,
    port: Number(e.MC_PORT || 25555),
    token,
    allowedOrigins: (e.MC_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    dataDir,
    builtinDir: e.MC_BUILTIN_VANILLA === '0' ? null : path.resolve(root, 'builtin', 'vanilla'),
    logDir: path.resolve(root, e.MC_LOG_DIR || 'logs'),
    timezone: e.MC_TIMEZONE || 'Asia/Shanghai',
    resourceRoots: roots,
    mode: e.MC_MODE === 'demo' ? 'demo' : 'normal',
    root,
    sessionSecret: token ? crypto.createHash('sha256').update('mcsess:' + token).digest('hex') : '',
  };
}

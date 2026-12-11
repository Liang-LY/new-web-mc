import crypto from 'node:crypto';
import type http from 'node:http';
import type { AppConfig } from '../config.js';
import { isLoopback } from '../config.js';

/** Each socket gets a burst allowance for initial UI requests and a separate limit for slow handlers. */
export class SocketRequestBudget {
  private tokens: number;
  private lastRefill = performance.now();
  private active = 0;

  constructor(private perSecond = 180, private burst = 256, private maxActive = 64) {
    this.tokens = burst;
  }

  takeToken(now = performance.now()): boolean {
    const elapsed = now - this.lastRefill;
    if (elapsed > 0) {
      this.tokens = Math.min(this.burst, this.tokens + (elapsed * this.perSecond) / 1000);
      this.lastRefill = now;
    }
    if (this.tokens + 1e-9 < 1) return false;
    this.tokens = Math.max(0, this.tokens - 1);
    return true;
  }

  begin(): boolean {
    if (this.active >= this.maxActive) return false;
    this.active++;
    return true;
  }

  end() { if (this.active > 0) this.active--; }
}

export function authorized(req: http.IncomingMessage, cfg: AppConfig): boolean {
  if (!cfg.token) return isLoopback(req.socket.remoteAddress?.replace('::ffff:', '') ?? '');
  const cookie = req.headers.cookie ?? '';
  const m = /(?:^|;\s*)mcsess=([a-f0-9]{64})/.exec(cookie);
  if (m && crypto.timingSafeEqual(Buffer.from(m[1]!), Buffer.from(cfg.sessionSecret))) return true;
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const a = Buffer.from(auth.slice(7)), b = Buffer.from(cfg.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return false;
}

/** Anti DNS-rebinding: in token-less loopback mode the browser must address us by a loopback name. */
export function hostOk(req: http.IncomingMessage, cfg: AppConfig): boolean {
  if (cfg.token) return true;
  const host = req.headers.host;
  if (!host) return true; // HTTP/1.0 non-browser client; still loopback-only by remoteAddress
  try {
    const h = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '');
    return isLoopback(h);
  } catch { return false; }
}

export function originOk(req: http.IncomingMessage, cfg: AppConfig): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client (tests); still token/loopback-protected
  try {
    const o = new URL(origin);
    if (o.host === req.headers.host) return true;
    if (cfg.allowedOrigins.includes(origin)) return true;
    if (isLoopback(o.hostname) && isLoopback(req.socket.remoteAddress?.replace('::ffff:', '') ?? '') && !cfg.token) return true;
  } catch { /* invalid */ }
  return false;
}

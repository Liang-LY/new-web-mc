// Player skins for the 3D model: fetched by the backend (the page never contacts skin hosts), only from the skin
// domains of the login system in use (Mojang for Microsoft/offline, the site's skinDomains for a skin site),
// decoded + re-encoded, old 64x32 layouts converted to 64x64 like vanilla, kept in a small in-memory cache.
import crypto from 'node:crypto';
import { PNG } from 'pngjs';
import { domainAllowed, http, isLoopback } from './net.js';
import { logger } from '../diag/log.js';

const MAX_BYTES = 1024 * 1024;
const MAX_SIDE = 512; // HD skins up to 512x512
const MAX_CACHE = 256;

export interface SkinPolicy { domains: string[]; allowLoopback: boolean }

type Img = { w: number; h: number; data: Buffer };

function copyRect(src: Img, sx: number, sy: number, w: number, h: number, dst: Img, dx: number, dy: number, flip: boolean) {
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((sy + y) * src.w + sx + (flip ? w - 1 - x : x)) * 4, d = ((dy + y) * dst.w + dx + x) * 4;
    src.data.copy(dst.data, d, s, s + 4);
  }
}

/** old layout: the left limbs reuse the right ones mirrored (as vanilla renders them) */
function mirrorLimb(img: Img, k: number, u: number, v: number, du: number, dv: number) {
  const w = 4 * k, h = 12 * k, d = 4 * k, U = u * k, V = v * k, DU = du * k, DV = dv * k;
  copyRect(img, U + d, V, w, d, img, DU + d, DV, true); // top
  copyRect(img, U + d + w, V, w, d, img, DU + d + w, DV, true); // bottom
  copyRect(img, U + d + w, V + d, d, h, img, DU, DV + d, true); // right side <- left side, mirrored
  copyRect(img, U + d, V + d, w, h, img, DU + d, DV + d, true); // front
  copyRect(img, U, V + d, d, h, img, DU + d + w, DV + d, true); // left side <- right side, mirrored
  copyRect(img, U + d * 2 + w, V + d, w, h, img, DU + d * 2 + w, DV + d, true); // back
}

/** validate + normalise a skin PNG to a square layout with an opaque base layer; null = not a skin */
export function normaliseSkin(buf: Buffer): Buffer | null {
  let png: PNG;
  try { png = PNG.sync.read(buf); } catch { return null; }
  const w = png.width, h = png.height;
  if (![64, 128, 256, 512].includes(w) || w > MAX_SIDE || (h !== w && h !== w / 2)) return null;
  const k = w / 64;
  const out: Img = { w, h: w, data: Buffer.alloc(w * w * 4) };
  png.data.copy(out.data, 0, 0, w * h * 4);
  if (h === w / 2) {
    mirrorLimb(out, k, 0, 16, 16, 48); // leg
    mirrorLimb(out, k, 40, 16, 32, 48); // arm
  }
  // base layer is drawn opaque (vanilla ignores its alpha); the outer layer keeps its transparency
  const opaque = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0 * k; y < y1 * k; y++) for (let x = x0 * k; x < x1 * k; x++) out.data[(y * w + x) * 4 + 3] = 255;
  };
  opaque(0, 0, 32, 16); opaque(0, 16, 64, 32); opaque(16, 48, 48, 64);
  const p = new PNG({ width: w, height: w });
  out.data.copy(p.data);
  return PNG.sync.write(p);
}

export const skinId = (url: string) => crypto.createHash('sha1').update(url).digest('hex').slice(0, 24);

export class SkinCache {
  private png = new Map<string, Buffer>();
  private inflight = new Map<string, Promise<string | null>>();
  private failed = new Set<string>();
  private refused = new Set<string>();

  get(id: string): Buffer | undefined {
    const b = this.png.get(id);
    if (b) { this.png.delete(id); this.png.set(id, b); } // LRU touch
    return b;
  }

  /** fetch (once) and cache; resolves to the skin id, or null when refused/failed (logged once per url) */
  fetch(url: string, policy: SkinPolicy): Promise<string | null> {
    let u: URL;
    try { u = new URL(url); } catch { return Promise.resolve(null); }
    if (u.protocol === 'http:' && !isLoopback(u)) u.protocol = 'https:'; // Mojang texture URLs are http
    const key = u.toString();
    const id = skinId(key);
    if (this.png.has(id)) return Promise.resolve(id);
    if (this.failed.has(key)) return Promise.resolve(null);
    const loopOk = isLoopback(u) && policy.allowLoopback;
    if (!loopOk && (u.protocol !== 'https:' || !domainAllowed(u.hostname, policy.domains))) {
      // not remembered as failed: the cache is shared, another instance's login system may allow this host
      if (!this.refused.has(key)) {
        if (this.refused.size > 2000) this.refused.clear();
        this.refused.add(key);
        logger.warn('skin', `皮肤地址 ${u.host} 不在当前登录方式允许的皮肤域名内，已忽略`);
      }
      return Promise.resolve(null);
    }
    let p = this.inflight.get(key);
    if (p) return p;
    p = (async () => {
      try {
        const r = await http(key, { maxBytes: MAX_BYTES, accept: 'image/png', timeoutMs: 8000 });
        if (r.status !== 200) { this.fail(key, `皮肤下载失败（HTTP ${r.status}）：${u.host}`); return null; }
        const png = normaliseSkin(r.body);
        if (!png) { this.fail(key, `皮肤图片无效（尺寸或格式不对）：${u.host}`); return null; }
        this.png.set(id, png);
        while (this.png.size > MAX_CACHE) this.png.delete(this.png.keys().next().value!);
        return id;
      } catch (e) {
        this.fail(key, `皮肤下载失败：${(e as Error).message}`);
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  private fail(key: string, msg: string) {
    if (this.failed.size > 2000) this.failed.clear();
    this.failed.add(key);
    logger.warn('skin', msg);
  }
}

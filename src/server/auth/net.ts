// Guarded HTTP for login/skin servers: https only (plain http only to this machine, for local test servers),
// no automatic redirects, size cap and timeout on every response. Used only after an explicit user action
// (login, connect with an account) or for skins of players the server announced.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export class NetError extends Error {}

export function isLoopback(u: URL) { return LOOPBACK.has(u.hostname); }

/** parse + policy check; adds https:// when the scheme is missing */
export function checkUrl(input: string): URL {
  const s = input.trim();
  if (!s || s.length > 500) throw new NetError('地址无效');
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`); } catch { throw new NetError('地址无效'); }
  if (u.username || u.password) throw new NetError('地址里不能带用户名/密码');
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && isLoopback(u)) return u;
  throw new NetError(u.protocol === 'http:' ? '只支持 https 地址（http 只允许本机测试地址）' : '只支持 https 地址');
}

export interface HttpResult { status: number; headers: Headers; body: Buffer; url: string }

export async function http(url: string, opts: { method?: 'GET' | 'POST'; json?: unknown; maxBytes?: number; timeoutMs?: number; accept?: string } = {}): Promise<HttpResult> {
  const u = checkUrl(url);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 10000);
  try {
    let res: Response;
    try {
      res = await fetch(u, {
        method: opts.method ?? 'GET',
        redirect: 'manual',
        signal: ctl.signal,
        headers: { ...(opts.json !== undefined ? { 'content-type': 'application/json' } : {}), accept: opts.accept ?? 'application/json', 'user-agent': 'new-web-mc' },
        body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
      });
    } catch (e) {
      throw new NetError(ctl.signal.aborted ? `连接 ${u.host} 超时` : `连接 ${u.host} 失败：${(e as Error).message}`);
    }
    const max = opts.maxBytes ?? 256 * 1024;
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > max) { void res.body?.cancel(); throw new NetError(`${u.host} 返回的数据过大`); }
    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > max) { void reader.cancel(); throw new NetError(`${u.host} 返回的数据过大`); }
        chunks.push(Buffer.from(value));
      }
    }
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks), url: u.toString() };
  } catch (e) {
    if (e instanceof NetError) throw e;
    throw new NetError(ctl.signal.aborted ? `连接 ${u.host} 超时` : `请求失败：${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

export function parseJson(r: HttpResult): any {
  try { return r.body.length ? JSON.parse(r.body.toString('utf8')) : null; } catch { throw new NetError(`${new URL(r.url).host} 返回的不是 JSON`); }
}

/** authlib-injector style domain list: ".example.com" = the domain and its subdomains, "example.com" = exactly it */
export function domainAllowed(host: string, list: string[]): boolean {
  const h = host.toLowerCase();
  return list.some((d) => {
    const x = d.toLowerCase();
    return x.startsWith('.') ? h === x.slice(1) || h.endsWith(x) : h === x;
  });
}

/** skin hosts of Mojang/Microsoft accounts (what the vanilla client accepts) */
export const MOJANG_SKIN_DOMAINS = ['.minecraft.net', '.mojang.com'];

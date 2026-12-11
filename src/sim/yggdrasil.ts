// TEST-ONLY fake third-party skin site speaking the authlib-injector Yggdrasil API (ALI header, metadata,
// authserver, sessionserver, signed textures). Used by the simulator (online mode), the automated tests and the
// local Forge online-mode check with authlib-injector. Skins are drawn procedurally (no game assets).
import crypto from 'node:crypto';
import http from 'node:http';
import { PNG } from 'pngjs';

export interface FakeProfileSpec { name: string; slim?: boolean; color?: [number, number, number] }
export interface FakeUserSpec { login: string; password: string; profiles: FakeProfileSpec[] }

interface Profile { id: string; name: string; slim: boolean; skinHash: string; owner: string }
interface Token { clientToken: string; profileId: string | null; login: string; valid: boolean }

/** a 64x64 skin in the standard layout: coloured shirt, skin-tone head/hands, dark trousers, a face */
export function fakeSkin(color: [number, number, number], legacy = false): Buffer {
  const w = 64, h = legacy ? 32 : 64;
  const p = new PNG({ width: w, height: h });
  const fill = (x0: number, y0: number, x1: number, y1: number, c: number[]) => {
    for (let y = y0; y < Math.min(y1, h); y++) for (let x = x0; x < x1; x++) p.data.set([...c, 255], (y * w + x) * 4);
  };
  fill(0, 0, 32, 16, [220, 170, 130]); // head
  fill(8, 8, 16, 10, [60, 40, 20]); // hair line on the face
  fill(9, 12, 11, 13, [255, 255, 255]); fill(13, 12, 15, 13, [255, 255, 255]); // eyes
  fill(16, 16, 40, 32, color); // body
  fill(40, 16, 56, 32, color); // right arm
  fill(0, 16, 16, 32, [40, 40, 90]); // right leg
  if (!legacy) { fill(32, 48, 48, 64, color); fill(16, 48, 32, 64, [40, 40, 90]); }
  return PNG.sync.write(p);
}

/** fixed test accounts (fake site only) */
export const FAKE_USERS: FakeUserSpec[] = [
  { login: 'multi@example.test', password: 'pass-1234', profiles: [{ name: 'SkinAlpha', color: [200, 60, 60] }, { name: 'SkinBeta', slim: true, color: [60, 160, 60] }] },
  { login: 'solo@example.test', password: 'pass-5678', profiles: [{ name: 'SkinSolo', color: [60, 90, 200] }] },
  { login: 'forge@example.test', password: 'pass-9012', profiles: [{ name: 'ForgeTester', color: [220, 180, 40] }] },
];

const uuidOf = (name: string) => crypto.createHash('md5').update(`fake-skin-site:${name}`).digest('hex');

export class FakeSkinSite {
  server: http.Server;
  port = 0;
  readonly name: string;
  profiles = new Map<string, Profile>();
  private users = new Map<string, { password: string; profiles: string[] }>();
  private tokens = new Map<string, Token>();
  private joins = new Map<string, { profileId: string; at: number }>();
  private skins = new Map<string, Buffer>();
  private keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  stats = { authenticate: 0, refresh: 0, validate: 0, invalidate: 0, join: 0, hasJoined: 0, profile: 0, textures: 0, badPassword: 0 };
  /** last request bodies seen (tests check that no password is sent anywhere but authenticate) */
  seenBodies: { path: string; body: string }[] = [];

  constructor(users: FakeUserSpec[], opts: { name?: string } = {}) {
    this.name = opts.name ?? '本地测试皮肤站';
    for (const u of users) {
      const ids: string[] = [];
      for (const p of u.profiles) {
        const id = uuidOf(p.name);
        const png = fakeSkin(p.color ?? [40, 150, 160]);
        const hash = crypto.createHash('sha256').update(png).digest('hex');
        this.skins.set(hash, png);
        this.profiles.set(id, { id, name: p.name, slim: !!p.slim, skinHash: hash, owner: u.login });
        ids.push(id);
      }
      this.users.set(u.login, { password: u.password, profiles: ids });
    }
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
  }

  get base() { return `http://127.0.0.1:${this.port}`; }
  get root() { return `${this.base}/api/yggdrasil`; }

  start(port = 0, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve) => this.server.listen(port, host, () => { this.port = (this.server.address() as any).port; resolve(); }));
  }
  close(): Promise<void> { return new Promise((r) => this.server.close(() => r())); }

  /** tests: access tokens stop validating but can still be refreshed */
  expireTokens() { for (const t of this.tokens.values()) t.valid = false; }
  /** tests: every token is gone (password needed again) */
  revokeAll() { this.tokens.clear(); }
  uuidOf(name: string) { return uuidOf(name); }

  private textures(p: Profile, signed: boolean) {
    const value = Buffer.from(JSON.stringify({
      timestamp: Date.now(), profileId: p.id, profileName: p.name,
      textures: { SKIN: { url: `${this.base}/textures/${p.skinHash}`, ...(p.slim ? { metadata: { model: 'slim' } } : {}) } },
    })).toString('base64');
    const prop: { name: string; value: string; signature?: string } = { name: 'textures', value };
    if (signed) prop.signature = crypto.sign('sha1', Buffer.from(value), this.keys.privateKey).toString('base64');
    return { id: p.id, name: p.name, properties: [prop] };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', this.base);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    if (raw) { this.seenBodies.push({ path: url.pathname, body: raw }); if (this.seenBodies.length > 200) this.seenBodies.shift(); }
    const json = (code: number, v?: unknown) => { res.writeHead(code, v === undefined ? {} : { 'content-type': 'application/json' }); res.end(v === undefined ? undefined : JSON.stringify(v)); };
    const forbidden = (msg: string) => json(403, { error: 'ForbiddenOperationException', errorMessage: msg });
    const p = url.pathname.replace(/\/+$/, '');
    const A = '/api/yggdrasil';

    if (p === '' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'X-Authlib-Injector-API-Location': `${A}/` });
      return res.end('<!doctype html><title>fake skin site</title>');
    }
    if (p === A) {
      return json(200, {
        meta: { serverName: this.name, implementationName: 'new-web-mc fake', implementationVersion: '1', 'feature.non_email_login': true },
        skinDomains: ['127.0.0.1', 'localhost'],
        signaturePublickey: this.keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      });
    }
    if (p.startsWith('/textures/')) {
      this.stats.textures++;
      const png = this.skins.get(p.slice(10));
      if (!png) return json(404, {});
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(png);
    }
    const prof = (id: string) => ({ id, name: this.profiles.get(id)!.name });
    switch (p) {
      case `${A}/authserver/authenticate`: {
        this.stats.authenticate++;
        const u = this.users.get(String(body.username));
        if (!u || u.password !== body.password) { this.stats.badPassword++; return forbidden('Invalid credentials. Invalid username or password.'); }
        const accessToken = crypto.randomBytes(16).toString('hex');
        const clientToken = typeof body.clientToken === 'string' ? body.clientToken : crypto.randomBytes(16).toString('hex');
        const selected = u.profiles.length === 1 ? u.profiles[0]! : null;
        this.tokens.set(accessToken, { clientToken, profileId: selected, login: String(body.username), valid: true });
        return json(200, { accessToken, clientToken, availableProfiles: u.profiles.map(prof), ...(selected ? { selectedProfile: prof(selected) } : {}) });
      }
      case `${A}/authserver/refresh`: {
        this.stats.refresh++;
        const t = this.tokens.get(String(body.accessToken));
        if (!t || (body.clientToken && body.clientToken !== t.clientToken)) return forbidden('Invalid token.');
        let profileId = t.profileId;
        if (body.selectedProfile) {
          if (t.profileId) return json(400, { error: 'IllegalArgumentException', errorMessage: 'Access token already has a profile assigned.' });
          const want = String(body.selectedProfile.id);
          if (!this.users.get(t.login)?.profiles.includes(want)) return forbidden('Invalid profile.');
          profileId = want;
        }
        this.tokens.delete(String(body.accessToken));
        const accessToken = crypto.randomBytes(16).toString('hex');
        this.tokens.set(accessToken, { clientToken: t.clientToken, profileId, login: t.login, valid: true });
        return json(200, { accessToken, clientToken: t.clientToken, ...(profileId ? { selectedProfile: prof(profileId) } : {}) });
      }
      case `${A}/authserver/validate`: {
        this.stats.validate++;
        const t = this.tokens.get(String(body.accessToken));
        return t && t.valid && (!body.clientToken || body.clientToken === t.clientToken) ? json(204) : forbidden('Invalid token.');
      }
      case `${A}/authserver/invalidate`: this.stats.invalidate++; this.tokens.delete(String(body.accessToken)); return json(204);
      case `${A}/sessionserver/session/minecraft/join`: {
        this.stats.join++;
        const t = this.tokens.get(String(body.accessToken));
        if (!t || !t.valid || !t.profileId || t.profileId !== String(body.selectedProfile)) return forbidden('Invalid token.');
        this.joins.set(String(body.serverId), { profileId: t.profileId, at: Date.now() });
        return json(204);
      }
      case `${A}/sessionserver/session/minecraft/hasJoined`: {
        this.stats.hasJoined++;
        const j = this.joins.get(url.searchParams.get('serverId') ?? '');
        const pr = j && this.profiles.get(j.profileId);
        if (!j || !pr || pr.name !== url.searchParams.get('username') || Date.now() - j.at > 30000) return json(204);
        this.joins.delete(url.searchParams.get('serverId') ?? '');
        return json(200, this.textures(pr, true));
      }
    }
    const m = /^\/api\/yggdrasil\/sessionserver\/session\/minecraft\/profile\/([0-9a-f]{32})$/.exec(p);
    if (m) {
      this.stats.profile++;
      const pr = this.profiles.get(m[1]!);
      return pr ? json(200, this.textures(pr, url.searchParams.get('unsigned') === 'false')) : json(204);
    }
    return json(404, { error: 'NotFound' });
  }
}

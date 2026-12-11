import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';

export function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, distDir: string, isAuthorized: boolean, loginHtml: string): void {
  // Login page is served when unauthenticated.
  if (!isAuthorized) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(loginHtml);
    return;
  }
  const url = new URL(req.url ?? '/', 'http://x');
  let decodedPath = '/';
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400);
    res.end('bad path');
    return;
  }
  const rel = path.normalize(decodedPath).replace(/^([/\\])+/, '');
  const root = path.resolve(distDir);
  let file = path.resolve(root, rel);
  const relBack = path.relative(root, file);
  if (relBack.startsWith('..') || path.isAbsolute(relBack) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(root, 'index.html');
  }
  if (!fs.existsSync(file)) { res.writeHead(503); res.end('frontend not built: run npm run build'); return; }
  const ext = path.extname(file);
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
  res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'max-age=3600' });
  fs.createReadStream(file).pipe(res);
}

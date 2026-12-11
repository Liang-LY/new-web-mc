import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, isLoopback } from './config.js';
import { Manager } from './instance/manager.js';
import { Gateway } from './gateway.js';
import { initFileLog, logger } from './diag/log.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cfg = loadConfig(root);
initFileLog(cfg.logDir);
fs.mkdirSync(cfg.dataDir, { recursive: true });
const mgr = new Manager(cfg.dataDir, cfg.timezone);
const distDir = path.join(root, 'dist');
const server = http.createServer((req, res) => gw.handleHttp(req, res, distDir));
const gw = new Gateway(cfg, mgr, server);
gw.startPlayerPump();
mgr.start();

function listen(port: number, tries = 0) {
  server.once('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE' && tries < 10) {
      logger.warn('main', `端口 ${port} 被占用，尝试 ${port + 1}（不会结束占用者）`);
      listen(port + 1, tries + 1);
    } else throw e;
  });
  server.listen(port, cfg.bind, () => {
    const addr = `http://${cfg.bind}:${port}`;
    fs.writeFileSync(path.join(cfg.logDir, 'backend.pid'), JSON.stringify({ pid: process.pid, port, bind: cfg.bind, startedAt: new Date().toISOString() }));
    logger.info('main', `new-web-mc 后端已启动 ${addr}（${isLoopback(cfg.bind) ? '仅本机' : '非本机访问已启用，需访问令牌'}；时区 ${cfg.timezone}；不会自动连接任何服务器）`);
  });
}
listen(cfg.port);

function shutdown(sig: string) {
  logger.info('main', `收到 ${sig}，保存状态并退出`);
  for (const e of mgr.entries.values()) { e.runner.save(); }
  // remove our pid file (only if it is still ours)
  try {
    const f = path.join(cfg.logDir, 'backend.pid');
    if (JSON.parse(fs.readFileSync(f, 'utf8')).pid === process.pid) fs.rmSync(f);
  } catch { /* none */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => logger.error('main', `未捕获异常: ${e.stack ?? e}`));
process.on('unhandledRejection', (e) => logger.error('main', `未处理的Promise拒绝: ${(e as Error)?.stack ?? e}`));

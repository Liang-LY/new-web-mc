// Stops ONLY the new-web-mc backend recorded in <MC_LOG_DIR|logs>/backend.pid, after verifying that the
// process command line really is this project's backend. Never kills anything by name / globally.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logDir = path.resolve(root, process.env.MC_LOG_DIR || 'logs');
const pidFile = path.join(logDir, 'backend.pid');
if (!fs.existsSync(pidFile)) { console.log(`没有找到 ${pidFile}：后端未在运行（或由其他方式启动）。`); process.exit(0); }
const { pid, port } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));

function alive(p) { try { process.kill(p, 0); return true; } catch { return false; } }
function cmdline(p) {
  try {
    if (process.platform === 'win32') {
      return execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(p)}").CommandLine`], { encoding: 'utf8' });
    }
    return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch { return null; }
}

if (!alive(pid)) { console.log(`进程 ${pid} 已不存在，清理过期的 pid 文件。`); fs.rmSync(pidFile); process.exit(0); }
const cl = cmdline(pid);
if (cl === null) { console.error(`无法核实进程 ${pid} 的命令行，出于安全不结束它。请手动确认后关闭（端口 ${port}）。`); process.exit(1); }
if (!/src[\\/]server[\\/]main\.ts/.test(cl)) { console.error(`进程 ${pid} 不是 new-web-mc 后端（${cl.trim().slice(0, 120)}），不结束它。`); process.exit(1); }
process.kill(pid, 'SIGTERM');
for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
console.log(alive(pid) ? `已发送停止信号给 ${pid}，但它仍在运行，请稍后再试。` : `已停止 new-web-mc 后端（pid ${pid}，端口 ${port}）。`);

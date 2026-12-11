import type { ModEntry } from './fml.js';

const MOD_ID = /^[A-Za-z0-9_.|+-]{1,128}$/;
const MAX_RUNTIME_LOG_BYTES = 16 * 1024 * 1024;
const MAX_RUNTIME_LOG_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const runtimeLogExpiresAt = (mtimeMs: number) => mtimeMs + MAX_RUNTIME_LOG_AGE_MS;

export function isUsableFmlRuntimeLog(sizeBytes: number, logMtimeMs: number, newestJarMtimeMs: number, nowMs = Date.now()): boolean {
  const ageMs = nowMs - logMtimeMs;
  return sizeBytes > 0 && sizeBytes <= MAX_RUNTIME_LOG_BYTES
    && logMtimeMs >= newestJarMtimeMs && ageMs >= 0 && nowMs <= runtimeLogExpiresAt(logMtimeMs);
}

/**
 * Recover Forge's actual client ModList from a recent FML log snapshot.
 * The connection-attempt lists identify active IDs; the adjacent crash-report
 * table supplies their exact runtime versions (including unusual IDs/versions).
 */
export function parseFmlRuntimeModList(input: Buffer | string, mcVersion?: string): ModEntry[] | null {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  const attempts = [...text.matchAll(/Attempting connection with missing mods\s*\[([^\]]*)\]\s*at\s*(CLIENT|SERVER)/g)];
  const clientAttempt = attempts.filter((m) => m[2] === 'CLIENT').at(-1);
  const serverAttempt = attempts.filter((m) => m[2] === 'SERVER').at(-1);
  if (!clientAttempt || !serverAttempt) return null;
  const clientIds = clientAttempt[1]!.split(',').map((id) => id.trim());
  const serverIds = serverAttempt[1]!.split(',').map((id) => id.trim());
  if (!clientIds.length || clientIds.length > 4096 || clientIds.some((id) => !id)
    || clientIds.join('\0') !== serverIds.join('\0')) return null;
  if (new Set(clientIds).size !== clientIds.length || clientIds.some((id) => !MOD_ID.test(id))) return null;

  const statesAt = text.lastIndexOf("States: 'U'");
  if (statesAt < 0 || clientAttempt.index! > statesAt || serverAttempt.index! > statesAt) return null;
  const suspectedAt = text.indexOf('Suspected Mods:', statesAt);
  if (suspectedAt < 0) return null;
  const table = text.slice(statesAt, suspectedAt);
  const rows = new Map<string, { state: string; version: string }>();
  const rowStarts = [...table.matchAll(/\|\s*([A-Z]{1,6})\s*\|\s*/g)];
  const sortedClientIds = [...clientIds].sort((a, b) => b.length - a.length);
  for (let i = 0; i < rowStarts.length; i++) {
    const start = rowStarts[i]!;
    const bodyStart = start.index! + start[0].length;
    const bodyEnd = rowStarts[i + 1]?.index ?? table.length;
    const body = table.slice(bodyStart, bodyEnd).trim();
    const modid = sortedClientIds
      .find((id) => body.startsWith(id) && /^\s*\|/.test(body.slice(id.length)));
    if (!modid) continue;
    const idEnd = body.indexOf('|', modid.length);
    const versionCell = body.slice(idEnd + 1);
    const versionEnd = versionCell.indexOf('|');
    if (versionEnd < 0) continue;
    if (rows.has(modid)) return null;
    rows.set(modid, { state: start[1]!, version: versionCell.slice(0, versionEnd).replace(/\s+/g, ' ').trim() });
  }

  const header = text.slice(Math.max(0, statesAt - 2048), statesAt);
  const activeCount = header.match(/(\d+)\s+mods\s+loaded,\s*(\d+)\s+mods\s+active/i);
  if (!activeCount || Number(activeCount[2]) !== clientIds.length) return null;

  const mods: ModEntry[] = [];
  for (const modid of clientIds) {
    const row = rows.get(modid);
    if (!row || !row.state.includes('L')) return null;
    mods.push({ modid, version: row.version });
  }
  return mcVersion !== undefined && rows.get('minecraft')?.version !== mcVersion ? null : mods;
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Manager } from '../../src/server/instance/manager';

let dirs: string[] = [];
function makeManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpctl-'));
  dirs.push(dir);
  const mgr = new Manager(dir, 'Asia/Shanghai');
  const cfg = mgr.create({
    mcVersion: '1.12.2', name: 'bot', host: '127.0.0.1', port: 25565, username: 'Bot',
    auth: 'offline', adapter: 'forge', autoReconnect: false, reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
  });
  const e = mgr.get(cfg.id);
  e.inst.conn = 'ready';
  e.inst.spawned = true;
  e.inst.inv.playerSynced = true;
  return { mgr, id: cfg.id, e };
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('MCPCoordinator: 3-state arbitration, latches & protected area approvals', () => {
  it('human claim aborts active MCP action and latches until release; estop latches until explicit unlock', async () => {
    const { mgr, id, e } = makeManager();

    let aborted = false;
    const activePromise = mgr.mcp.runExclusiveAction(id, 'test_long', (sig) => new Promise((_res, rej) => {
      sig.addEventListener('abort', () => { aborted = true; rej(sig.reason); }, { once: true });
    }));

    expect(mgr.mcp.stateView(id).activeTool).toBe('test_long');

    // Concurrent MCP direct action rejected
    await expect(mgr.mcp.runExclusiveAction(id, 'second', async () => 'x')).rejects.toThrow(/正在执行中/);

    // Human claims Web control -> aborts in-flight MCP action and latches
    e.inst.claimControl('web_client_1');
    mgr.mcp.onHumanClaim(id);
    await expect(activePromise).rejects.toThrow(/接管/);
    expect(aborted).toBe(true);
    expect(mgr.mcp.stateView(id).locked).toBe(true);
    expect(mgr.mcp.stateView(id).lockReason).toBe('manual_takeover');

    // Write action refused while human holds control
    await expect(mgr.mcp.runExclusiveAction(id, 'after_claim', async () => 'ok')).rejects.toThrow(/被拒绝/);

    // Releasing web control unlocks manual_takeover latch
    e.inst.releaseControl('web_client_1');
    mgr.mcp.onHumanRelease(id);
    expect(mgr.mcp.stateView(id).locked).toBe(false);
    await expect(mgr.mcp.runExclusiveAction(id, 'resumed', async () => 'ok')).resolves.toBe('ok');

    // Trigger estop -> stays locked even with no controlOwner until explicit unlock()
    mgr.estopAll();
    expect(mgr.mcp.stateView(id).lockReason).toBe('estop');
    await expect(mgr.mcp.runExclusiveAction(id, 'blocked_estop', async () => 'ok')).rejects.toThrow(/急停/);
    mgr.mcp.unlock(id);
    expect(mgr.mcp.stateView(id).locked).toBe(false);
    mgr.mcp.dispose();
  });

  it('rejects MCP direct micro-ops while TaskRunner is busy', async () => {
    const { mgr, id, e } = makeManager();
    e.runner.rec.status = 'running';
    await expect(mgr.mcp.runExclusiveAction(id, 'dig', async () => 'ok')).rejects.toThrow(/任务.*正在运行/);
    e.runner.rec.status = 'idle';
    mgr.mcp.dispose();
  });

  it('handles request_human_help resolution and protected-area first-use approval', async () => {
    const { mgr, id, e } = makeManager();
    mgr.targets.push({
      id: 'area_prot', instanceId: id, name: '核心基地', group: 'base', kind: 'area',
      server: e.inst.serverId, dimension: 0, min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 },
      protected: true, createdAt: 1,
    });

    // Wait for protected area approval -> human approves
    const p = mgr.mcp.ensureProtectedAreaApproved(id, { x: 5, y: 6, z: 5 }, 0, 'minecraft:flint_and_steel', 'use_item');
    await new Promise((r) => setTimeout(r, 20));
    const pending = mgr.mcp.stateView(id).pendingHelp;
    expect(pending).toHaveLength(1);
    mgr.mcp.respondHelp(id, pending[0]!.id, 'approve', '允许一次');
    await expect(p).resolves.toBeUndefined();

    // Second time with SAME item reg in SAME protected area passes immediately without asking
    await expect(mgr.mcp.ensureProtectedAreaApproved(id, { x: 6, y: 6, z: 6 }, 0, 'minecraft:flint_and_steel', 'use_item')).resolves.toBeUndefined();

    // Another item requires new confirmation -> human denies
    const p2 = mgr.mcp.ensureProtectedAreaApproved(id, { x: 5, y: 6, z: 5 }, 0, 'minecraft:tnt', 'place_block');
    await new Promise((r) => setTimeout(r, 20));
    const pending2 = mgr.mcp.stateView(id).pendingHelp;
    mgr.mcp.respondHelp(id, pending2[0]!.id, 'deny', '禁止TNT');
    await expect(p2).rejects.toThrow(/未获批准/);
    mgr.mcp.dispose();
  });

  it('tracks live MCP activity, supports manualLock, clearActivity, session count, and allowResyncClick toggle', async () => {
    const { mgr, id, e } = makeManager();

    mgr.mcp.setSessionCount(2);
    const aid = mgr.mcp.recordToolStart(id, 'send_chat', 'write', '/ping');
    mgr.mcp.recordToolFinish(id, aid, true, 'sent');
    let st = mgr.mcp.stateView(id);
    expect(st.activeSessions).toBe(2);
    expect(st.recentActions).toHaveLength(1);
    expect(st.recentActions![0]).toMatchObject({ tool: 'send_chat', status: 'ok', resultSummary: 'sent' });

    mgr.mcp.manualLock(id, 'UI 手动暂停');
    st = mgr.mcp.stateView(id);
    expect(st.locked).toBe(true);
    expect(st.lockReason).toBe('user_lock');
    await expect(mgr.mcp.runExclusiveAction(id, 'move_to', async () => 'ok')).rejects.toThrow(/UI 手动暂停/);

    mgr.mcp.unlock(id);
    expect(mgr.mcp.stateView(id).locked).toBe(false);

    mgr.setAllowResyncClick(id, false);
    expect(e.inst.config.allowResyncClick).toBe(false);
    expect(e.inst.inv.allowResyncClick).toBe(false);

    mgr.mcp.clearActivity(id);
    expect(mgr.mcp.stateView(id).recentActions).toEqual([]);
    mgr.mcp.dispose();
  });
});

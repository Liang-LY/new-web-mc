import { Fragment, useEffect, useState } from 'react';
import { useStore } from '../state/store';
import { diagRows } from './diagFormat';

export function DiagPanel({ active = true }: { active?: boolean }) {
  const diag = useStore((s) => s.diag);
  const inv = useStore((s) => s.inventory);
  const [, tick] = useState(0);
  const [rtt, setRtt] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => tick((x) => x + 1), 500);
    return () => clearInterval(t);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    let stop = false;
    const run = async () => {
      const t0 = performance.now();
      try { await fetch('api/health', { cache: 'no-store' }); if (!stop) setRtt(Math.round(performance.now() - t0)); }
      catch { if (!stop) setRtt(null); }
    };
    void run();
    const t = setInterval(() => void run(), 3000);
    return () => { stop = true; clearInterval(t); };
  }, [active]);

  const p = window.__perf;
  const acks = (inv?.lastTx ?? []).filter((t) => t.ackMs !== undefined).map((t) => t.ackMs!);
  const ackAvg = acks.length ? Math.round(acks.reduce((a, b) => a + b, 0) / acks.length) : null;
  const verdict = (() => {
    if (!p) return '未打开 3D';
    if (p.fps >= 55) return '流畅';
    if (p.longTasks > 3) return '主线程繁忙（长任务）→ 降低视距或收起面板';
    if (p.gpuMsEstimate > 12) return 'GPU 渲染较慢 → 使用“流畅优先”或降低视距';
    return '帧率偏低，原因不确定';
  })();

  const mcLatency = diag.mcLatencyMs !== undefined && Number(diag.mcLatencyMs) >= 0 ? Number(diag.mcLatencyMs) : null;

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="page-head">
        <div>
          <h2>性能与网络诊断</h2>
          <div className="page-sub">区分浏览器渲染、网络往返、物品事务确认与后端实例状态。</div>
        </div>
      </div>

      <div className="diag-kpi-strip">
        <div className="diag-kpi-tile">
          <span className="k">3D 渲染帧率</span>
          <span className="v">{p ? `${p.fps} FPS` : '未开启'}</span>
          <span className="sub">{verdict}</span>
        </div>
        <div className="diag-kpi-tile">
          <span className="k">浏览器 ↔ 后端</span>
          <span className="v">{rtt !== null ? `${rtt} ms` : '—'}</span>
          <span className="sub">HTTP 健康检查往返</span>
        </div>
        <div className="diag-kpi-tile">
          <span className="k">后端 ↔ MC 服</span>
          <span className="v">{mcLatency !== null ? `${mcLatency} ms` : '—'}</span>
          <span className="sub">Keep-Alive 实测延迟</span>
        </div>
        <div className="diag-kpi-tile">
          <span className="k">物品确认耗时</span>
          <span className="v">{ackAvg !== null ? `${ackAvg} ms` : '—'}</span>
          <span className="sub">{acks.length ? `近 ${acks.length} 次事务均值` : '暂无窗口事务'}</span>
        </div>
      </div>

      <div className="diag-grid">
        <div className="card col">
          <h3>前端与 3D 渲染</h3>
          <div className="kv" data-testid="diag-client">
            <span>FPS</span><span data-testid="diag-fps">{p?.fps ?? '—'}（帧时间 p95 {p?.frameMsP95 ?? '—'} ms）</span>
            <span>判断</span><span>{verdict}</span>
            <span>主线程长任务</span><span>{p ? `${p.longTasks} 次 / ${p.longTaskMs} ms（近1秒）` : '—'}</span>
            <span>GPU 估计</span><span>{p ? `${p.gpuMsEstimate} ms/帧，像素比 ${p.pixelRatio}` : '—'}</span>
            <span>绘制</span><span>{p ? `${p.drawCalls} 次 draw call，${(p.triangles / 1000).toFixed(0)}k 三角形` : '—'}</span>
            <span>区块网格</span><span>{p ? `${p.chunkMeshes} 个，队列 ${p.meshQueue}，平均 ${p.meshMsAvg} ms` : '—'}</span>
            <span>JS 堆</span><span>{p?.heapMB ? `${p.heapMB} MB` : '—'}</span>
          </div>
        </div>

        <div className="card col">
          <h3>网络与服务器</h3>
          <div className="kv" data-testid="diag-net">
            <span>浏览器↔后端</span><span>{rtt !== null ? `${rtt} ms` : '—'}</span>
            <span>后端↔MC服务器</span><span>{diag.mcLatencyMs !== undefined && Number(diag.mcLatencyMs) >= 0 ? `${diag.mcLatencyMs} ms（keep-alive）` : '—'}</span>
            <span>物品确认耗时</span><span>{ackAvg !== null ? `平均 ${ackAvg} ms（近 ${acks.length} 次）` : '—'}</span>
            <span>WS 发送缓冲</span><span>{diag.wsBuffered ?? '—'} B</span>
          </div>
        </div>

        <div className="card col">
          <h3>后端状态（当前实例）</h3>
          <div className="kv" data-testid="diag-backend">
            {diagRows(diag, (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })).map(([k, label, v]) => (
              <Fragment key={k}><span title={k}>{label}</span><span>{v}</span></Fragment>
            ))}
            {!Object.keys(diag).length && <><span>—</span><span className="muted">未订阅实例或尚未收到</span></>}
          </div>
        </div>
      </div>

      <div className="muted" style={{ fontSize: 12 }}>目标硬件（RTX2060 / R5 3600 / 1080p）上的 60 FPS 以实机数值为准；无显卡的软件渲染环境数值偏低，不代表真实性能。</div>
    </div>
  );
}

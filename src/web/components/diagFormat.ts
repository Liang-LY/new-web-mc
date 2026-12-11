// Backend diagnostics of the viewed instance: readable Chinese labels and values (pure; unit-tested).
const LABELS: Record<string, string> = {
  columns: '已加载区块列', sections: '区块段', worldMB: '世界数据内存', entities: '实体', packetsIn: '已收数据包',
  packetErrors: '数据包解析错误', chunkErrors: '区块解析错误', invFormatErrors: '物品格式错误', lastError: '最近错误',
  rssMB: '后端进程内存', heapMB: '后端 JS 堆', sentChunks: '已发给本页的区块', serverTime: '后端时间',
};
const UNITS: Record<string, string> = { worldMB: ' MB', rssMB: ' MB', heapMB: ' MB' };
/** shown in the "网络与服务器" card already */
const ELSEWHERE = new Set(['wsBuffered', 'mcLatencyMs']);

/** [key, label, value] rows in the backend's order; unknown keys keep their raw name */
export function diagRows(d: Record<string, unknown>, clock: (ms: number) => string): [string, string, string][] {
  const out: [string, string, string][] = [];
  for (const [k, v] of Object.entries(d)) {
    if (ELSEWHERE.has(k)) continue;
    let s: string;
    if (k === 'serverTime' && typeof v === 'number') s = clock(v);
    else if (k === 'lastError') s = v ? String(v) : '无';
    else if (v === null || v === undefined || v === '') s = '—';
    else s = String(v) + (UNITS[k] ?? '');
    out.push([k, LABELS[k] ?? k, s]);
  }
  return out;
}

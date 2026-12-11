import { useEffect, useRef, useState } from 'react';
import { useResourceUpload } from '../state/resource-upload';
import '../styles/resources.css';
import { useStore } from '../state/store';
import { ws } from '../state/ws';

const fmtMB = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${n ? Math.max(1, Math.round(n / 1024)) : 0}KB`);
const fmtRate = (hit?: number, total?: number) => (total ? `${(((hit ?? 0) / total) * 100).toFixed(1)}%（${hit ?? 0} / ${total}）` : '暂无 Mod 条目');

/** resource library: persistent, accumulating; the selected instance uses the shared list or its own list */
export function ResourcesSection() {
  const server = useStore((s) => s.server);
  const view = useStore((s) => s.resources);
  const selected = useStore((s) => s.selected);
  const instName = useStore((s) => (s.selected ? s.instances[s.selected]?.config.name ?? null : null));
  const toast = useStore((s) => s.toast);
  const [rootIdx, setRootIdx] = useState(0);
  const [rel, setRel] = useState('');
  const [packQuery, setPackQuery] = useState('');
  const [i18nVer, setI18nVer] = useState<'auto' | '1.7.10' | '1.12.2' | '1.20.1'>('auto');
  const [i18nBusy, setI18nBusy] = useState(false);
  const [excludeInput, setExcludeInput] = useState('');
  const [mirrorInput, setMirrorInput] = useState('');
  const uploading = useResourceUpload((s) => s.running);
  const hasQueue = useResourceUpload((s) => s.entries.length > 0);
  // operations target the list the view describes; while the view is for another instance (switching), wait
  const iid = view?.instanceId ?? null;
  useEffect(() => { setPackQuery(''); }, [iid]);
  useEffect(() => {
    if (!view?.i18n) return;
    setExcludeInput(view.i18n.excludeMods.join(', '));
    setMirrorInput(view.i18n.customMirror ?? '');
  }, [view?.i18n?.excludeMods.join(','), view?.i18n?.customMirror]);
  const ready = !!view && iid === (selected ?? null);
  const busy = view?.job.status === 'running' || uploading || i18nBusy;
  const isolated = view?.mode === 'isolated';
  const target = isolated ? `实例「${instName ?? iid}」的独立材质` : '共享材质库';
  const req = (m: Parameters<typeof ws.req>[0]) => ws.req(m).catch((e) => toast('error', (e as Error).message));
  const packs = (view?.packs ?? []).map((pack, index) => ({ pack, index })).filter(({ pack }) => pack.name.toLowerCase().includes(packQuery.trim().toLowerCase()));
  return (
    <>
      <h3>材质 / Mod 资源</h3>
      <div className="card col" data-testid="res-section">
        {ready && !view.packs.length && <p className="resource-intro">选择整合包的 mods 文件夹加载贴图。实例里的 Mods 路径用于连接服务器，贴图从这里导入。</p>}
        {selected ? (
          <div className="field"><span>当前实例材质</span>
            <div className="seg" data-testid="res-mode">
              <button className={!isolated ? 'active' : ''} disabled={!ready || busy} onClick={() => req({ type: 'resources.mode', instanceId: selected, mode: 'shared' })}>共享材质库</button>
              <button className={isolated ? 'active' : ''} disabled={!ready || busy} onClick={() => req({ type: 'resources.mode', instanceId: selected, mode: 'isolated' })}>独立材质</button>
            </div>
          </div>
        ) : <div className="muted" style={{ fontSize: 12 }}>没有选中实例：下面显示和导入的是共享材质库。</div>}
        {selected && isolated && (
          <div className="row">
            <button disabled={!ready || busy} onClick={() => { if (confirm('清空这个实例的独立材质列表？（共享材质库不受影响）')) req({ type: 'resources.reset', instanceId: selected, from: 'empty' }); }} data-testid="res-reset-empty">初始化：清空</button>
            <button disabled={!ready || busy} onClick={() => { if (confirm(`用共享材质库当前的 ${view?.sharedCount ?? 0} 个包替换这个实例的独立材质列表？`)) req({ type: 'resources.reset', instanceId: selected, from: 'shared' }); }} data-testid="res-reset-shared">初始化：从共享复制</button>
          </div>
        )}
        <div className="muted" style={{ fontSize: 12 }} data-testid="res-target">导入到：<b>{target}</b>{!isolated && selected ? '（所有使用共享材质库的实例都会生效）' : ''}</div>
        <ResourceUploader ready={ready} busy={busy} instanceId={isolated ? iid : null} target={target} />
        <div className="resource-i18n-card col" data-testid="res-i18n-box">
          <div className="row resource-i18n-head">
            <b>CFPA 社区自动汉化</b>
            <span className="muted" style={{ fontSize: 11.5 }}>按当前已导入模组按需裁剪中文（不改动原版英文匹配基准）</span>
          </div>
          <div className="row resource-i18n-actions">
            <select aria-label="汉化目标 MC 版本" value={i18nVer} disabled={!ready || busy} onChange={(e) => setI18nVer(e.target.value as typeof i18nVer)} data-testid="res-i18n-version">
              <option value="auto">自动（跟随实例）</option>
              <option value="1.12.2">1.12.2</option>
              <option value="1.20.1">1.20.1</option>
              <option value="1.7.10">1.7.10</option>
            </select>
            <button
              className="primary"
              disabled={!ready || busy}
              data-testid="res-i18n-sync"
              onClick={() => {
                setI18nBusy(true);
                void ws.req({ type: 'resources.i18n.sync', instanceId: isolated ? iid : null, version: i18nVer, forceRefresh: false })
                  .then((r) => {
                    const res = r as { matchedDomains?: number; langEntries?: number; fromCache?: boolean; warning?: string } | null;
                    if (res) toast('info', `汉化已更新：覆盖 ${res.matchedDomains ?? 0} 个模组（${res.langEntries ?? 0} 条，${res.fromCache ? '本地缓存' : '镜像下载'}）${res.warning ? `；${res.warning}` : ''}`);
                  })
                  .catch((e) => toast('error', (e as Error).message))
                  .finally(() => setI18nBusy(false));
              }}
            >{i18nBusy ? '同步中…' : '一键同步社区汉化'}</button>
            {!!view?.i18n?.cacheFiles && (
              <button
                disabled={!ready || busy}
                data-testid="res-i18n-refresh"
                onClick={() => {
                  setI18nBusy(true);
                  void ws.req({ type: 'resources.i18n.sync', instanceId: isolated ? iid : null, version: i18nVer, forceRefresh: true })
                    .then((r) => {
                      const res = r as { matchedDomains?: number; langEntries?: number } | null;
                      if (res) toast('info', `已检查更新并同步 ${res.matchedDomains ?? 0} 个模组（${res.langEntries ?? 0} 条）`);
                    })
                    .catch((e) => toast('error', (e as Error).message))
                    .finally(() => setI18nBusy(false));
                }}
              >强制检查更新</button>
            )}
          </div>
          {view?.i18n && (
            <details className="resource-i18n-settings">
              <summary>汉化缓存与排除设置（已缓存 {view.i18n.cacheFiles} 个版本 / {fmtMB(view.i18n.cacheBytes)}）</summary>
              <div className="col" style={{ gap: 6, marginTop: 8 }}>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {view.i18n.cachedVersions.length
                      ? `版本：${view.i18n.cachedVersions.map((v) => `${v.version} (${fmtMB(v.bytes)})`).join('，')}`
                      : '暂无本地版本缓存'}
                  </span>
                  <button
                    className="small"
                    disabled={!ready || busy || view.i18n.cacheFiles === 0}
                    data-testid="res-i18n-clear-cache"
                    onClick={() => {
                      void ws.req({ type: 'resources.i18n.clearCache' })
                        .then(() => toast('info', '已清理 CFPA 汉化缓存'))
                        .catch((e) => toast('error', (e as Error).message));
                    }}
                  >清理缓存</button>
                </div>
                <label className="col" style={{ gap: 3, fontSize: 12 }}>
                  <span>排除模组命名空间（逗号或空格分隔，如 jei, create）</span>
                  <input value={excludeInput} placeholder="例如：jei, create" onChange={(e) => setExcludeInput(e.target.value)} data-testid="res-i18n-exclude" />
                </label>
                <label className="col" style={{ gap: 3, fontSize: 12 }}>
                  <span>自定义镜像前缀（留空使用 BMCLAPI / 美糖 / GitHub 默认源）</span>
                  <input value={mirrorInput} placeholder="https://..." onChange={(e) => setMirrorInput(e.target.value)} data-testid="res-i18n-mirror" />
                </label>
                <div className="row">
                  <button
                    className="small"
                    disabled={!ready || busy}
                    data-testid="res-i18n-save"
                    onClick={() => {
                      const excludeMods = excludeInput.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
                      void req({ type: 'resources.i18n.config', excludeMods, customMirror: mirrorInput.trim() || null })
                        .then(() => toast('info', '汉化设置已保存'));
                    }}
                  >保存设置</button>
                </div>
              </div>
            </details>
          )}
        </div>
        <details className="resource-help">
          <summary>导入说明与后端目录</summary>
          <p>文件夹会包含子文件夹，仅导入 .jar、.zip、.lang 及 zh_cn.json / en_us.json；其他文件自动忽略。每个文件最多 300MB。导入期间保持当前画面，完成或停止后统一应用材质。切换面板不会中断队列。</p>
          <p>导入只读取贴图、模型和语言资源，不运行模组代码；既无贴图也无语言文件的前置/纯代码包会自动丢弃并给出提示，不占用资源库容量。资源库最多保存 500 个包。</p>
          {server?.resourceRoots.length ? (
            <div className="col resource-server-import">
              <label>后端目录<select value={rootIdx} onChange={(e) => setRootIdx(Number(e.target.value))}>{server.resourceRoots.map((r, i) => <option key={i} value={i}>{r}</option>)}</select></label>
              <input aria-label="后端相对路径" placeholder="相对路径：mods 或 resourcepacks/pack.zip" value={rel} onChange={(e) => setRel(e.target.value)} />
              <button onClick={() => req({ type: 'resources.import', rootIndex: rootIdx, relPath: rel || '.', instanceId: iid })} disabled={!ready || busy}>从后端目录导入</button>
            </div>
          ) : <p>如资源在另一台后端机器上，可配置后端资源目录再从这里读取。当前机器的文件使用上方选择按钮即可。</p>}
        </details>
        {view && (
          <div className="muted" style={{ fontSize: 12 }} data-testid="res-zh">
            {view.stats.vanillaZh
              ? '原版中文名：已导入（原版物品/方块显示中文）。'
              : '原版中文名：未导入。可上传 zh_cn.lang，模组中文名可从对应 JAR 中读取。'}
          </div>
        )}
        {view && !hasQueue && view.job.status !== 'idle' && (
          <div className="muted" style={{ fontSize: 12 }} data-testid="res-job">
            {view.job.status === 'running' ? `解析中：${view.job.label ?? ''} → ${view.job.target ?? ''}…` : `${view.job.status === 'done' ? '完成' : '失败'}：${view.job.message ?? ''}`}
            {view.job.errors.length ? <div style={{ color: 'var(--warn, #d9a441)' }}>问题：{view.job.errors.slice(0, 5).join('；')}</div> : null}
          </div>
        )}
        {view?.errors.length ? <div style={{ fontSize: 12, color: 'var(--warn, #d9a441)' }}>资源库问题：{view.errors.slice(0, 5).join('；')}</div> : null}
        {view?.atlas?.limit && view.atlas.tiles >= view.atlas.limit ? <p className="resource-intro" role="status">图集已满，部分贴图可能无法显示。可移除当前实例不用的资源包。</p> : null}
        {view && (
          <div className="col" data-testid="res-packs">
            <div className="row resource-library-heading"><b>已导入资源</b><span className="muted">{view.packs.length} 个包</span></div>
            {(view.packs.length > 5 || !!packQuery) && <input placeholder="搜索资源包名称" aria-label="搜索资源包名称" value={packQuery} onChange={(e) => setPackQuery(e.target.value)} />}
            {view.packs.length === 0 && <div className="muted" style={{ fontSize: 12 }}>还没有导入模组资源。{view.builtin?.length ? '正在使用内置原版资源。' : '当前使用基础颜色。'}</div>}
            {view.packs.length > 0 && packs.length === 0 && <div className="muted">没有匹配的资源包</div>}
            <div className="resource-pack-list col">
            {packs.map(({ pack: p, index: i }) => (
              <div key={p.id} className="row res-pack-row" title={`sha256 ${p.id}\n来源：${p.source}\n导入：${new Date(p.importedAt).toLocaleString()}${p.errors.length ? `\n问题：${p.errors.join('；')}` : ''}`}>
                <span className="res-pack-idx mono">{i + 1}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</span>
                    {p.i18nManaged ? <span className="res-pack-badge i18n">CFPA 汉化</span> : p.langOnly ? <span className="res-pack-badge">纯汉化</span> : null}
                  </div>
                  <div className="muted" style={{ fontSize: 11.5 }}>{p.textures} 贴图 · {p.langEntries} 语言条目 · 原文件 {fmtMB(p.bytes)}，保存 {fmtMB(p.storedBytes)}{p.usedBy > 1 ? ` · ${p.usedBy} 个列表在用` : ''}{p.errors.length ? ` · ${p.errors.length} 个问题` : ''}</div>
                </div>
                <button className="small" disabled={!ready || busy || i === 0} onClick={() => req({ type: 'resources.move', instanceId: iid, packId: p.id, dir: 1 })} title="提高优先级">↑</button>
                <button className="small" disabled={!ready || busy || i === view.packs.length - 1} onClick={() => req({ type: 'resources.move', instanceId: iid, packId: p.id, dir: -1 })} title="降低优先级">↓</button>
                <button className="small danger" disabled={!ready || busy} onClick={() => req({ type: 'resources.remove', instanceId: iid, packId: p.id })} data-testid="res-remove">移除</button>
              </div>
            ))}
            </div>
          </div>
        )}
        {view && ((view.stats.blockMatchTotal ?? 0) > 0 || (view.stats.itemMatchTotal ?? 0) > 0) && (
          <div className="resource-match-strip" data-testid="res-match-strip">
            <div className="resource-match-tile">
              <span className="k">方块条目匹配率</span>
              <span className="v mono" data-testid="res-block-match-rate">{fmtRate(view.stats.blockMatchHit, view.stats.blockMatchTotal)}</span>
            </div>
            <div className="resource-match-tile">
              <span className="k">物品条目匹配率</span>
              <span className="v mono" data-testid="res-item-match-rate">{fmtRate(view.stats.itemMatchHit, view.stats.itemMatchTotal)}</span>
            </div>
          </div>
        )}
        {view && (
          <details className="resource-help"><summary>资源统计与诊断</summary><div className="kv" data-testid="res-report">
            <span>贴图</span><span>{view.stats.textures}</span>
            <span>对应到方块</span><span>{view.stats.blocks}</span>
            <span>真实贴图方块</span><span data-testid="res-textured">{view.stats.textured}（状态映射已核对 {view.stats.stateMapped}；图集 {view.atlas?.tiles ?? 0} 格）</span>
            <span>方块条目匹配率</span><span>{fmtRate(view.stats.blockMatchHit, view.stats.blockMatchTotal)}</span>
            <span>物品条目匹配率</span><span>{fmtRate(view.stats.itemMatchHit, view.stats.itemMatchTotal)}</span>
            <span>语言条目</span><span>{view.stats.langEntries}</span>
            <span>界面贴图</span><span data-testid="res-gui">{view.stats.gui}{view.gui?.oldFormatPacks ? `（${view.gui.oldFormatPacks} 个旧格式的包：重新导入一次才有界面贴图）` : ''}</span>
            <span>物品图标</span><span data-testid="res-items">{view.stats.itemTextures ?? 0} 张物品贴图{view.stats.itemsOld ? `（${view.stats.itemsOld} 个旧格式的包：重新导入一次才有物品图标）` : ''}</span>
            <span>Mod 自动匹配</span><span data-testid="res-automatch">{view.stats.autoMatch === false ? '已关闭' : '已开启，缺少模型映射时按同名贴图或语言文件匹配'}{view.stats.matchOld ? `（${view.stats.matchOld} 个旧格式的包可重新导入）` : ''}</span>
            <span>内置原版资源</span><span data-testid="res-builtin">{view.builtin?.length ? `${view.builtin.join('、')}（Mojang 的资源，随项目内置）` : '无'}</span>
            <span>人物皮肤</span><span data-testid="res-skin">{view.skin ? '客户端 jar 里的默认皮肤' : '内置纯色（导入客户端 jar 后使用它自带的默认皮肤；以前导入过的需重新导入一次）'}</span>
          </div></details>
        )}
      </div>
    </>
  );
}

const UPLOAD_LABEL = { pending: '待导入', uploading: '上传并解析中', done: '已导入', discarded: '已自动丢弃', error: '失败', skipped: '已跳过' } as const;

function ResourceUploader({ ready, busy, instanceId, target }: { ready: boolean; busy: boolean; instanceId: string | null; target: string }) {
  const queue = useResourceUpload();
  const toast = useStore((s) => s.toast);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [fileFilter, setFileFilter] = useState<'all' | 'pending' | 'problems'>('all');
  useEffect(() => { folderInput.current?.setAttribute('webkitdirectory', ''); }, []);
  const choose = (files: FileList | null) => {
    if (!files?.length || !ready || busy || queue.pendingBatchId) return;
    const unfinished = queue.target !== null && queue.entries.some((entry) => entry.status === 'pending' || entry.status === 'error');
    if (unfinished && !confirm('替换当前未完成的导入列表？')) return;
    queue.select(Array.from(files));
    setExpanded(false);
    setFileFilter('all');
  };
  const remaining = queue.entries.filter((entry) => entry.status === 'pending' || entry.status === 'error').length;
  const completed = queue.entries.filter((entry) => entry.status === 'done').length;
  const discarded = queue.entries.filter((entry) => entry.status === 'discarded').length;
  const failed = queue.entries.filter((entry) => entry.status === 'error').length;
  const skipped = queue.entries.filter((entry) => entry.status === 'skipped').length;
  const processed = completed + discarded + failed + skipped;
  const bytes = queue.entries.filter((entry) => entry.status !== 'skipped').reduce((total, entry) => total + entry.file.size, 0);
  const active = queue.entries.find((entry) => entry.status === 'uploading');
  const prevRunning = useRef(false);
  useEffect(() => {
    if (prevRunning.current && !queue.running && discarded > 0) {
      toast('info', `有 ${discarded} 个文件不含贴图和语言文件，已自动丢弃`);
    }
    prevRunning.current = queue.running;
  }, [queue.running, discarded, toast]);
  const differentTarget = queue.target !== null && queue.targetInstanceId !== instanceId;
  const canStart = ready && (!busy || !!queue.pendingBatchId) && (!!queue.pendingBatchId || (!!remaining && !differentTarget));
  const filteredEntries = queue.entries.filter((entry) => fileFilter === 'all' || (fileFilter === 'pending' ? entry.status === 'pending' || entry.status === 'uploading' : entry.status === 'error' || entry.status === 'skipped' || entry.status === 'discarded'));
  const shown = expanded ? filteredEntries : filteredEntries.slice(0, 6);
  return <div className="resource-upload col" data-testid="resource-uploader">
    <div className="resource-dropzone" role="group" aria-label="选择资源" onDragOver={(e) => e.preventDefault()} onDrop={(e) => {
      e.preventDefault();
      if (Array.from(e.dataTransfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) { toast('info', '文件夹请使用“选择文件夹”按钮'); return; }
      choose(e.dataTransfer.files);
    }}>
      <span className="resource-drop-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
      </span>
      <div className="resource-picker-actions">
        <button className="primary" disabled={!ready || busy || !!queue.pendingBatchId} onClick={() => folderInput.current?.click()} data-testid="res-choose-folder">选择文件夹</button>
        <button disabled={!ready || busy || !!queue.pendingBatchId} onClick={() => fileInput.current?.click()} data-testid="res-choose-files">选择文件（可多选）</button>
      </div>
      <p>也可以把文件拖到这里</p>
      <span className="muted">支持 .jar / .zip / .lang / zh_cn.json / en_us.json，选择后确认导入</span>
      <input ref={fileInput} type="file" multiple accept=".jar,.zip,.lang,.json" hidden disabled={!ready || busy} aria-label="选择资源文件" data-testid="res-upload" onChange={(e) => { choose(e.target.files); e.target.value = ''; }} />
      <input ref={folderInput} type="file" multiple hidden disabled={!ready || busy} aria-label="选择资源文件夹" data-testid="res-folder-upload" onChange={(e) => { choose(e.target.files); e.target.value = ''; }} />
    </div>
    {(queue.entries.length > 0 || queue.ignored > 0) && <div className="resource-queue col" data-testid="res-upload-queue" aria-busy={queue.running}>
      <div className="resource-queue-summary" role="status" data-testid="res-upload-summary">
        <b>{queue.entries.length} 个资源文件 · {fmtMB(bytes)}</b>
        <span>已导入 {completed}{discarded > 0 ? ` · 自动丢弃 ${discarded}` : ''}{failed > 0 ? ` · 失败 ${failed}` : ''}{skipped > 0 ? ` · 跳过 ${skipped}` : ''}{queue.ignored > 0 ? ` · 忽略 ${queue.ignored} 个其他文件` : ''}</span>
      </div>
      {queue.entries.length > 0 && <progress max={queue.entries.length} value={processed} aria-label="资源导入进度" />}
      <div className="muted resource-batch-target">本批导入到：{queue.target ?? target}</div>
      <div className="resource-current" title={active?.path} aria-live="polite">{queue.applying ? '正在统一应用材质，画面即将更新…' : active ? `正在处理：${active.path}` : queue.running ? '正在准备导入，保持当前画面…' : queue.stopping ? '本批已停止，可继续导入剩余文件。' : processed > 0 ? '本轮处理已结束。' : '确认列表后开始导入。'}</div>
      {!queue.running && discarded > 0 && <div className="resource-discard-notice" role="status" data-testid="res-discard-notice">有 {discarded} 个文件不含贴图和语言文件，已自动丢弃且不会占用资源库空间。</div>}
      {queue.stopping && queue.running && !queue.applying && <div className="muted">当前文件完成后停止，其余文件可稍后继续。</div>}
      {queue.error && <div className="resource-batch-error" role="alert" data-testid="res-batch-error">{queue.error}</div>}
      {differentTarget && !queue.running && remaining > 0 && !queue.pendingBatchId && <div className="muted">请返回本批原来的材质库后继续，或清空列表重新选择。</div>}
      <div className="resource-queue-actions">
        {!queue.running && <button className="primary" disabled={!canStart} onClick={() => void queue.start(instanceId, target)} data-testid="res-start-upload">{queue.pendingBatchId ? '重试应用材质' : failed ? '重试失败及剩余文件' : completed ? '继续导入' : '开始导入'}{remaining && !queue.pendingBatchId ? `（${remaining}）` : ''}</button>}
        {queue.running && <button disabled={queue.stopping || queue.applying} onClick={queue.stop} data-testid="res-stop-upload">{queue.applying ? '正在应用材质…' : queue.stopping ? '正在停止…' : '停止后续上传'}</button>}
        <button disabled={queue.running || !!queue.pendingBatchId} onClick={queue.clear} data-testid="res-clear-upload">清空列表</button>
      </div>
      <div className="resource-queue-filters" role="group" aria-label="筛选导入文件">
        <button className={fileFilter === 'all' ? 'active' : ''} aria-pressed={fileFilter === 'all'} onClick={() => { setFileFilter('all'); setExpanded(false); }}>全部（{queue.entries.length}）</button>
        <button className={fileFilter === 'pending' ? 'active' : ''} aria-pressed={fileFilter === 'pending'} onClick={() => { setFileFilter('pending'); setExpanded(false); }}>待处理（{queue.entries.filter((e) => e.status === 'pending' || e.status === 'uploading').length}）</button>
        <button className={fileFilter === 'problems' ? 'active' : ''} aria-pressed={fileFilter === 'problems'} onClick={() => { setFileFilter('problems'); setExpanded(false); }}>有问题（{failed + skipped + discarded}）</button>
      </div>
      <ul className="resource-file-list" aria-label="导入文件列表">
        {shown.map((entry) => <li key={entry.id} className={`upload-${entry.status}`} data-testid="res-upload-entry">
          <div className="resource-file-heading"><span title={entry.path}>{entry.path}</span><span>{UPLOAD_LABEL[entry.status]}</span></div>
          {entry.message && <div className="resource-file-message">{entry.message}</div>}
        </li>)}
      </ul>
      {filteredEntries.length > 6 && <button className="small" onClick={() => setExpanded(!expanded)}>{expanded ? '收起列表' : `查看全部 ${filteredEntries.length} 个文件`}</button>}
      {queue.entries.length > 0 && filteredEntries.length === 0 && <div className="muted">当前筛选没有文件。</div>}
      {!queue.entries.length && <div className="muted">这个文件夹没有可导入的 .jar、.zip、.lang 或语言 .json 文件。</div>}
    </div>}
  </div>;
}

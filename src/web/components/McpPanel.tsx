import { useState } from 'react';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import { fmtTime } from './format';
import type { McpActivityEntry } from '../../shared/types';
import { versionSpecOf } from '../../shared/versions';
import '../styles/mcp.css';

const TOOL_LABELS: Record<string, string> = {
  observe_snapshot: '观测全局快照',
  inspect_world: '探测世界方块',
  inspect_window: '查看容器窗口',
  search_catalog: '检索目录/译名',
  move_to: 'A* 寻路移动',
  interact_world: '世界交互',
  batch_blocks: '批量放置/挖掘方块',
  drop_items: '精准投掷物品',
  operate_window: '操作窗口槽位',
  send_chat: '发送聊天/命令',
  send_plugin_message: '发送 Mod 频道数据包',
  run_task_plan: '提交自动任务',
  manage_task: '管理任务运行',
  manage_target: '管理作业目标',
  annotate_knowledge: '记录知识笔记',
  request_human_help: '请求人类协助',
};

const CAT_LABELS: Record<McpActivityEntry['category'], string> = {
  read: '只读感知',
  write: '世界/容器写操作',
  task: '任务协同',
  collab: '人机协作',
};

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function McpPanel() {
  const server = useStore((s) => s.server);
  const mcpInfo = useStore((s) => s.mcpInfo);
  const wsStatus = useStore((s) => s.wsStatus);
  const inst = useStore((s) => (s.selected ? s.instances[s.selected] : null));
  const mcp = useStore((s) => (s.selected ? s.mcpState[s.selected] : undefined));
  const toast = useStore((s) => s.toast);

  const [tab, setTab] = useState<'http' | 'stdio' | 'prompt'>('http');
  const [filter, setFilter] = useState<'all' | 'writes' | 'errors'>('all');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:25555';
  const httpUrl = `${origin}${mcpInfo?.endpointPath ?? '/api/mcp'}`;
  const requiresToken = !!mcpInfo?.requiresToken;
  const activeSessions = mcpInfo?.activeSessions ?? mcp?.activeSessions ?? 0;

  const httpConfigJson = JSON.stringify(
    {
      mcpServers: {
        'new-web-mc': {
          type: 'http',
          url: httpUrl,
          ...(requiresToken ? { headers: { Authorization: 'Bearer <你的 MC_ACCESS_TOKEN>' } } : {}),
        },
      },
    },
    null,
    2,
  );

  const stdioScript = mcpInfo?.stdioScript ?? 'scripts/mcp-stdio.mjs';
  const logDir = mcpInfo?.logDir ?? 'logs';
  const stdioConfigJson = JSON.stringify(
    {
      mcpServers: {
        'new-web-mc': {
          command: 'node',
          args: [stdioScript],
          env: {
            MC_LOG_DIR: logDir,
            ...(requiresToken
              ? {
                  MC_MCP_URL: httpUrl,
                  MC_ACCESS_TOKEN: '<你的 MC_ACCESS_TOKEN>',
                }
              : {}),
          },
        },
      },
    },
    null,
    2,
  );

  const ver = inst ? versionSpecOf(inst.config.mcVersion) : null;
  const promptText = inst
    ? [
        `请通过 MCP 工具协同控制我的 Minecraft 实例：`,
        `- 实例名称：${inst.config.name}`,
        `- instanceId：${inst.id}`,
        `- 版本与加载器：${ver?.label ?? inst.config.mcVersion ?? '1.12.2'} (${inst.config.adapter === 'forge' ? 'Forge' : '原版'})`,
        `- 服务器：${inst.config.host}:${inst.config.port}`,
        `请先调用 observe_snapshot(instanceId="${inst.id}") 确认状态，再用 inspect_world / inspect_window 观察周围环境；遇到私有 Mod 界面或不确定风险时，调用 request_human_help 向网页端发起审批。`,
      ].join('\n')
    : `请先在网页端创建或选择一个 Minecraft 实例，再通过 MCP 读取 mc://instances 获取 instanceId。`;

  const previewText = tab === 'http' ? httpConfigJson : tab === 'stdio' ? stdioConfigJson : promptText;

  const doCopy = async (key: string, label: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      toast('info', `已复制${label}`);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } else {
      toast('error', '浏览器拒绝写入剪贴板，请直接选中下方文本复制');
    }
  };

  const lockAi = () => {
    if (!inst) return;
    ws.req({ type: 'mcp.lock', instanceId: inst.id, detail: '已在 MCP 面板暂停 AI 写操作' })
      .then(() => toast('info', '已暂停 AI 写操作（只读观测不受影响）'))
      .catch((e) => toast('error', e.message));
  };

  const unlockAi = () => {
    if (!inst) return;
    ws.req({ type: 'mcp.unlock', instanceId: inst.id })
      .then(() => toast('info', '已恢复 AI 写操作权限'))
      .catch((e) => toast('error', e.message));
  };

  const toggleResync = (allow: boolean) => {
    if (!inst) return;
    const prev = inst.config.allowResyncClick;
    useStore.setState((s) => {
      const cur = s.instances[inst.id];
      if (!cur) return s;
      return { instances: { ...s.instances, [inst.id]: { ...cur, config: { ...cur.config, allowResyncClick: allow } } } };
    });
    ws.req({ type: 'mcp.resync.set', instanceId: inst.id, allowResyncClick: allow })
      .then(() => toast('info', allow ? '已开启 -999 点击重同步' : '已关闭 -999 点击重同步（将降级为重开容器同步）'))
      .catch((e) => {
        useStore.setState((s) => {
          const cur = s.instances[inst.id];
          if (!cur) return s;
          return { instances: { ...s.instances, [inst.id]: { ...cur, config: { ...cur.config, allowResyncClick: prev } } } };
        });
        toast('error', e.message);
      });
  };

  const closeAllSessions = () => {
    ws.req({ type: 'mcp.sessions.close' })
      .then(() => toast('info', '已断开全部外部 MCP 会话'))
      .catch((e) => toast('error', e.message));
  };

  const clearActivity = () => {
    if (!inst) return;
    ws.req({ type: 'mcp.activity.clear', instanceId: inst.id }).catch((e) => toast('error', e.message));
  };

  const respondHelp = (helpId: string, decision: 'approve' | 'deny' | 'done') => {
    if (!inst) return;
    ws.req({ type: 'mcp.help.respond', instanceId: inst.id, helpId, decision }).catch((e) => toast('error', e.message));
  };

  const allActions = [...(mcp?.recentActions ?? [])].reverse();
  const visibleActions = allActions.filter((a) => {
    if (filter === 'writes') return a.category === 'write' || a.category === 'task';
    if (filter === 'errors') return a.status === 'error';
    return true;
  });

  const allowResync = inst?.config.allowResyncClick !== false;
  const errCount = allActions.filter((a) => a.status === 'error').length;

  return (
    <div className="col mcp-page" data-testid="mcp-panel">
      <div className="page-head">
        <div>
          <h2>AI / MCP 协同监控台</h2>
          <div className="page-sub">实时观测外部 AI 的游戏动作流、审批人工协作请求、管理写权限与一键接入配置。</div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          {activeSessions > 0 && (
            <button className="danger small" disabled={wsStatus !== 'open'} onClick={closeAllSessions} data-testid="mcp-sessions-close">
              断开全部外部会话
            </button>
          )}
        </div>
      </div>

      {/* KPI Health Strip */}
      <div className="mcp-kpi-strip">
        <div className="mcp-kpi-tile">
          <span className="k">外部 MCP 会话</span>
          <span className="v" data-testid="mcp-session-count">
            <span className={`dot ${activeSessions > 0 ? 'ready' : ''}`} />
            {activeSessions} 个活跃连接
          </span>
          <span className="sub">{server?.mode === 'demo' ? '演示模式' : 'Streamable HTTP / stdio'}</span>
        </div>
        <div className="mcp-kpi-tile">
          <span className="k">实例 AI 权限</span>
          <span className="v">
            {inst ? (
              <span className={`badge ${mcp?.locked ? 'mcp-locked' : mcp?.activeTool ? 'mcp-active' : 's-ready'}`} data-testid="mcp-panel-status">
                {mcp?.locked ? 'AI 已锁定' : mcp?.activeTool ? `AI 执行中：${mcp.activeTool}` : 'AI 待命就绪'}
              </span>
            ) : <span className="muted">未选择实例</span>}
          </span>
          <span className="sub">{mcp?.locked && mcp.lockDetail ? mcp.lockDetail : '人工接管 / 急停优先于 AI'}</span>
        </div>
        <div className="mcp-kpi-tile">
          <span className="k">近期动作统计</span>
          <span className="v">{allActions.length} 条记录</span>
          <span className="sub">{errCount > 0 ? `含 ${errCount} 次失败调用` : (mcp?.pendingHelp.length ?? 0) > 0 ? `${mcp!.pendingHelp.length} 项待你确认` : '调用状态正常'}</span>
        </div>
        <div className="mcp-kpi-tile">
          <span className="k">鉴权模式</span>
          <span className="v">
            <span className={`badge ${requiresToken ? 's-waiting' : 's-ready'}`}>
              {requiresToken ? 'Bearer 令牌保护' : '本机免令牌'}
            </span>
          </span>
          <span className="sub" title={httpUrl}>{httpUrl}</span>
        </div>
      </div>

      <div className="mcp-grid">
        {/* Primary Column: Pending Human-Help Cards + Live Activity Timeline */}
        <div className="mcp-col-main">
          {(mcp?.pendingHelp.length ?? 0) > 0 && (
            <section className="card col mcp-card" style={{ borderColor: 'color-mix(in srgb, var(--warn) 45%, var(--card-line))' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>待处理人工协作 ({mcp!.pendingHelp.length})</h3>
                <span className="badge s-waiting">需要确认</span>
              </div>
              <div className="col" style={{ gap: 8 }}>
                {mcp!.pendingHelp.map((h) => (
                  <div key={h.id} className="mcp-help-card" data-testid="mcp-panel-help-card">
                    <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                      <strong style={{ fontSize: 12.5 }}>{h.title}</strong>
                      <span className="badge s-waiting">{h.kind}</span>
                    </div>
                    <p className="muted" style={{ margin: 0, fontSize: 12 }}>{h.detail}</p>
                    <div className="mcp-help-actions">
                      <button className="primary small" disabled={wsStatus !== 'open'} onClick={() => respondHelp(h.id, 'approve')}>批准</button>
                      <button className="small" disabled={wsStatus !== 'open'} onClick={() => respondHelp(h.id, 'done')}>我已处理</button>
                      <button className="danger small" disabled={wsStatus !== 'open'} onClick={() => respondHelp(h.id, 'deny')}>拒绝</button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="card col mcp-card">
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div className="row" style={{ gap: 8 }}>
                <h3 style={{ margin: 0 }}>AI 实时操作流</h3>
                <span className="badge">{visibleActions.length} / {allActions.length}</span>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <div className="seg">
                  <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>全部</button>
                  <button className={filter === 'writes' ? 'active' : ''} onClick={() => setFilter('writes')}>仅操控/任务</button>
                  <button className={filter === 'errors' ? 'active' : ''} onClick={() => setFilter('errors')}>仅失败</button>
                </div>
                <button className="small" disabled={!allActions.length || wsStatus !== 'open'} onClick={clearActivity} data-testid="mcp-activity-clear">
                  清空记录
                </button>
              </div>
            </div>

            <div className="mcp-activity-list" data-testid="mcp-activity-list">
              {visibleActions.length > 0 ? visibleActions.map((a) => (
                <div key={a.id} className={`mcp-act-row ${a.status}`} data-testid="mcp-activity-row">
                  <span className="mono muted mcp-act-time">{fmtTime(a.t)}</span>
                  <span className={`badge mcp-cat-${a.category}`}>{CAT_LABELS[a.category]}</span>
                  <div className="mcp-act-main">
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <strong>{TOOL_LABELS[a.tool] ?? a.tool}</strong>
                      <span className="mono muted" style={{ fontSize: 11.5 }}>{a.tool}</span>
                      {a.argsSummary && <span className="mcp-act-args">{a.argsSummary}</span>}
                    </div>
                    {a.resultSummary && (
                      <div className={`mcp-act-res ${a.status === 'error' ? 'err' : 'muted'}`}>{a.resultSummary}</div>
                    )}
                  </div>
                  <span className={`badge s-${a.status === 'running' ? 'running' : a.status === 'ok' ? 'done' : 'error'}`}>
                    {a.status === 'running' ? '执行中' : a.status === 'ok' ? `${a.durationMs ?? 0}ms` : '失败'}
                  </span>
                </div>
              )) : (
                <div className="muted mcp-empty">
                  {allActions.length ? '当前筛选条件下没有记录。' : '还没有 AI 动作记录。将右侧 MCP 配置填入你的 AI 客户端并开始对话后，AI 的每次观察、寻路、挖放方块、开箱与数据包操作都会实时显示在这里。'}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Side Column: Permissions + Quick Connect Config */}
        <div className="mcp-col-side">
          <section className="card col mcp-card">
            <h3 style={{ margin: 0 }}>控制权限与兼容开关</h3>
            {inst ? (
              <>
                <div className="kv" style={{ gridTemplateColumns: '92px minmax(0, 1fr)' }}>
                  <span>当前实例</span>
                  <span className="row" style={{ gap: 6 }}>
                    <b>{inst.config.name}</b>
                    <span className="mono muted" style={{ fontSize: 11.5 }}>{inst.id}</span>
                    <button className="small" onClick={() => void doCopy('inst-id', '实例 ID', inst.id)} data-testid="mcp-copy-instance-id">
                      {copiedKey === 'inst-id' ? '已复制 ✓' : '复制 ID'}
                    </button>
                  </span>
                  <span>仲裁优先级</span>
                  <span className="muted" style={{ fontSize: 12 }}>人类接管 / 急停 &gt; 自动任务 &gt; MCP 直操</span>
                </div>

                <div className="row" style={{ gap: 8 }}>
                  {mcp?.locked ? (
                    <button
                      className="primary small"
                      disabled={wsStatus !== 'open' || !!inst.controlOwner}
                      title={inst.controlOwner ? '请先在顶栏释放手动控制权' : undefined}
                      onClick={unlockAi}
                      data-testid="mcp-panel-unlock"
                    >
                      解除 AI 锁定
                    </button>
                  ) : (
                    <button
                      className="danger small"
                      disabled={wsStatus !== 'open'}
                      onClick={lockAi}
                      data-testid="mcp-lock"
                    >
                      暂停 AI 写操作
                    </button>
                  )}
                </div>

                <label className="mcp-toggle" title="部分 Mod 服（如自定义容器）会踢出 -999 重同步点击，关闭后将自动降级为重开容器同步">
                  <input
                    type="checkbox"
                    checked={allowResync}
                    disabled={wsStatus !== 'open'}
                    onChange={(e) => toggleResync(e.target.checked)}
                    data-testid="mcp-allow-resync"
                  />
                  <span>允许 `-999` 容器点击重同步（Mod 服踢人时关闭）</span>
                </label>
              </>
            ) : (
              <div className="muted" style={{ fontSize: 12.5 }}>请先创建或选择一个 Minecraft 实例。</div>
            )}
          </section>

          <section className="card col mcp-card">
            <div>
              <h3 style={{ margin: 0 }}>客户端一键接入</h3>
              <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                {requiresToken ? '安全起见，配置模板不回显真实令牌，请填入 .env 中的 MC_ACCESS_TOKEN。' : '支持原生 HTTP（Cursor/Claude/Cherry Studio/Codex）或 stdio 桥接。'}
              </div>
            </div>

            <div className="mcp-copy-bar">
              <button className="primary small" onClick={() => void doCopy('http-json', 'Streamable HTTP 配置 JSON', httpConfigJson)} data-testid="mcp-copy-http-json">
                {copiedKey === 'http-json' ? '已复制 HTTP JSON ✓' : '复制 HTTP JSON'}
              </button>
              <button className="small" onClick={() => void doCopy('stdio-json', 'stdio 桥接配置 JSON', stdioConfigJson)} data-testid="mcp-copy-stdio-json">
                {copiedKey === 'stdio-json' ? '已复制 stdio JSON ✓' : '复制 stdio JSON'}
              </button>
              <button className="small" onClick={() => void doCopy('url', 'HTTP 端点 URL', httpUrl)} data-testid="mcp-copy-url">
                {copiedKey === 'url' ? '已复制 URL ✓' : '复制地址'}
              </button>
              <button className="small" onClick={() => void doCopy('prompt', 'AI 开场指令（含当前实例信息）', promptText)} data-testid="mcp-copy-prompt">
                {copiedKey === 'prompt' ? '已复制指令 ✓' : '复制开场指令'}
              </button>
            </div>

            <div className="seg">
              <button className={tab === 'http' ? 'active' : ''} onClick={() => setTab('http')} data-testid="mcp-tab-http">Streamable HTTP</button>
              <button className={tab === 'stdio' ? 'active' : ''} onClick={() => setTab('stdio')} data-testid="mcp-tab-stdio">stdio 桥接</button>
              <button className={tab === 'prompt' ? 'active' : ''} onClick={() => setTab('prompt')} data-testid="mcp-tab-prompt">AI 开场指令</button>
            </div>
            <pre className="mcp-code" data-testid="mcp-config-preview">{previewText}</pre>
          </section>
        </div>
      </div>
    </div>
  );
}

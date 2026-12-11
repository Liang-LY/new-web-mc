// Vanilla-like chat: messages bottom-left (fade after 10 s while closed), T opens the input, "/" opens it with "/".
// Enter sends (message or command, as this player), Esc closes, Up/Down = own history, Tab = server completion.
// The server does not confirm chat: a sent line is marked "已发送"; what the server answers arrives as chat.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import type { ChatLine, ChatSeg, InstanceSummary } from '../../shared/types';
import { isSensitiveChatCommand } from '../../shared/chat-privacy';

const VISIBLE_MS = 10_000; // vanilla: 200 ticks, fading during the last second
const history: string[] = []; // own sent messages (this tab), newest last

function segStyle(s: ChatSeg): CSSProperties {
  const deco = [s.u ? 'underline' : '', s.s ? 'line-through' : ''].filter(Boolean).join(' ');
  return { color: s.c, fontWeight: s.b ? 700 : undefined, fontStyle: s.i ? 'italic' : undefined, textDecoration: deco || undefined, filter: s.o ? 'blur(3px)' : undefined };
}
export function ChatSegs({ segs }: { segs: ChatSeg[] }) {
  return <>{segs.map((s, i) => <span key={i} style={segStyle(s)}>{s.t}</span>)}</>;
}
function Line({ l, opacity }: { l: ChatLine; opacity: number }) {
  return (
    <div className={`chat-line chat-${l.kind}`} style={{ opacity }} data-testid="chat-line" data-kind={l.kind}>
      {l.kind === 'sent' ? <><span className="chat-sent-mark">» </span>{l.text}<span className="chat-sent-note">（已发送）</span></> : <ChatSegs segs={l.segs} />}
    </div>
  );
}

export function canChat(inst: InstanceSummary | undefined) {
  return !!inst && (inst.conn === 'ready' || (inst.conn === 'loading' && !!inst.player))
    && (!inst.controlOwner || inst.controlOwner === ws.clientId);
}

export function openChat(prefill = '') {
  const s = useStore.getState();
  if (!s.selected || s.wsStatus !== 'open' || !canChat(s.instances[s.selected])) return;
  useStore.setState({ chatOpen: { prefill }, invOpen: false, pick: null });
  document.exitPointerLock?.();
}

export function ChatOverlay({ inline }: { inline: boolean }) {
  const chat = useStore((s) => s.chat);
  const open = useStore((s) => s.chatOpen);
  const enabled = useStore((s) => s.wsStatus === 'open' && !!s.selected && canChat(s.instances[s.selected]));
  const showHistory = inline || !!open;
  const [, tick] = useState(0);
  // re-render while messages are fading out
  useEffect(() => {
    const last = chat[chat.length - 1];
    if (showHistory || !last || Date.now() - last.t > VISIBLE_MS) return;
    const t = setInterval(() => tick((x) => x + 1), 250);
    const expire = setTimeout(() => { clearInterval(t); tick((x) => x + 1); }, last.t + VISIBLE_MS - Date.now() + 5);
    return () => { clearInterval(t); clearTimeout(expire); };
  }, [chat, showHistory]);
  const now = Date.now();
  const shown = showHistory ? chat : chat.filter((l) => now - l.t < VISIBLE_MS).slice(-10);
  return (
    <div className={`chat ${inline ? 'console-chat' : open ? 'open' : ''}`} data-testid="chat">
      {inline && (
        <div className="console-chat-heading">
          <div className="row" style={{ gap: 8 }}>
            <span className={`dot ${enabled ? 'ready' : ''}`} />
            <h2>服务器聊天</h2>
            <span className="muted" style={{ fontSize: 11.5 }}>{enabled ? '实时通道 · 支持 / 命令' : '未就绪'}</span>
          </div>
          <button className="small" disabled={!enabled} onClick={() => openChat()} data-testid="chat-toggle">输入 (T)</button>
        </div>
      )}
      {inline && !shown.length && <div className="console-chat-empty muted">{enabled ? '暂无消息' : '进入服务器后可在此聊天和输入命令'}</div>}
      <ChatLog lines={shown} open={showHistory} now={now} />
      <ChatInput open={open} inline={inline} enabled={enabled} />
    </div>
  );
}

function ChatLog({ lines, open, now }: { lines: ChatLine[]; open: boolean; now: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [unread, setUnread] = useState(false);
  const lastId = lines.at(-1)?.id;
  useEffect(() => {
    following.current = true;
    setUnread(false);
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!open || following.current) el.scrollTop = el.scrollHeight;
    else setUnread(true);
  }, [lastId, open]);
  if (!lines.length) return null;
  return (
    <><div className="chat-log" ref={ref} data-testid="chat-log" onScroll={() => {
      const el = ref.current;
      if (!el) return;
      following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 24;
      if (following.current) setUnread(false);
    }}>
      {lines.map((l) => <Line key={l.id} l={l} opacity={open ? 1 : Math.max(0, Math.min(1, (VISIBLE_MS - (now - l.t)) / 1000))} />)}
    </div>{open && unread && <button className="chat-latest small" data-testid="chat-latest" onClick={() => {
      following.current = true;
      setUnread(false);
      const el = ref.current;
      if (el) el.scrollTop = el.scrollHeight;
    }}>有新消息 · 回到最新 ↓</button>}</>
  );
}

function ChatInput({ open, inline, enabled }: { open: { prefill: string } | null; inline: boolean; enabled: boolean }) {
  const selected = useStore((s) => s.selected);
  const toast = useStore((s) => s.toast);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [hist, setHist] = useState<number | null>(null);
  const draft = useRef('');
  const tab = useRef<{ base: string; start: number; matches: string[]; i: number; applied: string } | null>(null);
  const [matches, setMatches] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    if (open.prefill) setText((previous) => previous || open.prefill);
    input.current?.focus();
  }, [open]);
  const close = (relock: boolean) => {
    if (useStore.getState().selected !== selected) return;
    useStore.setState({ chatOpen: null });
    input.current?.blur();
    // back to the game like vanilla (a key press allows the pointer lock); only for the controlling page
    const s = useStore.getState();
    const inst = s.selected ? s.instances[s.selected] : null;
    if (relock && s.worldView && inst?.controlOwner === ws.clientId && s.camMode !== 'free') {
      const c = document.querySelector('[data-testid="world-canvas"]') as HTMLCanvasElement | null;
      const r = c?.requestPointerLock?.() as unknown as Promise<void> | undefined;
      if (r && typeof r.catch === 'function') r.catch(() => {});
    }
  };
  const send = async () => {
    const t = text.trim();
    if (!t) { close(true); return; }
    if (!selected || !enabled || sending) return;
    setSending(true);
    try {
      await ws.req({ type: 'chat.send', instanceId: selected, text: t });
      if (!isSensitiveChatCommand(t) && history[history.length - 1] !== t) history.push(t);
      if (history.length > 100) history.shift();
      setText(''); setHist(null); setMatches([]); tab.current = null;
      close(true);
    } catch (e) { toast('error', `发送失败：${(e as Error).message}`); } finally { setSending(false); }
  };
  const complete = async () => {
    if (!selected || !enabled) return;
    const cur = tab.current;
    if (cur && cur.applied === text && cur.matches.length > 1) {
      // Tab again: next match (vanilla cycles through the list)
      const i = (cur.i + 1) % cur.matches.length;
      const v = cur.base.slice(0, cur.start) + cur.matches[i];
      tab.current = { ...cur, i, applied: v };
      setText(v);
      return;
    }
    try {
      const r = (await ws.req({ type: 'chat.complete', instanceId: selected, text })) as { matches: string[] };
      const ms = r.matches;
      setMatches(ms.slice(0, 30));
      if (!ms.length) { tab.current = null; return; }
      const start = text.lastIndexOf(' ') + 1;
      const v = text.slice(0, start) + ms[0];
      tab.current = { base: text, start, matches: ms, i: 0, applied: v };
      setText(v);
    } catch (e) { toast('warn', `补全：${(e as Error).message}`); }
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    // IME uses Enter/arrow keys to confirm and select Chinese candidates.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); void send(); }
    else if (e.key === 'Escape') { e.preventDefault(); setText(''); setHist(null); setMatches([]); tab.current = null; close(false); }
    else if (e.key === 'Tab') { e.preventDefault(); void complete(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (!history.length) return;
      if (hist === null) draft.current = text;
      let i = hist === null ? history.length : hist;
      i = e.key === 'ArrowUp' ? Math.max(0, i - 1) : i + 1;
      if (i >= history.length) { setHist(null); setText(draft.current); } else { setHist(i); setText(history[i]!); }
      tab.current = null;
      setMatches([]);
    }
  };
  return (
    <div className="chat-editor" hidden={!inline && !open}>
      {matches.length > 1 && <div className="chat-matches" data-testid="chat-matches">{matches.join('  ')}</div>}
      <div className="chat-compose"><input ref={input} className="chat-input" data-testid="chat-input" value={text} maxLength={256} disabled={!enabled || sending}
        aria-label="聊天消息或命令"
        placeholder="输入消息，/ 开头是命令；Enter 发送，Esc 关闭，Tab 补全，↑↓ 历史"
        onChange={(e) => { setText(e.target.value); setHist(null); tab.current = null; setMatches([]); }} onKeyDown={onKey} />
        <button className="small" disabled={!enabled || sending || !text.trim()} onClick={() => void send()} data-testid="chat-send">{sending ? '发送中…' : '发送'}</button>
        {!inline && <button className="small" onClick={() => close(false)} aria-label="关闭聊天" title="关闭聊天 (Esc)">关闭</button>}
      </div>
    </div>
  );
}

/** action bar (chat position 2): centred above the hotbar and status bars, fades after ~3 s like vanilla */
export function ActionBar() {
  const a = useStore((s) => s.actionBar);
  const [, tick] = useState(0);
  useEffect(() => { if (!a) return; const t = setInterval(() => tick((x) => x + 1), 200); const s = setTimeout(() => clearInterval(t), 3500); return () => { clearInterval(t); clearTimeout(s); }; }, [a]);
  if (!a) return null;
  const age = Date.now() - a.at;
  if (age > 3500) return null;
  return <div className="actionbar" data-testid="actionbar" style={{ opacity: Math.min(1, (3500 - age) / 500) }}><ChatSegs segs={a.segs} /></div>;
}

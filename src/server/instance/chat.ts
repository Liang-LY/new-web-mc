import type { ChatSeg } from '../../shared/types.js';

// Minimal JSON text-component flattening for window titles and kick reasons (1.12.2). Only vanilla keys a
// server commonly sends without text are translated; unknown keys are shown as-is (never invented).
const ZH: Record<string, string> = {
  'container.chest': '箱子',
  'container.chestDouble': '大型箱子',
  'container.enderchest': '末影箱',
  'container.shulkerBox': '潜影盒',
  'container.furnace': '熔炉',
  'container.hopper': '漏斗',
  'container.dispenser': '发射器',
  'container.dropper': '投掷器',
  'container.brewing': '酿造台',
  'container.enchant': '附魔台',
  'container.crafting': '合成',
  'container.repair': '铁砧',
  'container.beacon': '信标',
  'container.inventory': '背包',
  'multiplayer.disconnect.kicked': '被管理员踢出',
  'multiplayer.disconnect.server_shutdown': '服务器已关闭',
  'multiplayer.disconnect.idling': '长时间未操作被断开',
  'multiplayer.disconnect.duplicate_login': '同名账号在别处登录',
  'multiplayer.disconnect.flying': '服务器判定为飞行被踢出',
  'multiplayer.disconnect.invalid_player_movement': '移动数据被服务器判定无效',
  'disconnect.timeout': '连接超时',
  'disconnect.spam': '发送消息过快被踢出',
};

/** vanilla 1.12.2 chat formats (en_us.lang), so chat reads as players see it and "<Name> text" patterns match */
const FMT: Record<string, string> = {
  'chat.type.text': '<%s> %s',
  'chat.type.announcement': '[%s] %s',
  'chat.type.emote': '* %s %s',
  'chat.type.admin': '[%s: %s]',
  'commands.message.display.incoming': '%s whispers to you: %s',
  'commands.message.display.outgoing': 'You whisper to %s: %s',
  'chat.type.advancement.task': '%s 取得了进度 %s',
  'chat.type.advancement.goal': '%s 达成了目标 %s',
  'chat.type.advancement.challenge': '%s 完成了挑战 %s',
  'multiplayer.player.joined': '%s 加入了游戏',
  'multiplayer.player.left': '%s 退出了游戏',
};

/** "%s" / "%1$s" substitution like java.util.Formatter for the few formats above */
function format(fmt: string, args: string[]): string {
  let i = 0;
  return fmt.replace(/%(?:(\d+)\$)?s/g, (_m, n?: string) => args[n ? Number(n) - 1 : i++] ?? '');
}

export function translateKey(key: string, args: string[] = []): string {
  const f = FMT[key];
  if (f) return format(f, args);
  const t = ZH[key];
  if (!t) return args.length ? `${key}(${args.join(', ')})` : key;
  return t;
}

export function chatText(input: unknown): string {
  let j: unknown = input;
  if (typeof input === 'string') {
    try { j = JSON.parse(input); } catch { return input; }
  }
  const walk = (n: any): string => {
    if (n === null || n === undefined) return '';
    if (typeof n === 'string' || typeof n === 'number') return String(n);
    if (Array.isArray(n)) return n.map(walk).join('');
    let s = typeof n.text === 'string' ? n.text : '';
    if (typeof n.translate === 'string') s += translateKey(n.translate, Array.isArray(n.with) ? n.with.map(walk) : []);
    if (Array.isArray(n.extra)) s += n.extra.map(walk).join('');
    return s;
  };
  return walk(j);
}

// ------------------------------------------------------------------ styled chat (vanilla colours/format)

/** vanilla 1.12 colour names (JSON "color") and legacy § codes -> CSS colours (TextFormatting) */
const COLORS: Record<string, string> = {
  black: '#000000', dark_blue: '#0000AA', dark_green: '#00AA00', dark_aqua: '#00AAAA', dark_red: '#AA0000', dark_purple: '#AA00AA',
  gold: '#FFAA00', gray: '#AAAAAA', dark_gray: '#555555', blue: '#5555FF', green: '#55FF55', aqua: '#55FFFF', red: '#FF5555',
  light_purple: '#FF55FF', yellow: '#FFFF55', white: '#FFFFFF',
};
const CODE_COLOR = 'black dark_blue dark_green dark_aqua dark_red dark_purple gold gray dark_gray blue green aqua red light_purple yellow white'.split(' ');
type Style = Omit<ChatSeg, 't'>;
const MAX_SEGS = 120;

/** "§aGreen §lbold" inside a text value -> segments (a colour code resets bold/italic/..., like the vanilla renderer) */
function legacy(text: string, base: Style, out: ChatSeg[]) {
  let st: Style = { ...base };
  let buf = '';
  const flush = () => { if (buf && out.length < MAX_SEGS) out.push({ t: buf, ...st }); buf = ''; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\u00a7' && i + 1 < text.length) {
      const code = text[i + 1]!.toLowerCase();
      i++;
      const n = '0123456789abcdef'.indexOf(code);
      flush();
      if (n >= 0) st = { c: COLORS[CODE_COLOR[n]!] };
      else if (code === 'l') st = { ...st, b: 1 };
      else if (code === 'o') st = { ...st, i: 1 };
      else if (code === 'n') st = { ...st, u: 1 };
      else if (code === 'm') st = { ...st, s: 1 };
      else if (code === 'k') st = { ...st, o: 1 };
      else if (code === 'r') st = { ...base };
      continue;
    }
    buf += ch;
  }
  flush();
}

/** JSON text component (or plain/legacy string) -> styled segments; text is the same as chatText() */
/** translation from the instance's imported language files (resource list); undefined = not present */
export type LangLookup = ((key: string) => string | undefined) | null | undefined;
const CJK = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
/** format for a translate key: our fixed chat formats, then an imported Chinese text, the built-in Chinese table,
 *  any imported text (e.g. en_us from the client jar), else none (the key is shown with its arguments) */
function formatFor(key: string, lang: LangLookup): string | undefined {
  const f = FMT[key];
  if (f) return f;
  const imp = lang?.(key);
  if (imp !== undefined && CJK.test(imp)) return imp;
  return ZH[key] ?? imp;
}

export function chatSegments(input: unknown, lang?: LangLookup): ChatSeg[] {
  let j: unknown = input;
  if (typeof input === 'string') {
    try { j = JSON.parse(input); } catch { j = input; }
  }
  const out: ChatSeg[] = [];
  const walk = (n: any, inh: Style) => {
    if (out.length >= MAX_SEGS || n === null || n === undefined) return;
    if (typeof n === 'string' || typeof n === 'number') { legacy(String(n), inh, out); return; }
    if (Array.isArray(n)) { for (const x of n) walk(x, inh); return; }
    if (typeof n !== 'object') return;
    const st: Style = { ...inh };
    if (typeof n.color === 'string') { const c = COLORS[n.color]; if (c) st.c = c; else if (n.color === 'reset') delete st.c; }
    for (const [k, f] of [['bold', 'b'], ['italic', 'i'], ['underlined', 'u'], ['strikethrough', 's'], ['obfuscated', 'o']] as const) {
      if (n[k] === true) st[f] = 1; else if (n[k] === false) delete st[f];
    }
    if (typeof n.text === 'string') legacy(n.text, st, out);
    if (typeof n.translate === 'string') {
      // arguments keep their own style; the format text around them uses this component's style
      const args: ChatSeg[][] = Array.isArray(n.with) ? n.with.map((a: unknown) => { const o: ChatSeg[] = []; const save = out.length; walk(a, st); o.push(...out.splice(save)); return o; }) : [];
      const fmt = formatFor(n.translate, lang);
      if (!fmt) { legacy(args.length ? `${n.translate}(` : n.translate, st, out); args.forEach((a, i) => { if (i) legacy(', ', st, out); out.push(...a); }); if (args.length) legacy(')', st, out); }
      else {
        let i = 0, last = 0;
        // like TextComponentTranslation: %s, %1$s and %% (%d is not substituted by the vanilla client either)
        const re = /%(?:(\d+)\$)?s|%%/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(fmt))) {
          legacy(fmt.slice(last, m.index), st, out);
          if (m[0] === '%%') legacy('%', st, out);
          else out.push(...(args[m[1] ? Number(m[1]) - 1 : i++] ?? []));
          last = m.index + m[0].length;
        }
        legacy(fmt.slice(last), st, out);
      }
    }
    if (Array.isArray(n.extra)) for (const x of n.extra) walk(x, st);
  };
  walk(j, {});
  return out.slice(0, MAX_SEGS).filter((s) => s.t);
}

/** plain text of segments (legacy § codes removed) */
export const segText = (segs: ChatSeg[]) => segs.map((s) => s.t).join('');

/**
 * Extensible UI Skin Plugin System.
 *
 * The built-in Obsidian Dark theme ("now") lives in `app.css` `:root`.
 * Future skins (e.g. Light, Minecraft GUI, Glass, High-Contrast) can register cleanly via
 * `registerSkin(...)` or `window.__mcSkins.register(...)`, overriding semantic CSS design tokens
 * without touching component logic or layout geometry.
 */

export type SkinTokenKey =
  | '--bg'
  | '--panel'
  | '--panel2'
  | '--surface-3'
  | '--canvas-bg'
  | '--canvas-dot'
  | '--line'
  | '--line-strong'
  | '--text'
  | '--text-2'
  | '--muted'
  | '--accent'
  | '--accent-hover'
  | '--accent-glacier'
  | '--accent-soft'
  | '--accent-text'
  | '--ok'
  | '--ok-soft'
  | '--warn'
  | '--warn-soft'
  | '--err'
  | '--err-soft'
  | '--info'
  | '--info-soft'
  | '--pending'
  | '--pending-soft'
  | '--radius'
  | '--radius-lg'
  | '--topbar-bg'
  | '--nav-bg'
  | '--side-bg'
  | '--card-bg'
  | '--card-line'
  | '--card-shadow'
  | '--active-bg'
  | '--tab-sel-bg'
  | '--input-bg'
  | '--code-bg'
  | '--list-bg'
  | '--btn-bg'
  | '--btn-hover'
  | '--btn-line'
  | '--btn-text'
  | '--btn-shadow'
  | '--modal-bg'
  | '--toast-bg'
  | '--overlay-bg'
  | '--pick-bg'
  | '--hud-bg'
  | '--hud-line'
  | '--hud-text'
  | '--hud-muted'
  | '--hud-shadow'
  | '--hud-blur'
  | '--aim-bg'
  | '--aim-border'
  | '--chat-bg'
  | '--hb-bg'
  | '--hb-border'
  | '--hb-radius'
  | '--slot-bg'
  | '--slot-border-color'
  | '--slot-radius'
  | '--slot-shadow'
  | '--slot-sel'
  | '--slot-sel-glow'
  | '--slot-idx'
  | '--inv-bg'
  | '--inv-text'
  | '--inv-title'
  | '--inv-note'
  | '--inv-border-w'
  | '--inv-border-color'
  | '--inv-radius'
  | '--inv-shadow'
  | '--inv-blur'
  | '--ctab-bg'
  | '--ctab-border'
  | '--machine-bg'
  | `--${string}`;

export type SkinTokens = Partial<Record<SkinTokenKey, string>>;

export interface SkinDefinition {
  /** Stable identifier matched against /^[a-z0-9][a-z0-9_-]{0,31}$/. */
  id: string;
  name: string;
  desc: string;
  appearance: 'dark' | 'light';
  author?: string;
  version?: string;
  builtin?: boolean;
  /** Preview swatch colours shown in Settings -> Display. */
  preview: { bg: string; panel: string; accent: string };
  /** Semantic CSS variable overrides applied under html[data-skin="<id>"]. */
  tokens?: SkinTokens;
  /** Optional scoped CSS rules injected dynamically when the skin is active. */
  customCss?: string;
}

export const DEFAULT_SKIN_ID = 'now';

export const DEFAULT_SKIN: SkinDefinition = {
  id: DEFAULT_SKIN_ID,
  name: '曜石极简',
  desc: 'Linear 风格曜石暗色主主题：深邃炭黑层次、靛蓝冰川微光、悬浮毛玻璃 HUD 与现代暗色背包容器。',
  appearance: 'dark',
  author: 'new-web-mc',
  version: '1.0.0',
  builtin: true,
  preview: { bg: '#08090c', panel: '#11141c', accent: '#6366f1' },
};

const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SKIN_KEY_RE = /^--[a-z0-9][a-z0-9-]*$/i;
const RUNTIME_STYLE_ID = 'mc-skin-runtime';

const registry = new Map<string, SkinDefinition>([[DEFAULT_SKIN.id, DEFAULT_SKIN]]);
const listeners = new Set<() => void>();
let activeSkinId: string = DEFAULT_SKIN_ID;

function notify(): void {
  for (const fn of listeners) fn();
}

function buildRuntimeCss(skin: SkinDefinition): string {
  const decls: string[] = [`color-scheme: ${skin.appearance};`];
  for (const [k, v] of Object.entries(skin.tokens ?? {})) {
    if (!SKIN_KEY_RE.test(k) || typeof v !== 'string') continue;
    const clean = v.replace(/[;{}]/g, '').trim();
    if (clean) decls.push(`${k}: ${clean};`);
  }
  const baseBlock = `html[data-skin="${skin.id}"] {\n  ${decls.join('\n  ')}\n}`;
  return skin.customCss ? `${baseBlock}\n${skin.customCss}` : baseBlock;
}

function syncRuntimeStyle(skin: SkinDefinition | null): void {
  if (typeof document === 'undefined') return;
  let el = document.getElementById(RUNTIME_STYLE_ID) as HTMLStyleElement | null;
  if (!skin || skin.id === DEFAULT_SKIN_ID) {
    if (el) el.textContent = '';
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = RUNTIME_STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = buildRuntimeCss(skin);
}

export function listSkins(): readonly SkinDefinition[] {
  return [...registry.values()];
}

export function getSkin(id: string): SkinDefinition | undefined {
  return registry.get(id);
}

export function resolveSkinId(v: unknown): string {
  return typeof v === 'string' && registry.has(v) ? v : DEFAULT_SKIN_ID;
}

export function registerSkin(def: SkinDefinition): SkinDefinition {
  if (!SKIN_ID_RE.test(def.id)) {
    throw new Error(`Invalid skin id "${def.id}" (expected /^[a-z0-9][a-z0-9_-]{0,31}$/)`);
  }
  const stored: SkinDefinition = { ...def, builtin: def.id === DEFAULT_SKIN_ID };
  registry.set(stored.id, stored);
  if (activeSkinId === stored.id) syncRuntimeStyle(stored);
  notify();
  return stored;
}

export function unregisterSkin(id: string): boolean {
  if (id === DEFAULT_SKIN_ID) return false;
  const removed = registry.delete(id);
  if (removed) {
    if (activeSkinId === id) {
      activeSkinId = DEFAULT_SKIN_ID;
      syncRuntimeStyle(null);
    }
    notify();
  }
  return removed;
}

export function onSkinsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Applies a registered skin to `document.documentElement`; default skin removes theme/skin attributes. */
export function applySkin(v: unknown, root: { dataset: DOMStringMap } = document.documentElement): string {
  const id = resolveSkinId(v);
  activeSkinId = id;
  const skin = registry.get(id) ?? DEFAULT_SKIN;
  if (id === DEFAULT_SKIN_ID) {
    delete root.dataset.theme;
    delete root.dataset.skin;
    syncRuntimeStyle(null);
  } else {
    root.dataset.theme = id;
    root.dataset.skin = id;
    syncRuntimeStyle(skin);
  }
  return id;
}

export interface SkinPluginApi {
  readonly defaultId: string;
  list: typeof listSkins;
  get: typeof getSkin;
  register: typeof registerSkin;
  unregister: typeof unregisterSkin;
  apply: typeof applySkin;
  onChange: typeof onSkinsChange;
}

declare global {
  interface Window {
    __mcSkins?: SkinPluginApi;
  }
}

if (typeof window !== 'undefined') {
  window.__mcSkins = {
    defaultId: DEFAULT_SKIN_ID,
    list: listSkins,
    get: getSkin,
    register: registerSkin,
    unregister: unregisterSkin,
    apply: applySkin,
    onChange: onSkinsChange,
  };
}

import { registerSkin, type SkinDefinition } from '../skin';

export const animeSakuraSkin: SkinDefinition = {
  id: 'anime-sakura',
  name: '樱花星梦',
  desc: '日系二次元樱粉星光浅色绘卷：柔雾牛奶粉玻璃、星夜紫罗兰点缀与昼夜双兼容 3D 透明叠层。',
  appearance: 'light',
  author: 'new-web-mc',
  version: '1.0.0',
  preview: { bg: '#fff5f9', panel: '#ffffff', accent: '#cf3b85' },
  tokens: {
    '--bg': '#fff5f9',
    '--panel': '#ffffff',
    '--panel2': '#fff0f7',
    '--surface-3': '#fce1ef',
    '--canvas-bg': '#fdf6fa',
    '--canvas-dot': 'rgba(207, 59, 133, 0.18)',
    '--line': 'rgba(207, 94, 152, 0.18)',
    '--line-strong': 'rgba(207, 94, 152, 0.34)',
    '--text': '#342138',
    '--text-2': '#5b4061',
    '--muted': '#785a7e',
    '--font': '13px/1.55 "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
    '--mono': 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace',
    '--accent': '#cf3b85',
    '--accent-hover': '#e2519a',
    '--accent-glacier': '#7c5cff',
    '--accent-soft': 'rgba(207, 59, 133, 0.13)',
    '--accent-text': '#ffffff',
    '--ok': '#15805b',
    '--ok-soft': 'rgba(21, 128, 91, 0.11)',
    '--warn': '#b45309',
    '--warn-soft': 'rgba(217, 119, 6, 0.12)',
    '--err': '#be123c',
    '--err-soft': 'rgba(190, 18, 60, 0.11)',
    '--info': '#2563eb',
    '--info-soft': 'rgba(37, 99, 235, 0.11)',
    '--pending': '#7e22ce',
    '--pending-soft': 'rgba(126, 34, 206, 0.11)',
    '--cat-move': '#2563eb',
    '--cat-item': '#c2650a',
    '--cat-world': '#15805b',
    '--cat-action': '#cf3b85',
    '--cat-flow': '#7e22ce',
    '--step-cur-bg': 'rgba(21, 128, 91, 0.1)',
    '--gnode-bg': '#ffffff',
    '--gnode-start-bg': '#ffe5f2',
    '--radius': '10px',
    '--radius-lg': '16px',
    '--topbar-bg': 'rgba(255, 248, 252, 0.9)',
    '--nav-bg': '#fff3f9',
    '--side-bg': 'rgba(255, 248, 252, 0.95)',
    '--card-bg': 'rgba(255, 255, 255, 0.95)',
    '--card-line': 'rgba(224, 122, 174, 0.28)',
    '--card-shadow': '0 6px 20px rgba(207, 59, 133, 0.09), 0 1px 3px rgba(68, 32, 66, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.95)',
    '--active-bg': 'rgba(207, 59, 133, 0.13)',
    '--tab-sel-bg': 'rgba(207, 59, 133, 0.11)',
    '--input-bg': '#ffffff',
    '--code-bg': '#fdf2f8',
    '--list-bg': '#fff8fc',
    '--btn-bg': '#ffffff',
    '--btn-hover': '#fff0f7',
    '--btn-line': 'rgba(214, 108, 160, 0.36)',
    '--btn-text': '#45284c',
    '--btn-shadow': '0 2px 6px rgba(207, 59, 133, 0.09), inset 0 -1px 0 rgba(214, 108, 160, 0.14)',
    '--modal-bg': '#fffbfe',
    '--toast-bg': 'rgba(255, 252, 254, 0.97)',
    '--overlay-bg': 'rgba(255, 248, 252, 0.94)',
    '--pick-bg': 'rgba(255, 240, 248, 0.95)',
    '--hud-bg': 'rgba(255, 248, 252, 0.9)',
    '--hud-line': 'rgba(219, 112, 162, 0.45)',
    '--hud-text': '#342138',
    '--hud-muted': '#725379',
    '--hud-shadow': '0 8px 26px rgba(42, 16, 38, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.92)',
    '--hud-blur': 'blur(16px)',
    '--aim-bg': 'rgba(255, 248, 252, 0.92)',
    '--aim-border': 'rgba(207, 59, 133, 0.48)',
    '--chat-bg': 'rgba(38, 22, 46, 0.78)',
    '--hb-bg': 'rgba(255, 245, 251, 0.88)',
    '--hb-border': 'rgba(224, 122, 174, 0.65)',
    '--hb-radius': '14px',
    '--slot-bg': 'rgba(116, 78, 128, 0.24)',
    '--slot-border-color': 'rgba(207, 94, 152, 0.34)',
    '--slot-radius': '9px',
    '--slot-shadow': 'inset 0 1px 3px rgba(74, 34, 72, 0.16), inset 0 -1px 0 rgba(255, 255, 255, 0.55)',
    '--slot-sel': '#cf3b85',
    '--slot-sel-glow': '0 0 0 2px #cf3b85, 0 0 14px rgba(207, 59, 133, 0.48)',
    '--slot-idx': 'rgba(58, 32, 66, 0.58)',
    '--inv-bg': 'rgba(255, 248, 252, 0.96)',
    '--inv-text': '#342138',
    '--inv-title': '#6b3a66',
    '--inv-note': '#785a7e',
    '--inv-border-w': '1.5px',
    '--inv-border-color': 'rgba(224, 122, 174, 0.52)',
    '--inv-radius': '18px',
    '--inv-shadow': '0 24px 64px rgba(56, 20, 52, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.95)',
    '--inv-blur': 'blur(20px)',
    '--ctab-bg': '#fff0f7',
    '--ctab-border': 'rgba(214, 108, 160, 0.36)',
    '--machine-bg': '#fff3f8',
  },
  customCss: `
html[data-skin="anime-sakura"] .app {
  background:
    radial-gradient(960px 460px at 14% -8%, rgba(244, 114, 182, 0.18), transparent 65%),
    radial-gradient(760px 400px at 88% 4%, rgba(167, 139, 250, 0.16), transparent 60%),
    radial-gradient(620px 360px at 55% 105%, rgba(125, 211, 252, 0.14), transparent 65%),
    var(--bg);
}
html[data-skin="anime-sakura"] ::-webkit-scrollbar-thumb {
  background: rgba(207, 59, 133, 0.28);
  border-radius: 99px;
}
html[data-skin="anime-sakura"] ::-webkit-scrollbar-thumb:hover {
  background: rgba(207, 59, 133, 0.48);
}
html[data-skin="anime-sakura"] .app.world-mode .topbar {
  background: rgba(255, 248, 252, 0.88);
  border-bottom-color: rgba(219, 112, 162, 0.32);
}
html[data-skin="anime-sakura"] .brand-logo {
  background: linear-gradient(135deg, #ec4899, #8b5cf6);
  box-shadow: 0 3px 12px rgba(236, 72, 153, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.55);
}
html[data-skin="anime-sakura"] button.primary {
  background: linear-gradient(180deg, #eb5ea4, #cf3b85);
  border-color: #b82d73;
  color: #ffffff;
  box-shadow: 0 3px 10px rgba(207, 59, 133, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.42);
}
html[data-skin="anime-sakura"] button.danger {
  background: #fff0f3;
  border-color: #e689a3;
  color: #b91c3c;
}
html[data-skin="anime-sakura"] button.danger:hover:not(:disabled) {
  background: #be123c;
  border-color: #be123c;
  color: #ffffff;
}
html[data-skin="anime-sakura"] button.warn {
  background: #f59e0b;
  border-color: #d97706;
  color: #2b1704;
}
html[data-skin="anime-sakura"] .seg > button:hover:not(:disabled) {
  background: rgba(207, 59, 133, 0.08);
}
html[data-skin="anime-sakura"] .sim-tag {
  background: rgba(139, 92, 246, 0.14);
  color: #6d28d9;
  border-color: rgba(139, 92, 246, 0.36);
}
html[data-skin="anime-sakura"] .popover-list {
  background: rgba(255, 252, 254, 0.97);
  border-color: rgba(214, 108, 160, 0.38);
  box-shadow: 0 16px 40px rgba(88, 28, 72, 0.16);
}
html[data-skin="anime-sakura"] .panel-header {
  background: rgba(255, 244, 250, 0.95);
}
html[data-skin="anime-sakura"] .nav-inst-card {
  background: linear-gradient(180deg, #ffffff, #fff6fb);
  border-color: rgba(224, 122, 174, 0.34);
  box-shadow: 0 4px 12px rgba(207, 59, 133, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
html[data-skin="anime-sakura"] .nav-item:hover:not(:disabled):not([aria-pressed="true"]) {
  background: rgba(207, 59, 133, 0.08);
}
html[data-skin="anime-sakura"] .nav-item[aria-pressed="true"],
html[data-skin="anime-sakura"] .nav-item[aria-pressed="true"]:hover:not(:disabled) {
  background: linear-gradient(90deg, rgba(236, 72, 153, 0.16), rgba(167, 139, 250, 0.08));
  border-color: rgba(207, 59, 133, 0.36);
}
html[data-skin="anime-sakura"] .nav-item .nav-meta {
  background: rgba(207, 59, 133, 0.11);
  color: #7a426e;
}
html[data-skin="anime-sakura"] .console-card,
html[data-skin="anime-sakura"] .chat.console-chat,
html[data-skin="anime-sakura"] .diag-kpi-tile,
html[data-skin="anime-sakura"] .mcp-kpi-tile,
html[data-skin="anime-sakura"] .settings-kpi-tile {
  background: linear-gradient(180deg, #ffffff, rgba(255, 248, 252, 0.96));
  border-color: var(--card-line);
  box-shadow: var(--card-shadow);
}
html[data-skin="anime-sakura"] .bento-hero {
  background:
    radial-gradient(480px 180px at 98% 0%, rgba(236, 72, 153, 0.16), transparent 62%),
    radial-gradient(360px 160px at 78% 100%, rgba(167, 139, 250, 0.14), transparent 65%),
    linear-gradient(180deg, #ffffff, #fff7fb);
  border-color: rgba(219, 112, 162, 0.38);
}
html[data-skin="anime-sakura"] .bento-hero::after {
  content: '✦ ✿ ✦';
  position: absolute;
  right: 16px;
  bottom: 10px;
  font-size: 11px;
  letter-spacing: 5px;
  color: rgba(207, 59, 133, 0.32);
  pointer-events: none;
}
html[data-skin="anime-sakura"] .settings-nav {
  background: rgba(255, 248, 252, 0.92);
  border-color: rgba(214, 108, 160, 0.38);
  box-shadow: 0 8px 24px rgba(207, 59, 133, 0.11);
}
html[data-skin="anime-sakura"] .settings-nav a:hover,
html[data-skin="anime-sakura"] .settings-nav a:focus-visible {
  background: rgba(207, 59, 133, 0.09);
  border-color: rgba(207, 59, 133, 0.26);
}
html[data-skin="anime-sakura"] .task-editor-bar {
  background: rgba(255, 246, 251, 0.95);
}
html[data-skin="anime-sakura"] .task-list-item:hover {
  background: rgba(207, 59, 133, 0.07);
}
html[data-skin="anime-sakura"] .task-list-item.sel {
  background: linear-gradient(90deg, rgba(236, 72, 153, 0.15), rgba(167, 139, 250, 0.07));
  border-color: rgba(207, 59, 133, 0.42);
}
html[data-skin="anime-sakura"] .gnode {
  background: linear-gradient(180deg, #ffffff, #fff8fc);
  border-color: rgba(214, 108, 160, 0.38);
  box-shadow: 0 6px 18px rgba(207, 59, 133, 0.11), inset 0 1px 0 #ffffff;
}
html[data-skin="anime-sakura"] .console-chat .chat-line:hover,
html[data-skin="anime-sakura"] .logbox > div:hover,
html[data-skin="anime-sakura"] .target-row:hover,
html[data-skin="anime-sakura"] .mcp-act-row:hover {
  background: rgba(207, 59, 133, 0.06);
}
html[data-skin="anime-sakura"] .resource-dropzone {
  background: radial-gradient(360px 120px at 50% 0%, rgba(236, 72, 153, 0.11), transparent 70%), var(--list-bg);
}
html[data-skin="anime-sakura"] .resource-dropzone:hover,
html[data-skin="anime-sakura"] .resource-dropzone:focus-within {
  background: radial-gradient(360px 140px at 50% 0%, rgba(236, 72, 153, 0.2), transparent 75%), var(--list-bg);
}
html[data-skin="anime-sakura"] .resource-queue {
  box-shadow: inset 0 1px 0 #ffffff, 0 4px 12px rgba(207, 59, 133, 0.07);
}
html[data-skin="anime-sakura"] .modal-bg {
  background: rgba(52, 24, 52, 0.34);
}
html[data-skin="anime-sakura"] .modal {
  box-shadow: 0 24px 64px rgba(68, 22, 60, 0.24), inset 0 1px 0 #ffffff;
}
html[data-skin="anime-sakura"] .theme-card.on {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent), 0 6px 18px rgba(207, 59, 133, 0.22);
}
html[data-skin="anime-sakura"] .theme-sw {
  border-color: rgba(207, 94, 152, 0.28);
}
html[data-skin="anime-sakura"] .hud-controls button:hover:not(:disabled) {
  background: rgba(207, 59, 133, 0.11);
  border-color: rgba(207, 59, 133, 0.26);
}
html[data-skin="anime-sakura"] .aim-label {
  color: #342138;
  box-shadow: 0 8px 22px rgba(42, 16, 38, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.9);
}
html[data-skin="anime-sakura"] .aim-label .muted {
  color: #785a7e;
}
html[data-skin="anime-sakura"] .chat.open .chat-log {
  background: rgba(38, 22, 46, 0.88);
  border-color: rgba(244, 114, 182, 0.45);
}
html[data-skin="anime-sakura"] .chat-input {
  background: rgba(38, 22, 46, 0.9);
  color: #fff5fa;
  border-color: rgba(244, 114, 182, 0.48);
}
html[data-skin="anime-sakura"] .chat.console-chat .chat-input {
  background: var(--input-bg);
  color: var(--text);
  border-color: var(--line-strong);
}
html[data-skin="anime-sakura"] .chat-matches {
  background: rgba(42, 22, 52, 0.92);
  color: #fde68a;
  border-color: rgba(244, 114, 182, 0.48);
}
html[data-skin="anime-sakura"] .hotbar .slot {
  background: rgba(104, 62, 118, 0.34);
  border-color: rgba(207, 94, 152, 0.42);
}
html[data-skin="anime-sakura"] .slot:hover {
  background: rgba(207, 59, 133, 0.22);
  border-color: rgba(207, 59, 133, 0.62);
}
html[data-skin="anime-sakura"] .slot.picking {
  background: rgba(124, 92, 255, 0.24);
  border-color: #7c5cff;
}
html[data-skin="anime-sakura"] .slot.pend::after {
  background: rgba(236, 72, 153, 0.28);
}
html[data-skin="anime-sakura"] .item {
  color: #ffffff;
  text-shadow: 0 1px 2px rgba(42, 14, 40, 0.92), 0 0 3px rgba(42, 14, 40, 0.78);
}
html[data-skin="anime-sakura"] .slotgrid.creative-grid {
  background: rgba(252, 232, 243, 0.72);
  border-color: rgba(214, 108, 160, 0.32);
}
html[data-skin="anime-sakura"] .ctab:hover {
  background: #ffe2f1;
  border-color: rgba(207, 59, 133, 0.55);
}
html[data-skin="anime-sakura"] .ctab.active {
  background: rgba(207, 59, 133, 0.16);
  border-color: #cf3b85;
  box-shadow: 0 0 0 1px #cf3b85, 0 4px 12px rgba(207, 59, 133, 0.25);
}
html[data-skin="anime-sakura"] .slot.destroy {
  color: #be123c;
  background: rgba(251, 113, 133, 0.22);
  border-color: rgba(225, 29, 72, 0.42);
}
html[data-skin="anime-sakura"] .slot.destroy:hover {
  background: rgba(244, 63, 94, 0.32);
  border-color: #be123c;
}
html[data-skin="anime-sakura"] .invwin .unsynced {
  background: #fff0f3;
  border-color: rgba(190, 18, 60, 0.42);
  color: #b91c3c;
}
html[data-skin="anime-sakura"] .armor-col > .slot:not(:has(.item))::before {
  color: rgba(91, 64, 97, 0.56);
}
html[data-skin="anime-sakura"] .machine .mgauge-frame {
  border-color: rgba(207, 94, 152, 0.34);
  background: rgba(252, 225, 239, 0.65);
}
html[data-skin="anime-sakura"] .machine .mbutton {
  background: rgba(255, 255, 255, 0.94);
  color: #342138;
  border-color: rgba(214, 108, 160, 0.45);
}
html[data-skin="anime-sakura"] .machine .mbutton:hover:not(:disabled) {
  background: #ffe8f4;
  border-color: #cf3b85;
}
html[data-skin="anime-sakura"] .machine .mbutton:disabled {
  background: rgba(252, 236, 244, 0.85);
  color: #9e82a5;
}
html[data-skin="anime-sakura"] .machine .mbutton.selected {
  background: rgba(21, 128, 91, 0.14);
  border-color: #15805b;
  color: #0f5132;
}
html[data-skin="anime-sakura"] .machine .mtext {
  background: #ffffff;
  color: #342138;
  border-color: rgba(214, 108, 160, 0.45);
}
html[data-skin="anime-sakura"] .machine .mtext:disabled {
  background: #fdf2f8;
  color: #9e82a5;
}
html[data-skin="anime-sakura"] .tooltip {
  background: rgba(255, 250, 253, 0.97);
  color: #342138;
  border-color: rgba(207, 59, 133, 0.45);
  box-shadow: 0 12px 32px rgba(68, 22, 60, 0.2), inset 0 1px 0 #ffffff;
}
`,
};

registerSkin(animeSakuraSkin);

export default animeSakuraSkin;

import { registerSkin, type SkinDefinition } from '../skin';

export const whiteLaceSkin: SkinDefinition = {
  id: 'white-lace',
  name: '白丝瓷梦',
  desc: '纯白绢丝与甜系洛丽塔浅色主题：瓷白蕾丝薄纱层次、矢车菊蓝丝带蝴蝶结、草莓马卡龙点缀与昼夜双兼容 3D 浮层。',
  appearance: 'light',
  author: 'new-web-mc',
  version: '1.0.0',
  preview: { bg: '#f7faff', panel: '#ffffff', accent: '#4f75e3' },
  tokens: {
    '--bg': '#f7faff',
    '--panel': '#ffffff',
    '--panel2': '#f1f6ff',
    '--surface-3': '#e5eeff',
    '--canvas-bg': '#f8fbff',
    '--canvas-dot': 'rgba(79, 117, 227, 0.19)',
    '--line': 'rgba(114, 146, 218, 0.2)',
    '--line-strong': 'rgba(95, 130, 214, 0.38)',
    '--text': '#252d45',
    '--text-2': '#465173',
    '--muted': '#606c8e',
    '--font': '13px/1.55 "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
    '--mono': 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace',
    '--accent': '#3b62d6',
    '--accent-hover': '#557cf0',
    '--accent-glacier': '#c94579',
    '--accent-soft': 'rgba(59, 98, 214, 0.12)',
    '--accent-text': '#ffffff',
    '--ok': '#127a58',
    '--ok-soft': 'rgba(18, 122, 88, 0.11)',
    '--warn': '#ad5708',
    '--warn-soft': 'rgba(217, 119, 6, 0.12)',
    '--err': '#be123c',
    '--err-soft': 'rgba(190, 18, 60, 0.11)',
    '--info': '#2563eb',
    '--info-soft': 'rgba(37, 99, 235, 0.11)',
    '--pending': '#7c3aed',
    '--pending-soft': 'rgba(124, 58, 237, 0.11)',
    '--cat-move': '#2563eb',
    '--cat-item': '#b7620a',
    '--cat-world': '#127a58',
    '--cat-action': '#c94579',
    '--cat-flow': '#7c3aed',
    '--step-cur-bg': 'rgba(18, 122, 88, 0.1)',
    '--gnode-bg': '#ffffff',
    '--gnode-start-bg': '#ebf2ff',
    '--radius': '10px',
    '--radius-lg': '16px',
    '--topbar-bg': 'rgba(252, 254, 255, 0.92)',
    '--nav-bg': '#f4f8ff',
    '--side-bg': 'rgba(250, 253, 255, 0.96)',
    '--card-bg': 'rgba(255, 255, 255, 0.97)',
    '--card-line': 'rgba(122, 152, 222, 0.3)',
    '--card-shadow': '0 6px 20px rgba(59, 98, 214, 0.08), 0 1px 3px rgba(37, 45, 69, 0.05), inset 0 0 0 2px rgba(255, 255, 255, 0.96)',
    '--active-bg': 'rgba(59, 98, 214, 0.12)',
    '--tab-sel-bg': 'rgba(59, 98, 214, 0.1)',
    '--input-bg': '#ffffff',
    '--code-bg': '#f2f6ff',
    '--list-bg': '#f9fbff',
    '--btn-bg': '#ffffff',
    '--btn-hover': '#f0f5ff',
    '--btn-line': 'rgba(114, 146, 218, 0.4)',
    '--btn-text': '#2e3856',
    '--btn-shadow': '0 2px 6px rgba(59, 98, 214, 0.08), inset 0 -1px 0 rgba(114, 146, 218, 0.16)',
    '--modal-bg': '#fcfdff',
    '--toast-bg': 'rgba(255, 255, 255, 0.98)',
    '--overlay-bg': 'rgba(249, 252, 255, 0.95)',
    '--pick-bg': 'rgba(240, 246, 255, 0.96)',
    '--hud-bg': 'rgba(252, 254, 255, 0.91)',
    '--hud-line': 'rgba(104, 138, 218, 0.46)',
    '--hud-text': '#252d45',
    '--hud-muted': '#5c688a',
    '--hud-shadow': '0 8px 26px rgba(24, 34, 68, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.96)',
    '--hud-blur': 'blur(16px)',
    '--aim-bg': 'rgba(252, 254, 255, 0.93)',
    '--aim-border': 'rgba(59, 98, 214, 0.5)',
    '--chat-bg': 'rgba(26, 34, 58, 0.78)',
    '--hb-bg': 'rgba(250, 253, 255, 0.9)',
    '--hb-border': 'rgba(114, 146, 218, 0.65)',
    '--hb-radius': '14px',
    '--slot-bg': 'rgba(72, 92, 142, 0.22)',
    '--slot-border-color': 'rgba(114, 146, 218, 0.36)',
    '--slot-radius': '9px',
    '--slot-shadow': 'inset 0 1px 3px rgba(37, 45, 69, 0.15), inset 0 -1px 0 rgba(255, 255, 255, 0.75)',
    '--slot-sel': '#3b62d6',
    '--slot-sel-glow': '0 0 0 2px #3b62d6, 0 0 14px rgba(59, 98, 214, 0.45)',
    '--slot-idx': 'rgba(37, 45, 69, 0.58)',
    '--inv-bg': 'rgba(252, 254, 255, 0.96)',
    '--inv-text': '#252d45',
    '--inv-title': '#3d4c7a',
    '--inv-note': '#606c8e',
    '--inv-border-w': '1.5px',
    '--inv-border-color': 'rgba(114, 146, 218, 0.52)',
    '--inv-radius': '18px',
    '--inv-shadow': '0 24px 64px rgba(24, 34, 68, 0.26), inset 0 0 0 2px rgba(255, 255, 255, 0.96)',
    '--inv-blur': 'blur(20px)',
    '--ctab-bg': '#f1f6ff',
    '--ctab-border': 'rgba(114, 146, 218, 0.38)',
    '--machine-bg': '#f3f7ff',
  },
  customCss: `
html[data-skin="white-lace"] .app {
  background-color: var(--bg);
  background-image:
    radial-gradient(920px 440px at 14% -8%, rgba(147, 197, 253, 0.22), transparent 64%),
    radial-gradient(760px 400px at 88% 4%, rgba(249, 168, 212, 0.16), transparent 60%),
    radial-gradient(rgba(114, 146, 218, 0.11) 1px, transparent 1px);
  background-size: auto, auto, 16px 16px;
}
html[data-skin="white-lace"] ::-webkit-scrollbar-thumb {
  background: rgba(59, 98, 214, 0.26);
  border-radius: 99px;
}
html[data-skin="white-lace"] ::-webkit-scrollbar-thumb:hover {
  background: rgba(59, 98, 214, 0.46);
}
html[data-skin="white-lace"] .app.world-mode .topbar {
  background: rgba(252, 254, 255, 0.9);
  border-bottom-color: rgba(114, 146, 218, 0.34);
}
html[data-skin="white-lace"] .brand-logo {
  background: linear-gradient(135deg, #5c82ef, #f472b6);
  box-shadow: 0 3px 12px rgba(79, 117, 227, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.65);
}
html[data-skin="white-lace"] button.primary {
  background: linear-gradient(180deg, #5c82ef, #3b62d6);
  border-color: #2f54c4;
  color: #ffffff;
  box-shadow: 0 3px 10px rgba(59, 98, 214, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.48);
}
html[data-skin="white-lace"] button.danger {
  background: #fff1f4;
  border-color: #eba0b4;
  color: #b91c43;
}
html[data-skin="white-lace"] button.danger:hover:not(:disabled) {
  background: #be123c;
  border-color: #be123c;
  color: #ffffff;
}
html[data-skin="white-lace"] button.warn {
  background: #f59e0b;
  border-color: #d97706;
  color: #2b1704;
}
html[data-skin="white-lace"] .seg > button:hover:not(:disabled) {
  background: rgba(59, 98, 214, 0.07);
}
html[data-skin="white-lace"] .sim-tag {
  background: rgba(124, 58, 237, 0.12);
  color: #6d28d9;
  border-color: rgba(124, 58, 237, 0.32);
}
html[data-skin="white-lace"] .popover-list {
  background: rgba(255, 255, 255, 0.98);
  border-color: rgba(114, 146, 218, 0.38);
  box-shadow: 0 16px 40px rgba(37, 45, 69, 0.15);
}
html[data-skin="white-lace"] .panel-header {
  background: rgba(246, 250, 255, 0.96);
}
html[data-skin="white-lace"] .nav-inst-card {
  background: linear-gradient(180deg, #ffffff, #f3f7ff);
  border-color: rgba(114, 146, 218, 0.35);
  box-shadow: 0 4px 12px rgba(59, 98, 214, 0.08), inset 0 0 0 2px #ffffff;
}
html[data-skin="white-lace"] .nav-item:hover:not(:disabled):not([aria-pressed="true"]) {
  background: rgba(59, 98, 214, 0.07);
}
html[data-skin="white-lace"] .nav-item[aria-pressed="true"],
html[data-skin="white-lace"] .nav-item[aria-pressed="true"]:hover:not(:disabled) {
  background: linear-gradient(90deg, rgba(59, 98, 214, 0.13), rgba(244, 114, 182, 0.08));
  border-color: rgba(59, 98, 214, 0.34);
}
html[data-skin="white-lace"] .nav-item[aria-pressed="true"]::before {
  background: linear-gradient(180deg, #5c82ef, #f472b6);
}
html[data-skin="white-lace"] .nav-item[aria-pressed="true"] svg {
  color: #3b62d6;
}
html[data-skin="white-lace"] .nav-item .nav-meta {
  background: rgba(59, 98, 214, 0.1);
  color: #3b559e;
}
html[data-skin="white-lace"] .card,
html[data-skin="white-lace"] .console-card,
html[data-skin="white-lace"] .chat.console-chat,
html[data-skin="white-lace"] .diag-kpi-tile,
html[data-skin="white-lace"] .mcp-kpi-tile,
html[data-skin="white-lace"] .settings-kpi-tile {
  background: linear-gradient(180deg, #ffffff, rgba(247, 250, 255, 0.97));
  border-color: var(--card-line);
  box-shadow: var(--card-shadow);
}
html[data-skin="white-lace"] .bento-hero {
  background:
    radial-gradient(500px 180px at 96% 0%, rgba(147, 197, 253, 0.2), transparent 64%),
    radial-gradient(360px 160px at 80% 100%, rgba(249, 168, 212, 0.15), transparent 65%),
    linear-gradient(180deg, #ffffff, #f6f9ff);
  border-color: rgba(104, 138, 218, 0.4);
}
html[data-skin="white-lace"] .bento-hero::after {
  content: '⋈ ✧ ⋈';
  position: absolute;
  right: 16px;
  bottom: 10px;
  font-size: 11px;
  letter-spacing: 5px;
  color: rgba(59, 98, 214, 0.34);
  pointer-events: none;
}
html[data-skin="white-lace"] .bento-hero-top {
  border-bottom: 1px dashed rgba(114, 146, 218, 0.32);
  padding-bottom: 8px;
}
html[data-skin="white-lace"] .settings-nav {
  background: rgba(252, 254, 255, 0.94);
  border-color: rgba(114, 146, 218, 0.38);
  box-shadow: 0 8px 24px rgba(59, 98, 214, 0.1);
}
html[data-skin="white-lace"] .settings-nav a:hover,
html[data-skin="white-lace"] .settings-nav a:focus-visible {
  background: rgba(59, 98, 214, 0.08);
  border-color: rgba(59, 98, 214, 0.25);
}
html[data-skin="white-lace"] .task-editor-bar {
  background: rgba(247, 250, 255, 0.96);
}
html[data-skin="white-lace"] .task-list-item:hover {
  background: rgba(59, 98, 214, 0.06);
}
html[data-skin="white-lace"] .task-list-item.sel {
  background: linear-gradient(90deg, rgba(59, 98, 214, 0.13), rgba(244, 114, 182, 0.07));
  border-color: rgba(59, 98, 214, 0.38);
}
html[data-skin="white-lace"] .task-list-item.sel::before {
  background: linear-gradient(180deg, #5c82ef, #f472b6);
}
:where(html[data-skin="white-lace"]) .gnode {
  background: linear-gradient(180deg, #ffffff, #f6f9ff);
  border-color: rgba(114, 146, 218, 0.38);
  box-shadow: 0 6px 18px rgba(59, 98, 214, 0.1), inset 0 1px 0 #ffffff;
}
html[data-skin="white-lace"] .console-chat .chat-line:hover,
html[data-skin="white-lace"] .logbox > div:hover,
html[data-skin="white-lace"] .target-row:hover,
html[data-skin="white-lace"] .mcp-act-row:hover {
  background: rgba(59, 98, 214, 0.06);
}
html[data-skin="white-lace"] .resource-dropzone {
  background: radial-gradient(360px 120px at 50% 0%, rgba(92, 130, 239, 0.11), transparent 70%), var(--list-bg);
}
html[data-skin="white-lace"] .resource-dropzone:hover,
html[data-skin="white-lace"] .resource-dropzone:focus-within {
  background: radial-gradient(360px 140px at 50% 0%, rgba(92, 130, 239, 0.2), transparent 75%), var(--list-bg);
}
html[data-skin="white-lace"] .resource-queue {
  box-shadow: inset 0 1px 0 #ffffff, 0 4px 12px rgba(59, 98, 214, 0.07);
}
html[data-skin="white-lace"] .modal-bg {
  background: rgba(30, 40, 68, 0.32);
}
html[data-skin="white-lace"] .modal {
  box-shadow: 0 24px 64px rgba(24, 34, 68, 0.22), inset 0 0 0 2px #ffffff;
}
html[data-skin="white-lace"] .theme-card.on {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent), 0 6px 18px rgba(59, 98, 214, 0.2);
}
html[data-skin="white-lace"] .theme-sw {
  border-color: rgba(114, 146, 218, 0.3);
}
html[data-skin="white-lace"] .hud-controls button:hover:not(:disabled) {
  background: rgba(59, 98, 214, 0.1);
  border-color: rgba(59, 98, 214, 0.26);
}
html[data-skin="white-lace"] .aim-label {
  color: #252d45;
  box-shadow: 0 8px 22px rgba(24, 34, 68, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.95);
}
html[data-skin="white-lace"] .aim-label .muted {
  color: #606c8e;
}
html[data-skin="white-lace"] .chat.open .chat-log {
  background: rgba(26, 34, 58, 0.9);
  border-color: rgba(147, 197, 253, 0.45);
}
html[data-skin="white-lace"] .chat-input {
  background: rgba(26, 34, 58, 0.92);
  color: #f8fbff;
  border-color: rgba(147, 197, 253, 0.48);
}
html[data-skin="white-lace"] .chat.console-chat .chat-input {
  background: var(--input-bg);
  color: var(--text);
  border-color: var(--line-strong);
}
html[data-skin="white-lace"] .chat-matches {
  background: rgba(28, 36, 62, 0.94);
  color: #fde68a;
  border-color: rgba(147, 197, 253, 0.46);
}
html[data-skin="white-lace"] .hotbar .slot {
  background: rgba(62, 78, 122, 0.34);
  border-color: rgba(114, 146, 218, 0.44);
}
html[data-skin="white-lace"] .slot:hover {
  background: rgba(59, 98, 214, 0.22);
  border-color: rgba(59, 98, 214, 0.64);
}
html[data-skin="white-lace"] .slot.picking {
  background: rgba(201, 69, 121, 0.22);
  border-color: #c94579;
}
html[data-skin="white-lace"] .slot.pend::after {
  background: rgba(92, 130, 239, 0.28);
}
html[data-skin="white-lace"] .item {
  color: #ffffff;
  text-shadow: 0 1px 2px rgba(20, 28, 52, 0.92), 0 0 3px rgba(20, 28, 52, 0.78);
}
html[data-skin="white-lace"] .slotgrid.creative-grid {
  background: rgba(235, 242, 255, 0.75);
  border-color: rgba(114, 146, 218, 0.34);
}
html[data-skin="white-lace"] .ctab:hover {
  background: #e5eeff;
  border-color: rgba(59, 98, 214, 0.52);
}
html[data-skin="white-lace"] .ctab.active {
  background: rgba(59, 98, 214, 0.15);
  border-color: #3b62d6;
  box-shadow: 0 0 0 1px #3b62d6, 0 4px 12px rgba(59, 98, 214, 0.24);
}
html[data-skin="white-lace"] .slot.destroy {
  color: #be123c;
  background: rgba(251, 113, 133, 0.22);
  border-color: rgba(225, 29, 72, 0.42);
}
html[data-skin="white-lace"] .slot.destroy:hover {
  background: rgba(244, 63, 94, 0.32);
  border-color: #be123c;
}
html[data-skin="white-lace"] .invwin .unsynced {
  background: #fff1f4;
  border-color: rgba(190, 18, 60, 0.42);
  color: #b91c43;
}
html[data-skin="white-lace"] .armor-col > .slot:not(:has(.item))::before {
  color: rgba(70, 81, 115, 0.56);
}
html[data-skin="white-lace"] .machine .mgauge-frame {
  border-color: rgba(114, 146, 218, 0.38);
  background: rgba(229, 238, 255, 0.68);
}
html[data-skin="white-lace"] .machine .mbutton {
  background: rgba(255, 255, 255, 0.95);
  color: #252d45;
  border-color: rgba(114, 146, 218, 0.46);
}
html[data-skin="white-lace"] .machine .mbutton:hover:not(:disabled) {
  background: #ebf2ff;
  border-color: #3b62d6;
}
html[data-skin="white-lace"] .machine .mbutton:disabled {
  background: rgba(240, 245, 255, 0.85);
  color: #8895b8;
}
html[data-skin="white-lace"] .machine .mbutton.selected {
  background: rgba(18, 122, 88, 0.14);
  border-color: #127a58;
  color: #0f5132;
}
html[data-skin="white-lace"] .machine .mtext {
  background: #ffffff;
  color: #252d45;
  border-color: rgba(114, 146, 218, 0.46);
}
html[data-skin="white-lace"] .machine .mtext:disabled {
  background: #f2f6ff;
  color: #8895b8;
}
html[data-skin="white-lace"] .tooltip {
  background: rgba(255, 255, 255, 0.98);
  color: #252d45;
  border-color: rgba(59, 98, 214, 0.42);
  box-shadow: 0 12px 32px rgba(24, 34, 68, 0.18), inset 0 0 0 1px #ffffff;
}
`,
};

registerSkin(whiteLaceSkin);

export default whiteLaceSkin;

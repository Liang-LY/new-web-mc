import { registerSkin, type SkinDefinition } from '../skin';

export const rikkaEyeSkin: SkinDefinition = {
  id: 'rikka-eye',
  name: '邪王真眼',
  desc: '小鸟游六花「邪王真眼」哥特深蓝暗色主题：深海绀青黑曜基底、真眼灿金魔阵微光、绯红丝带与月白绷带层次。',
  appearance: 'dark',
  author: 'new-web-mc',
  version: '1.0.0',
  preview: { bg: '#070a15', panel: '#12182e', accent: '#eab308' },
  tokens: {
    '--bg': '#070a15',
    '--panel': '#0e1326',
    '--panel2': '#151c36',
    '--surface-3': '#1e2749',
    '--canvas-bg': '#060812',
    '--canvas-dot': 'rgba(250, 204, 21, 0.14)',
    '--line': 'rgba(165, 180, 252, 0.11)',
    '--line-strong': 'rgba(250, 204, 21, 0.24)',
    '--text': '#f1f4ff',
    '--text-2': '#c4cde8',
    '--muted': '#8896bc',
    '--font': '13px/1.5 "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
    '--mono': 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace',
    '--accent': '#eab308',
    '--accent-hover': '#facc15',
    '--accent-glacier': '#67d8ff',
    '--accent-soft': 'rgba(234, 179, 8, 0.17)',
    '--accent-text': '#161004',
    '--ok': '#34d399',
    '--ok-soft': 'rgba(52, 211, 153, 0.14)',
    '--warn': '#fbbf24',
    '--warn-soft': 'rgba(251, 191, 36, 0.16)',
    '--err': '#fb7185',
    '--err-soft': 'rgba(244, 63, 94, 0.17)',
    '--info': '#67d8ff',
    '--info-soft': 'rgba(103, 216, 255, 0.15)',
    '--pending': '#c084fc',
    '--pending-soft': 'rgba(192, 132, 252, 0.16)',
    '--cat-move': '#67d8ff',
    '--cat-item': '#facc15',
    '--cat-world': '#34d399',
    '--cat-action': '#fb7185',
    '--cat-flow': '#c084fc',
    '--step-cur-bg': 'rgba(250, 204, 21, 0.12)',
    '--gnode-bg': '#131932',
    '--gnode-start-bg': '#231e38',
    '--radius': '6px',
    '--radius-lg': '10px',
    '--topbar-bg': 'rgba(9, 12, 26, 0.92)',
    '--nav-bg': '#0a0e1d',
    '--side-bg': 'rgba(11, 15, 31, 0.95)',
    '--card-bg': '#11162b',
    '--card-line': 'rgba(165, 180, 252, 0.13)',
    '--card-shadow': '0 4px 16px rgba(2, 4, 14, 0.52), inset 0 1px 0 rgba(250, 204, 21, 0.08)',
    '--active-bg': 'rgba(234, 179, 8, 0.16)',
    '--tab-sel-bg': 'rgba(234, 179, 8, 0.14)',
    '--input-bg': '#080b18',
    '--code-bg': '#060914',
    '--list-bg': '#0c1022',
    '--btn-bg': 'rgba(165, 180, 252, 0.07)',
    '--btn-hover': 'rgba(234, 179, 8, 0.14)',
    '--btn-line': 'rgba(165, 180, 252, 0.18)',
    '--btn-text': '#eef2ff',
    '--btn-shadow': 'inset 0 1px 0 rgba(255, 255, 255, 0.06)',
    '--modal-bg': '#121830',
    '--toast-bg': 'rgba(15, 20, 40, 0.96)',
    '--overlay-bg': 'rgba(8, 11, 24, 0.9)',
    '--pick-bg': 'rgba(26, 22, 48, 0.94)',
    '--hud-bg': 'rgba(10, 14, 30, 0.78)',
    '--hud-line': 'rgba(250, 204, 21, 0.28)',
    '--hud-text': '#f4f6ff',
    '--hud-muted': '#9ca8cc',
    '--hud-shadow': '0 10px 30px rgba(2, 4, 16, 0.58), inset 0 1px 0 rgba(250, 204, 21, 0.12)',
    '--hud-blur': 'blur(16px)',
    '--aim-bg': 'rgba(10, 14, 30, 0.88)',
    '--aim-border': 'rgba(250, 204, 21, 0.56)',
    '--chat-bg': 'rgba(7, 10, 22, 0.72)',
    '--hb-bg': 'rgba(9, 13, 28, 0.82)',
    '--hb-border': 'rgba(250, 204, 21, 0.42)',
    '--hb-radius': '8px',
    '--slot-bg': 'rgba(20, 27, 52, 0.86)',
    '--slot-border-color': 'rgba(165, 180, 252, 0.2)',
    '--slot-radius': '5px',
    '--slot-shadow': 'inset 0 1px 4px rgba(2, 4, 14, 0.68)',
    '--slot-sel': '#facc15',
    '--slot-sel-glow': '0 0 0 2px #facc15, 0 0 16px rgba(250, 204, 21, 0.58)',
    '--slot-idx': 'rgba(216, 224, 250, 0.52)',
    '--inv-bg': 'rgba(12, 16, 33, 0.95)',
    '--inv-text': '#f1f4ff',
    '--inv-title': '#fde68a',
    '--inv-note': '#8d9bc2',
    '--inv-border-w': '1.5px',
    '--inv-border-color': 'rgba(250, 204, 21, 0.36)',
    '--inv-radius': '12px',
    '--inv-shadow': '0 28px 72px rgba(2, 4, 16, 0.78), inset 0 1px 0 rgba(250, 204, 21, 0.16)',
    '--inv-blur': 'blur(22px)',
    '--ctab-bg': 'rgba(20, 27, 52, 0.92)',
    '--ctab-border': 'rgba(165, 180, 252, 0.2)',
    '--machine-bg': '#131a34',
  },
  customCss: `
html[data-skin="rikka-eye"] .app {
  background:
    radial-gradient(980px 460px at 14% -8%, rgba(234, 179, 8, 0.11), transparent 64%),
    radial-gradient(820px 440px at 88% 6%, rgba(124, 58, 237, 0.14), transparent 62%),
    radial-gradient(640px 360px at 52% 106%, rgba(56, 189, 248, 0.08), transparent 65%),
    var(--bg);
}
html[data-skin="rikka-eye"] ::-webkit-scrollbar-thumb {
  background: rgba(250, 204, 21, 0.28);
  border-radius: 99px;
}
html[data-skin="rikka-eye"] ::-webkit-scrollbar-thumb:hover {
  background: rgba(250, 204, 21, 0.5);
}
html[data-skin="rikka-eye"] .app.world-mode .topbar {
  background: rgba(9, 12, 26, 0.84);
  border-bottom-color: rgba(250, 204, 21, 0.24);
}
html[data-skin="rikka-eye"] .brand-logo {
  background: radial-gradient(circle at 38% 35%, #fef08a 0%, #eab308 42%, #7c3aed 100%);
  color: #161004;
  box-shadow: 0 0 14px rgba(250, 204, 21, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.48);
}
html[data-skin="rikka-eye"] button.primary {
  background: linear-gradient(180deg, #fde047, #eab308);
  border-color: #ca8a04;
  color: #161004;
  font-weight: 600;
  box-shadow: 0 2px 10px rgba(234, 179, 8, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.45);
}
html[data-skin="rikka-eye"] button.danger {
  background: linear-gradient(180deg, rgba(190, 24, 93, 0.32), rgba(136, 19, 55, 0.55));
  border-color: rgba(251, 113, 133, 0.55);
  color: #ffe4e6;
}
html[data-skin="rikka-eye"] button.danger:hover:not(:disabled) {
  background: #e11d48;
  border-color: #fb7185;
  color: #ffffff;
}
html[data-skin="rikka-eye"] .seg > button.active {
  background: rgba(234, 179, 8, 0.18);
  color: #fef3c7;
  box-shadow: inset 0 0 0 1px rgba(250, 204, 21, 0.52);
}
html[data-skin="rikka-eye"] .sim-tag {
  background: rgba(168, 85, 247, 0.2);
  color: #e9d5ff;
  border-color: rgba(192, 132, 252, 0.45);
}
html[data-skin="rikka-eye"] .popover-list {
  background: rgba(12, 16, 34, 0.96);
  border-color: rgba(250, 204, 21, 0.32);
  box-shadow: 0 18px 48px rgba(2, 4, 14, 0.72), inset 0 1px 0 rgba(250, 204, 21, 0.1);
}
html[data-skin="rikka-eye"] .panel-header {
  background: rgba(10, 14, 30, 0.9);
  border-bottom-color: rgba(250, 204, 21, 0.18);
}
html[data-skin="rikka-eye"] .nav-inst-card {
  background: linear-gradient(180deg, rgba(250, 204, 21, 0.05), rgba(124, 58, 237, 0.05));
  border-color: rgba(250, 204, 21, 0.22);
  box-shadow: inset 0 1px 0 rgba(250, 204, 21, 0.09);
}
html[data-skin="rikka-eye"] .nav-item:hover:not(:disabled):not([aria-pressed="true"]) {
  background: rgba(165, 180, 252, 0.08);
}
html[data-skin="rikka-eye"] .nav-item[aria-pressed="true"],
html[data-skin="rikka-eye"] .nav-item[aria-pressed="true"]:hover:not(:disabled) {
  background: linear-gradient(90deg, rgba(234, 179, 8, 0.18), rgba(168, 85, 247, 0.08));
  border-color: rgba(250, 204, 21, 0.42);
}
html[data-skin="rikka-eye"] .nav-item[aria-pressed="true"]::before {
  background: linear-gradient(180deg, #facc15, #a855f7);
}
html[data-skin="rikka-eye"] .nav-item[aria-pressed="true"] svg {
  color: #facc15;
}
html[data-skin="rikka-eye"] .nav-item .nav-meta {
  background: rgba(250, 204, 21, 0.12);
  color: #fde68a;
}
html[data-skin="rikka-eye"] .console-card,
html[data-skin="rikka-eye"] .chat.console-chat,
html[data-skin="rikka-eye"] .diag-kpi-tile,
html[data-skin="rikka-eye"] .mcp-kpi-tile,
html[data-skin="rikka-eye"] .settings-kpi-tile {
  background: linear-gradient(180deg, rgba(250, 204, 21, 0.03), transparent 52%), var(--card-bg);
  border-color: var(--card-line);
  box-shadow: var(--card-shadow);
}
html[data-skin="rikka-eye"] .bento-hero {
  background:
    radial-gradient(520px 190px at 96% 0%, rgba(250, 204, 21, 0.15), transparent 64%),
    radial-gradient(420px 180px at 10% 100%, rgba(168, 85, 247, 0.13), transparent 65%),
    linear-gradient(180deg, rgba(250, 204, 21, 0.04), transparent 55%),
    var(--card-bg);
  border-color: rgba(250, 204, 21, 0.3);
}
html[data-skin="rikka-eye"] .bento-hero::after {
  content: '✦ ◈ ✦';
  position: absolute;
  right: 16px;
  bottom: 10px;
  font-size: 11px;
  letter-spacing: 5px;
  color: rgba(250, 204, 21, 0.36);
  pointer-events: none;
}
html[data-skin="rikka-eye"] .settings-nav {
  background: rgba(11, 15, 31, 0.9);
  border-color: rgba(250, 204, 21, 0.28);
}
html[data-skin="rikka-eye"] .settings-nav a:hover,
html[data-skin="rikka-eye"] .settings-nav a:focus-visible {
  background: rgba(234, 179, 8, 0.12);
  border-color: rgba(250, 204, 21, 0.3);
}
html[data-skin="rikka-eye"] .task-editor-bar {
  background: rgba(11, 15, 31, 0.92);
}
html[data-skin="rikka-eye"] .task-list-item.sel {
  background: linear-gradient(90deg, rgba(234, 179, 8, 0.17), rgba(168, 85, 247, 0.07));
  border-color: rgba(250, 204, 21, 0.44);
}
html[data-skin="rikka-eye"] .task-list-item.sel::before {
  background: linear-gradient(180deg, #facc15, #a855f7);
}
html[data-skin="rikka-eye"] .gnode {
  background: linear-gradient(180deg, rgba(250, 204, 21, 0.035), transparent 55%), var(--gnode-bg);
  border-color: rgba(165, 180, 252, 0.22);
  box-shadow: 0 8px 22px rgba(2, 4, 14, 0.52), inset 0 1px 0 rgba(250, 204, 21, 0.09);
}
html[data-skin="rikka-eye"] .resource-dropzone {
  background: radial-gradient(360px 120px at 50% 0%, rgba(234, 179, 8, 0.1), transparent 70%), var(--list-bg);
}
html[data-skin="rikka-eye"] .resource-dropzone:hover,
html[data-skin="rikka-eye"] .resource-dropzone:focus-within {
  background: radial-gradient(360px 140px at 50% 0%, rgba(234, 179, 8, 0.18), transparent 75%), var(--list-bg);
}
html[data-skin="rikka-eye"] .theme-card.on {
  border-color: #facc15;
  box-shadow: 0 0 0 1px #facc15, 0 0 18px rgba(234, 179, 8, 0.28);
}
html[data-skin="rikka-eye"] .aim-label {
  color: #fefce8;
  border-color: rgba(250, 204, 21, 0.56);
  box-shadow: 0 8px 24px rgba(2, 4, 16, 0.56), inset 0 1px 0 rgba(250, 204, 21, 0.14);
}
html[data-skin="rikka-eye"] .aim-label .muted {
  color: #cbd5f5;
}
html[data-skin="rikka-eye"] .chat.open .chat-log {
  background: rgba(8, 11, 24, 0.84);
  border-color: rgba(250, 204, 21, 0.28);
}
html[data-skin="rikka-eye"] .chat-input {
  background: rgba(9, 13, 28, 0.88);
  border-color: rgba(250, 204, 21, 0.34);
}
html[data-skin="rikka-eye"] .chat.console-chat .chat-input {
  background: var(--input-bg);
  color: var(--text);
  border-color: var(--line-strong);
}
html[data-skin="rikka-eye"] .chat-matches {
  background: rgba(12, 16, 34, 0.94);
  color: #fde047;
  border-color: rgba(250, 204, 21, 0.36);
}
html[data-skin="rikka-eye"] .slot:hover {
  background: rgba(38, 48, 86, 0.94);
  border-color: rgba(250, 204, 21, 0.48);
}
html[data-skin="rikka-eye"] .slot.picking {
  background: rgba(234, 179, 8, 0.28);
  border-color: #facc15;
}
html[data-skin="rikka-eye"] .slot.pend::after {
  background: rgba(192, 132, 252, 0.32);
}
html[data-skin="rikka-eye"] .slotgrid.creative-grid {
  background: rgba(7, 10, 22, 0.72);
  border-color: rgba(250, 204, 21, 0.18);
}
html[data-skin="rikka-eye"] .ctab:hover {
  background: rgba(38, 48, 86, 0.94);
  border-color: rgba(250, 204, 21, 0.45);
}
html[data-skin="rikka-eye"] .ctab.active {
  background: rgba(234, 179, 8, 0.2);
  border-color: #facc15;
  box-shadow: 0 0 0 1px #facc15, 0 0 14px rgba(234, 179, 8, 0.38);
}
html[data-skin="rikka-eye"] .slot.destroy {
  color: #fb7185;
  background: rgba(159, 18, 57, 0.32);
  border-color: rgba(251, 113, 133, 0.45);
}
html[data-skin="rikka-eye"] .slot.destroy:hover {
  background: rgba(190, 24, 93, 0.48);
  border-color: #fb7185;
}
html[data-skin="rikka-eye"] .machine .mbutton {
  background: rgba(24, 32, 62, 0.95);
  color: #eef2ff;
  border-color: rgba(165, 180, 252, 0.26);
}
html[data-skin="rikka-eye"] .machine .mbutton:hover:not(:disabled) {
  background: rgba(40, 48, 92, 0.96);
  border-color: #facc15;
}
html[data-skin="rikka-eye"] .machine .mtext {
  background: #070a16;
  color: #f8fafc;
  border-color: rgba(250, 204, 21, 0.3);
}
html[data-skin="rikka-eye"] .tooltip {
  background: rgba(9, 12, 26, 0.96);
  color: #f8fafc;
  border: 1.5px solid rgba(250, 204, 21, 0.58);
  box-shadow: inset 0 0 0 1px rgba(168, 85, 247, 0.35), 0 14px 36px rgba(2, 4, 16, 0.75);
}
`,
};

registerSkin(rikkaEyeSkin);

export default rikkaEyeSkin;

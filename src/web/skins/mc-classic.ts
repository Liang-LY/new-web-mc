import { registerSkin, type SkinDefinition } from '../skin';

export const mcClassicSkin: SkinDefinition = {
  id: 'mc-classic',
  name: '原版经典',
  desc: '原版 Minecraft Java 经典石砖控制台与 #C6C6C6 凹凸像素背包 GUI，搭配绿宝石主按钮与黑曜石物品提示框。',
  appearance: 'dark',
  author: 'new-web-mc',
  version: '1.0.0',
  preview: { bg: '#1a1715', panel: '#c6c6c6', accent: '#337721' },
  tokens: {
    '--bg': '#161413',
    '--panel': '#1f1c1a',
    '--panel2': '#292522',
    '--surface-3': '#36312d',
    '--canvas-bg': '#121110',
    '--canvas-dot': 'rgba(134, 210, 88, 0.18)',
    '--line': 'rgba(255, 255, 255, 0.11)',
    '--line-strong': 'rgba(255, 255, 255, 0.22)',
    '--text': '#f3efe6',
    '--text-2': '#cfc7b8',
    '--muted': '#a0988a',
    '--font': '13px/1.5 "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, -apple-system, sans-serif',
    '--mono': 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace',
    '--accent': '#337721',
    '--accent-hover': '#43942d',
    '--accent-glacier': '#5ce69a',
    '--accent-soft': 'rgba(51, 119, 33, 0.28)',
    '--accent-text': '#ffffff',
    '--ok': '#5ce65c',
    '--ok-soft': 'rgba(92, 230, 92, 0.16)',
    '--warn': '#ffba3b',
    '--warn-soft': 'rgba(255, 186, 59, 0.16)',
    '--err': '#ff6b6b',
    '--err-soft': 'rgba(255, 107, 107, 0.17)',
    '--info': '#55d6ff',
    '--info-soft': 'rgba(85, 214, 255, 0.16)',
    '--pending': '#d28cff',
    '--pending-soft': 'rgba(210, 140, 255, 0.17)',
    '--cat-move': '#55d6ff',
    '--cat-item': '#ffba3b',
    '--cat-world': '#5ce65c',
    '--cat-action': '#ff6b6b',
    '--cat-flow': '#d28cff',
    '--step-cur-bg': 'rgba(92, 230, 92, 0.15)',
    '--gnode-bg': '#26221f',
    '--gnode-start-bg': '#22361f',
    '--radius': '2px',
    '--radius-lg': '2px',
    '--topbar-bg': '#211e1b',
    '--nav-bg': '#1b1816',
    '--side-bg': 'rgba(27, 24, 22, 0.96)',
    '--card-bg': '#24211e',
    '--card-line': '#453f39',
    '--card-shadow': 'inset 2px 2px 0 rgba(255, 255, 255, 0.08), inset -2px -2px 0 rgba(0, 0, 0, 0.48), 0 3px 0 rgba(0, 0, 0, 0.38)',
    '--active-bg': 'rgba(51, 119, 33, 0.28)',
    '--tab-sel-bg': 'rgba(51, 119, 33, 0.24)',
    '--input-bg': '#12100f',
    '--code-bg': '#100e0d',
    '--list-bg': '#1a1715',
    '--btn-bg': '#5a5652',
    '--btn-hover': '#6e6964',
    '--btn-line': '#141210',
    '--btn-text': '#f7f4ec',
    '--btn-shadow': 'inset 2px 2px 0 rgba(255, 255, 255, 0.24), inset -2px -2px 0 rgba(0, 0, 0, 0.5)',
    '--modal-bg': '#24211e',
    '--toast-bg': 'rgba(26, 23, 21, 0.96)',
    '--overlay-bg': 'rgba(20, 18, 16, 0.92)',
    '--pick-bg': 'rgba(34, 54, 31, 0.95)',
    '--hud-bg': 'rgba(26, 23, 21, 0.84)',
    '--hud-line': '#4b453f',
    '--hud-text': '#f7f4ec',
    '--hud-muted': '#b5ada0',
    '--hud-shadow': 'inset 2px 2px 0 rgba(255, 255, 255, 0.1), inset -2px -2px 0 rgba(0, 0, 0, 0.55), 0 4px 14px rgba(0, 0, 0, 0.5)',
    '--hud-blur': 'none',
    '--aim-bg': 'rgba(16, 0, 16, 0.9)',
    '--aim-border': '#5000ff',
    '--chat-bg': 'rgba(0, 0, 0, 0.56)',
    '--hb-bg': 'rgba(34, 32, 30, 0.86)',
    '--hb-border': '#141414',
    '--hb-radius': '0px',
    '--slot-bg': '#8b8b8b',
    '--slot-border-color': '#555555',
    '--slot-radius': '0px',
    '--slot-shadow': 'inset 2px 2px 0 #373737, inset -2px -2px 0 #ffffff',
    '--slot-sel': '#f5f5f5',
    '--slot-sel-glow': '0 0 0 2px #ffffff, 0 0 0 4px #181818',
    '--slot-idx': 'rgba(255, 255, 255, 0.62)',
    '--inv-bg': '#c6c6c6',
    '--inv-text': '#262626',
    '--inv-title': '#404040',
    '--inv-note': '#4a4a4a',
    '--inv-border-w': '2px',
    '--inv-border-color': '#181818',
    '--inv-radius': '2px',
    '--inv-shadow': 'inset 3px 3px 0 #ffffff, inset -3px -3px 0 #555555, 0 22px 60px rgba(0, 0, 0, 0.72)',
    '--inv-blur': 'none',
    '--ctab-bg': '#a8a8a8',
    '--ctab-border': '#373737',
    '--machine-bg': '#c6c6c6',
  },
  customCss: `
html[data-skin="mc-classic"] .app {
  background-color: var(--bg);
  background-image:
    linear-gradient(45deg, rgba(255, 255, 255, 0.016) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(255, 255, 255, 0.016) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(0, 0, 0, 0.14) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(0, 0, 0, 0.14) 75%);
  background-size: 32px 32px;
  background-position: 0 0, 0 16px, 16px -16px, -16px 0;
}
html[data-skin="mc-classic"] ::-webkit-scrollbar-thumb {
  background: #4e4841;
  border-radius: 0;
  border: 1px solid #1b1816;
}
html[data-skin="mc-classic"] ::-webkit-scrollbar-thumb:hover {
  background: #6a6258;
}
html[data-skin="mc-classic"] .topbar {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  border-bottom: 2px solid #0e0c0b;
  box-shadow: inset 0 -1px 0 rgba(255, 255, 255, 0.06);
}
html[data-skin="mc-classic"] .app.world-mode .topbar {
  background: rgba(28, 25, 23, 0.9);
  border-bottom-color: #141210;
}
html[data-skin="mc-classic"] .brand-logo {
  border-radius: 2px;
  background: linear-gradient(180deg, #52a535 0%, #52a535 42%, #7c5234 42%, #593b25 100%);
  box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.35), inset -1px -1px 0 rgba(0, 0, 0, 0.45);
}
html[data-skin="mc-classic"] button {
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.55);
}
html[data-skin="mc-classic"] button:active:not(:disabled) {
  box-shadow: inset -2px -2px 0 rgba(255, 255, 255, 0.16), inset 2px 2px 0 rgba(0, 0, 0, 0.55);
}
html[data-skin="mc-classic"] button.primary {
  background: linear-gradient(180deg, #43942d, #337721);
  border-color: #132c0c;
  color: #ffffff;
  box-shadow: inset 2px 2px 0 #76cf59, inset -2px -2px 0 #214e15;
}
html[data-skin="mc-classic"] button.primary:hover:not(:disabled) {
  filter: none;
  background: linear-gradient(180deg, #4da834, #3b8827);
}
html[data-skin="mc-classic"] button.danger {
  background: linear-gradient(180deg, #a62c2c, #801e1e);
  border-color: #2c0909;
  color: #fff2f2;
  box-shadow: inset 2px 2px 0 rgba(255, 168, 168, 0.3), inset -2px -2px 0 rgba(0, 0, 0, 0.55);
}
html[data-skin="mc-classic"] button.danger:hover:not(:disabled) {
  background: linear-gradient(180deg, #c23636, #962525);
  border-color: #2c0909;
  color: #ffffff;
}
html[data-skin="mc-classic"] button.ghost {
  text-shadow: none;
  box-shadow: none;
}
html[data-skin="mc-classic"] .seg {
  border-radius: 2px;
  border-color: #141210;
  box-shadow: inset 1px 1px 0 rgba(0, 0, 0, 0.5);
}
html[data-skin="mc-classic"] .seg > button {
  border-radius: 2px;
  text-shadow: none;
}
html[data-skin="mc-classic"] .seg > button.active {
  background: #337721;
  color: #ffffff;
  box-shadow: inset 1px 1px 0 #76cf59, inset -1px -1px 0 #1c4412;
}
html[data-skin="mc-classic"] .badge {
  border-radius: 2px;
}
html[data-skin="mc-classic"] .sim-tag {
  background: rgba(145, 76, 214, 0.2);
  color: #e4c7ff;
  border-color: rgba(176, 118, 238, 0.45);
}
html[data-skin="mc-classic"] .popover-list {
  background: #211e1b;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  border: 2px solid #141210;
  border-radius: 2px;
  box-shadow: inset 2px 2px 0 rgba(255, 255, 255, 0.08), inset -2px -2px 0 rgba(0, 0, 0, 0.5), 0 12px 32px rgba(0, 0, 0, 0.65);
}
html[data-skin="mc-classic"] .panel-header {
  background: #211e1b;
  border-bottom-color: #453f39;
}
html[data-skin="mc-classic"] .side {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  border-left: 2px solid #0e0c0b;
}
html[data-skin="mc-classic"] .console-nav {
  border-right: 2px solid #0e0c0b;
}
html[data-skin="mc-classic"] .nav-inst-card {
  background: #23201d;
  border-color: #453f39;
  box-shadow: inset 2px 2px 0 rgba(255, 255, 255, 0.06), inset -2px -2px 0 rgba(0, 0, 0, 0.45);
}
html[data-skin="mc-classic"] .nav-item {
  text-shadow: none;
}
html[data-skin="mc-classic"] .nav-item[aria-pressed="true"],
html[data-skin="mc-classic"] .nav-item[aria-pressed="true"]:hover:not(:disabled) {
  background: rgba(51, 119, 33, 0.28);
  border-color: #52a535;
}
html[data-skin="mc-classic"] .nav-item[aria-pressed="true"]::before {
  border-radius: 0;
  background: #5ce69a;
}
html[data-skin="mc-classic"] .nav-item .nav-meta {
  border-radius: 2px;
  background: rgba(0, 0, 0, 0.32);
}
html[data-skin="mc-classic"] .card,
html[data-skin="mc-classic"] .console-card,
html[data-skin="mc-classic"] .chat.console-chat,
html[data-skin="mc-classic"] .diag-kpi-tile,
html[data-skin="mc-classic"] .mcp-kpi-tile,
html[data-skin="mc-classic"] .settings-kpi-tile {
  background: #24211e;
  border: 2px solid #453f39;
  box-shadow: var(--card-shadow);
}
html[data-skin="mc-classic"] .bento-hero {
  background: radial-gradient(480px 180px at 100% 0%, rgba(82, 165, 53, 0.14), transparent 65%), #26231f;
  border-color: #554e46;
}
html[data-skin="mc-classic"] .settings-nav {
  background: #211e1b;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  border: 2px solid #453f39;
  border-radius: 2px;
}
html[data-skin="mc-classic"] .settings-nav a {
  border-radius: 2px;
}
html[data-skin="mc-classic"] .task-editor-bar {
  background: #211e1b;
}
html[data-skin="mc-classic"] .task-list-item.sel {
  background: rgba(51, 119, 33, 0.24);
  border-color: #52a535;
}
html[data-skin="mc-classic"] .task-list-item.sel::before {
  border-radius: 0;
  background: #5ce69a;
}
html[data-skin="mc-classic"] .gnode {
  border-radius: 2px;
  background: var(--gnode-bg);
  border: 2px solid #4b453f;
  box-shadow: inset 2px 2px 0 rgba(255, 255, 255, 0.08), inset -2px -2px 0 rgba(0, 0, 0, 0.5), 0 4px 10px rgba(0, 0, 0, 0.45);
}
html[data-skin="mc-classic"] .gnode::before {
  border-radius: 0;
}
html[data-skin="mc-classic"] .gnode.start {
  border-radius: 2px;
}
html[data-skin="mc-classic"] .flow-toolbar,
html[data-skin="mc-classic"] .flow-legend,
html[data-skin="mc-classic"] .flow-event-chip {
  border-radius: 2px;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html[data-skin="mc-classic"] .flow-group,
html[data-skin="mc-classic"] .flow-group-tag {
  border-radius: 2px;
}
html[data-skin="mc-classic"] .resource-dropzone {
  background: radial-gradient(360px 120px at 50% 0%, rgba(82, 165, 53, 0.11), transparent 70%), var(--list-bg);
}
html[data-skin="mc-classic"] .resource-dropzone:hover,
html[data-skin="mc-classic"] .resource-dropzone:focus-within {
  background: radial-gradient(360px 140px at 50% 0%, rgba(82, 165, 53, 0.2), transparent 75%), var(--list-bg);
}
html[data-skin="mc-classic"] .theme-card.on {
  border-color: #5ce69a;
  box-shadow: 0 0 0 1px #5ce69a, inset 2px 2px 0 rgba(92, 230, 154, 0.2);
}
html[data-skin="mc-classic"] .theme-sw {
  border-radius: 2px;
}
html[data-skin="mc-classic"] .hud-card,
html[data-skin="mc-classic"] .hud-controls {
  border-radius: 2px;
  border-width: 2px;
}
html[data-skin="mc-classic"] .hud-controls button {
  border-radius: 2px;
  text-shadow: none;
}
html[data-skin="mc-classic"] .aim-label {
  border-radius: 2px;
  border: 2px solid #5000ff;
  color: #ffffff;
  box-shadow: 0 0 0 2px #100010, 0 6px 18px rgba(0, 0, 0, 0.65);
}
html[data-skin="mc-classic"] .aim-label .muted {
  color: #c4b5fd;
}
html[data-skin="mc-classic"] .chat.open .chat-log,
html[data-skin="mc-classic"] .chat-input,
html[data-skin="mc-classic"] .chat-matches {
  border-radius: 2px;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html[data-skin="mc-classic"] .chat.open .chat-log {
  background: rgba(16, 14, 13, 0.86);
  border: 2px solid #453f39;
}
html[data-skin="mc-classic"] .chat-line {
  border-radius: 0;
}
html[data-skin="mc-classic"] .hotbar {
  box-shadow: inset 2px 2px 0 rgba(255, 255, 255, 0.14), inset -2px -2px 0 rgba(0, 0, 0, 0.65), 0 6px 18px rgba(0, 0, 0, 0.6);
}
html[data-skin="mc-classic"] .slot:hover {
  background: #a6a6a6;
  border-color: #ffffff;
}
html[data-skin="mc-classic"] .slot.picking {
  background: rgba(82, 165, 53, 0.42);
  border-color: #5ce69a;
}
html[data-skin="mc-classic"] .slot.pend::after {
  background: rgba(255, 255, 255, 0.32);
}
html[data-skin="mc-classic"] .invwin h4 {
  border-bottom: 2px solid #8b8b8b;
}
html[data-skin="mc-classic"] .invwin button {
  background: #9e9e9e;
  color: #202020;
  border-color: #373737;
  text-shadow: none;
  box-shadow: inset 2px 2px 0 #dfdfdf, inset -2px -2px 0 #555555;
}
html[data-skin="mc-classic"] .invwin button:hover:not(:disabled) {
  background: #b2b2b2;
  border-color: #181818;
}
html[data-skin="mc-classic"] .invwin button.primary {
  background: linear-gradient(180deg, #43942d, #337721);
  color: #ffffff;
  border-color: #132c0c;
  text-shadow: 0 1px 0 rgba(0, 0, 0, 0.55);
  box-shadow: inset 2px 2px 0 #76cf59, inset -2px -2px 0 #214e15;
}
html[data-skin="mc-classic"] .invwin input {
  background: #2b2b2b;
  color: #f5f5f5;
  border: 2px solid #181818;
  box-shadow: inset 1px 1px 0 #141414;
}
html[data-skin="mc-classic"] .invwin .craft-arrow {
  color: #404040;
}
html[data-skin="mc-classic"] .invwin .unsynced {
  background: #f8d7da;
  border-color: #a92828;
  color: #781212;
}
html[data-skin="mc-classic"] .invwin .armor-col > .slot:not(:has(.item))::before {
  color: rgba(45, 45, 45, 0.58);
}
html[data-skin="mc-classic"] .slotgrid.creative-grid {
  background: #9e9e9e;
  border: 2px solid #555555;
  box-shadow: inset 2px 2px 0 #555555, inset -2px -2px 0 #dfdfdf;
}
html[data-skin="mc-classic"] .ctab {
  color: #202020;
  box-shadow: inset 2px 2px 0 #d4d4d4, inset -2px -2px 0 #555555;
}
html[data-skin="mc-classic"] .ctab:hover {
  background: #bdbdbd;
  border-color: #181818;
}
html[data-skin="mc-classic"] .ctab.active {
  background: #c6c6c6;
  border-color: #181818;
  box-shadow: inset 2px 2px 0 #ffffff, inset -2px -2px 0 #767676;
}
html[data-skin="mc-classic"] .slot.destroy {
  background: #a46868;
  border-color: #552828;
  color: #fff2f2;
}
html[data-skin="mc-classic"] .slot.destroy:hover {
  background: #bd7474;
  border-color: #7f1d1d;
}
html[data-skin="mc-classic"] .machine.plain {
  border: 2px solid #181818;
  box-shadow: inset 2px 2px 0 #ffffff, inset -2px -2px 0 #555555;
}
html[data-skin="mc-classic"] .machine .mbutton {
  background: #8b8b8b;
  color: #f8f8f8;
  border: 2px solid #181818;
  border-radius: 0;
  text-shadow: 1px 1px 0 #383838;
  box-shadow: inset 2px 2px 0 #c6c6c6, inset -2px -2px 0 #555555;
}
html[data-skin="mc-classic"] .machine .mbutton:hover:not(:disabled) {
  background: #7b88c0;
  border-color: #181818;
  box-shadow: inset 2px 2px 0 #bdc6f0, inset -2px -2px 0 #424c78;
}
html[data-skin="mc-classic"] .machine .mbutton:disabled {
  background: #6c6c6c;
  color: #a8a8a8;
  box-shadow: none;
}
html[data-skin="mc-classic"] .machine .mtext {
  background: #141414;
  color: #ffffff;
  border: 2px solid #555555;
  border-radius: 0;
}
html[data-skin="mc-classic"] .machine .mgauge-frame {
  border: 1px solid #373737;
  background: #686868;
  border-radius: 0;
}
html[data-skin="mc-classic"] .tooltip {
  background: rgba(16, 0, 16, 0.94);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  color: #ffffff;
  border: 2px solid #28007f;
  border-radius: 2px;
  box-shadow: inset 0 0 0 2px #5000ff, 0 0 0 2px #100010, 0 10px 24px rgba(0, 0, 0, 0.72);
}
`,
};

registerSkin(mcClassicSkin);

export default mcClassicSkin;

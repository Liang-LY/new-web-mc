// Backwards-compatible theme facade backed by the extensible Skin Plugin System (`./skin`).
export {
  DEFAULT_SKIN_ID as DEFAULT_THEME,
  applySkin as applyTheme,
  getSkin,
  listSkins,
  onSkinsChange,
  registerSkin,
  resolveSkinId as themeOf,
  unregisterSkin,
  type SkinDefinition,
  type SkinDefinition as ThemeInfo,
  type SkinPluginApi,
  type SkinTokenKey,
  type SkinTokens,
} from './skin';
import { listSkins } from './skin';

export type ThemeId = string;
/** Static snapshot at load; dynamic UI pickers subscribe via `listSkins()` / `onSkinsChange()`. */
export const THEMES = listSkins();

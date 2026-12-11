// UI skins & backwards-compatible theme facade tests.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  THEMES,
  DEFAULT_THEME,
  themeOf,
  applyTheme,
  listSkins,
  getSkin,
  registerSkin,
  unregisterSkin,
  onSkinsChange,
} from '../../src/web/theme';

const registeredIds: string[] = [];

afterEach(() => {
  for (const id of registeredIds.splice(0)) unregisterSkin(id);
});

describe('ui themes & extensible skin API', () => {
  it('keeps obsidian default ("now") as flagship skin and falls back cleanly for unknown/legacy ids', () => {
    const ids = THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEFAULT_THEME).toBe('now');
    expect(ids).toContain('now');
    expect(themeOf(undefined)).toBe('now');
    expect(themeOf('nope')).toBe('now');
    expect(themeOf('light')).toBe('now');
  });

  it('registers, applies, notifies, and unregisters runtime plugin skins', () => {
    const onChange = vi.fn();
    const unsub = onSkinsChange(onChange);

    const custom = registerSkin({
      id: 'glacier-test',
      name: '冰川测试皮肤',
      desc: '测试扩展接口',
      appearance: 'light',
      preview: { bg: '#f8fafc', panel: '#ffffff', accent: '#2563eb' },
      tokens: { '--bg': '#f8fafc', '--accent': '#2563eb' },
    });
    registeredIds.push(custom.id);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(listSkins().some((s) => s.id === 'glacier-test')).toBe(true);
    expect(getSkin('glacier-test')?.appearance).toBe('light');
    expect(themeOf('glacier-test')).toBe('glacier-test');

    const root = { dataset: {} as DOMStringMap };
    expect(applyTheme('glacier-test', root)).toBe('glacier-test');
    expect(root.dataset.theme).toBe('glacier-test');
    expect(root.dataset.skin).toBe('glacier-test');

    applyTheme('now', root);
    expect(root.dataset.theme).toBeUndefined();
    expect(root.dataset.skin).toBeUndefined();

    // Built-in default skin cannot be removed; custom skins can.
    expect(unregisterSkin('now')).toBe(false);
    expect(unregisterSkin('glacier-test')).toBe(true);
    expect(themeOf('glacier-test')).toBe('now');
    unsub();
  });

  it('keeps themes.css and main.tsx stylesheet order intact', () => {
    const css = readFileSync('src/web/styles/themes.css', 'utf8');
    expect(css).toContain('html[data-skin="<id>"]');
    expect(readFileSync('src/web/main.tsx', 'utf8')).toMatch(/import '\.\/styles\/app\.css';\s*import '\.\/styles\/themes\.css';/);
  });
});

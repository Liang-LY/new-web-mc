import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyAdoptedVersions, ModVersionOverrideStore, parseVersionRequirements } from '../../src/server/forge/mod-version-adopt';

describe('服务器版本要求解析', () => {
  it('解析 1.12.2 的 Server Mod rejections（保留服务器大小写，去掉结尾句号）', () => {
    const text = '被服务器断开: 连接 登录大区 时被断开：Server Mod rejections:\nMagicBees: Requires version 1.0 but client has 1.12.2-kedition-0.1.0.';
    const reqs = parseVersionRequirements(text);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toEqual({ modid: 'MagicBees', required: '1.0', actual: '1.12.2-kedition-0.1.0' });
  });

  it('支持 “or above” 写法，并能一次解析多条', () => {
    const text = 'Mod rejections:\nfoo: Requires version 1.5.5 or above, but client has 1.2.\nbar: Requires version 2.0 but the client has 1.9';
    const reqs = parseVersionRequirements(text);
    expect(reqs.map((r) => [r.modid, r.required, r.actual])).toEqual([
      ['foo', '1.5.5', '1.2'],
      ['bar', '2.0', '1.9'],
    ]);
  });

  it('平台 modid 与未解析占位符不改写', () => {
    const text = 'rejections:\nforge: Requires version 14.23.5 but client has 14.23.4.\nminecraft: Requires version 1.12.2 but client has 1.12.1.\nweird: Requires version ${version} but client has 1.0';
    expect(parseVersionRequirements(text)).toEqual([]);
  });

  it('普通踢出（非版本原因）返回空', () => {
    expect(parseVersionRequirements('You are not whitelisted on this server!')).toEqual([]);
  });
});

describe('应用已记录的版本覆盖', () => {
  it('按 modid 忽略大小写替换，并给出 from/to', () => {
    const mods = [{ modid: 'magicbees', version: '1.12.2-kedition-0.1.0' }, { modid: 'botania', version: '1.10-354' }];
    const { mods: out, applied } = applyAdoptedVersions(mods, { MagicBees: '1.0' });
    expect(out).toEqual([{ modid: 'magicbees', version: '1.0' }, { modid: 'botania', version: '1.10-354' }]);
    expect(applied).toEqual([{ modid: 'magicbees', from: '1.12.2-kedition-0.1.0', to: '1.0' }]);
    // 不改入参
    expect(mods[0]!.version).toBe('1.12.2-kedition-0.1.0');
  });

  it('版本已经一致时不产生改动', () => {
    const { applied } = applyAdoptedVersions([{ modid: 'magicbees', version: '1.0' }], { magicbees: '1.0' });
    expect(applied).toEqual([]);
  });
});

describe('覆盖表落盘', () => {
  it('同一 modid 重复写入返回 false，保存后能重新读回', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-adopt-'));
    const file = path.join(dir, 'mod-version-overrides.json');
    try {
      const a = new ModVersionOverrideStore(file);
      expect(a.set('inst_1', 'MagicBees', '1.0')).toBe(true);
      expect(a.set('inst_1', 'magicbees', '1.0')).toBe(false);
      a.save();
      const b = new ModVersionOverrideStore(file);
      expect(b.get('inst_1')).toEqual({ MagicBees: '1.0' });
      expect(b.get('inst_2')).toEqual({});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('文件损坏时退回空表，不影响连接', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-adopt-'));
    const file = path.join(dir, 'mod-version-overrides.json');
    try {
      fs.writeFileSync(file, '{ not json');
      expect(new ModVersionOverrideStore(file).get('x')).toEqual({});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from 'vitest';
import { parseMcmodJson } from '../../src/server/forge/client-mods';

describe('mcmod.info 宽松解析', () => {
  it('接受字符串内含原始控制字符的 mcmod.info（如 Iron Chests）', () => {
    const raw = '[{"modid":"ironchest","name":"Iron\u0001Chests","version":"1.12.2-7.0.0.1"}]';
    const v = parseMcmodJson(raw) as Array<{ modid: string; version: string }>;
    expect(v[0].modid).toBe('ironchest');
    expect(v[0].version).toBe('1.12.2-7.0.0.1');
  });

  it('仍能解析带 BOM 的标准 JSON', () => {
    const v = parseMcmodJson('\uFEFF[{"modid":"x","version":"1.0"}]') as Array<{ modid: string }>;
    expect(v[0].modid).toBe('x');
  });
});

describe('mcmod.info 非法 JSON 的字段抽取', () => {
  it('authorList 含未加引号的值时仍能取到 modid 与 version（如 MekanismEcoEnergistics）', () => {
    const raw = '[{\n "modid": "mekanismecoenergistics",\n "version": "1.5.3",\n "authorList": [AETERNAL]\n}]';
    const v = parseMcmodJson(raw) as Array<{ modid: string; version: string }>;
    expect(v[0].modid).toBe('mekanismecoenergistics');
    expect(v[0].version).toBe('1.5.3');
  });
});

// Browser-side state rules: the world mirror must not mix block info of two instances; diagnostics are readable.
import { describe, expect, it } from 'vitest';
import { world } from '../../src/web/state/world';
import { diagRows } from '../../src/web/components/diagFormat';

const info = (reg: string) => ({ name: reg, reg, collision: 'full' as const, color: '#808080' });

describe('world mirror block info', () => {
  it('is dropped when the page switches to another instance (state ids differ per server)', () => {
    world.reset('inst_a', 0);
    world.addBlockInfo({ 2656: info('chisel:cloud') });
    expect(world.info.get(2656)?.reg).toBe('chisel:cloud');
    world.reset('inst_b', 0);
    expect(world.info.size).toBe(0);
  });
  it('is kept for the same instance (dimension change / reconnect), the backend does not resend known states', () => {
    world.reset('inst_c', 0);
    world.addBlockInfo({ 16: info('minecraft:stone') });
    world.reset('inst_c', -1);
    expect(world.info.get(16)?.reg).toBe('minecraft:stone');
    expect(world.chunks.size).toBe(0);
  });
});

describe('diagnostics rows', () => {
  it('labels known keys in Chinese, formats time/units/empty error, hides values shown elsewhere, keeps unknown keys', () => {
    const rows = diagRows({ columns: 169, worldMB: 7.4, lastError: '', serverTime: 1000, wsBuffered: 0, mcLatencyMs: 3, fooBar: 1 }, (ms) => `T${ms}`);
    expect(rows).toEqual([
      ['columns', '已加载区块列', '169'],
      ['worldMB', '世界数据内存', '7.4 MB'],
      ['lastError', '最近错误', '无'],
      ['serverTime', '后端时间', 'T1000'],
      ['fooBar', 'fooBar', '1'],
    ]);
  });
});

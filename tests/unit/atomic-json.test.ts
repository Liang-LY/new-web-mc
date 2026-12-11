import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic, writeRawAtomicAsync } from '../../src/server/store/atomic-json';
import { JsonStore } from '../../src/server/store/persist';
import { ModVersionOverrideStore } from '../../src/server/forge/mod-version-adopt';

const dirs: string[] = [];
function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-atomic-'));
  dirs.push(dir);
  return path.join(dir, 'state.json');
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('atomic JSON persistence', () => {
  it('has replaced the destination before another JS turn can follow the final commit check', async () => {
    const file = tempFile();
    fs.writeFileSync(file, 'old');
    const observed: string[] = [];
    const committed = await writeRawAtomicAsync(file, 'new', () => {
      queueMicrotask(() => observed.push(fs.readFileSync(file, 'utf8')));
      return true;
    });
    expect(committed).toBe(true);
    expect(observed.at(-1)).toBe('new');
  });

  it('keeps an earlier queued save eligible when a newer synchronous replacement fails', async () => {
    const file = tempFile();
    const store = new JsonStore(file, () => 0);
    store.save(1);
    const pending = store.saveAsync(2);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('replacement denied'); });
    expect(() => store.save(3)).toThrow('replacement denied');
    await pending;
    expect(store.load()).toBe(2);
  });

  it('keeps the previous data readable if replacement fails and permits a later retry', () => {
    const file = tempFile();
    const store = new JsonStore(file, () => ({ count: 0 }));
    store.save({ count: 3 });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('replacement denied'); });
    expect(() => store.save({ count: 4 })).toThrow('replacement denied');
    expect(store.load()).toEqual({ count: 3 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['state.json']);
    rename.mockRestore();
    store.save({ count: 4 });
    expect(store.load()).toEqual({ count: 4 });
  });

  it('does not truncate saved mod versions when replacement fails', () => {
    const file = tempFile();
    const store = new ModVersionOverrideStore(file);
    store.set('instance-a', 'ExampleMod', '1.0');
    store.save();
    store.set('instance-a', 'ExampleMod', '2.0');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('replacement denied'); });
    expect(() => store.save()).toThrow('replacement denied');
    expect(new ModVersionOverrideStore(file).get('instance-a')).toEqual({ ExampleMod: '1.0' });
  });

  it('preserves the destination when the new value cannot be serialized', () => {
    const file = tempFile();
    writeJsonAtomic(file, { count: 2 });
    expect(() => writeJsonAtomic(file, { unsupported: 1n })).toThrow();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ count: 2 });
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { writeRawAtomicAsync, writeRawAtomicSync } from './atomic-json.js';

/** Atomic JSON persistence: write tmp + fsync + rename. Corrupt files are quarantined, not silently reset. */
export class JsonStore<T> {
  private writeGen = 0;
  private committedGen = 0;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private file: string, private fallback: () => T) {}
  load(): T {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      return JSON.parse(raw) as T;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') return this.fallback();
      const q = `${this.file}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.file, q); } catch { /* ignore */ }
      throw new Error(`数据文件损坏，已隔离到 ${path.basename(q)}: ${err.message}`);
    }
  }
  save(v: T) {
    const g = ++this.writeGen;
    const contents = JSON.stringify(v, null, 1);
    writeRawAtomicSync(this.file, contents);
    this.committedGen = g;
  }
  saveAsync(v: T): Promise<void> {
    const gen = ++this.writeGen;
    const contents = JSON.stringify(v, null, 1);
    const run = async () => {
      const committed = await writeRawAtomicAsync(this.file, contents, () => gen > this.committedGen);
      if (committed) this.committedGen = Math.max(this.committedGen, gen);
    };
    const p = this.writeChain.then(run, run);
    this.writeChain = p.catch(() => undefined);
    return p;
  }
}

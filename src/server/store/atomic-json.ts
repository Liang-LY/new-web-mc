import fs from 'node:fs';
import path from 'node:path';

let syncTmpSeq = 0;
let asyncTmpSeq = 0;

/** Replace a JSON file only after its complete contents have been flushed. */
export function writeJsonAtomic(file: string, value: unknown, space = 1, newline = false): void {
  const contents = JSON.stringify(value, null, space) + (newline ? '\n' : '');
  writeRawAtomicSync(file, contents);
}

export function writeRawAtomicSync(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-s${++syncTmpSeq}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, contents, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code === 'EPERM' || code === 'EACCES') && attempt < 4) {
          const until = performance.now() + (attempt + 1) * 0.5;
          while (performance.now() < until) { /* brief yield for concurrent Windows MoveFileExW */ }
          continue;
        }
        throw err;
      }
    }
  } finally {
    // A failed write/rename leaves the previous destination intact.
    fs.rmSync(tmp, { force: true });
  }
}

/** Prepare and flush the temporary file asynchronously, then commit in one JS turn. */
export async function writeJsonAtomicAsync(
  file: string,
  value: unknown,
  space = 1,
  newline = false,
  shouldCommit?: () => boolean,
): Promise<void> {
  const contents = JSON.stringify(value, null, space) + (newline ? '\n' : '');
  await writeRawAtomicAsync(file, contents, shouldCommit);
}

export async function writeRawAtomicAsync(
  file: string,
  contents: string,
  shouldCommit?: () => boolean,
): Promise<boolean> {
  if (shouldCommit && !shouldCommit()) return false;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++asyncTmpSeq}`;
  let committed = false;
  try {
    const handle = await fs.promises.open(tmp, 'w');
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (shouldCommit && !shouldCommit()) return false;
    // A synchronous save must not land between the generation check and replacement.
    fs.renameSync(tmp, file);
    committed = true;
    return true;
  } finally {
    if (!committed) await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
  }
}

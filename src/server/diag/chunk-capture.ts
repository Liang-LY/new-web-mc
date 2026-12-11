import fs from 'node:fs';
import path from 'node:path';

/** Best effort, opt-in capture for malformed legacy PC chunk sections. */
let captured = 0;
const LIMIT = 3;

export interface FailedChunkCapture {
  x: number;
  z: number;
  groundUp: boolean;
  bitMap: number;
  skyLightSent: boolean;
  chunkData: Buffer;
  error: string;
}

export function captureFailedChunk(input: FailedChunkCapture): void {
  if (process.env.MC_CAPTURE_CHUNK_ERRORS !== '1' || captured >= LIMIT) return;
  // Reserve the slot before I/O so concurrent failures cannot exceed the cap.
  captured++;
  try {
    const root = path.resolve(process.cwd(), process.env.MC_LOG_DIR || 'logs');
    const dir = path.join(root, 'chunk-errors');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `chunk-${stamp}-${captured}-${input.x}-${input.z}.json`;
    const payload = {
      format: 'new-web-mc-chunk-error-v1',
      capturedAt: new Date().toISOString(),
      x: input.x,
      z: input.z,
      groundUp: input.groundUp,
      bitMap: input.bitMap,
      skyLightSent: input.skyLightSent,
      chunkDataLength: input.chunkData.length,
      error: input.error,
      chunkDataBase64: input.chunkData.toString('base64'),
    };
    fs.writeFileSync(path.join(dir, filename), `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx' });
  } catch {
    // Diagnostics must never change chunk parsing behavior.
  }
}

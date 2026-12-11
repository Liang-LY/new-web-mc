import { BINARY_CHUNK_FRAME_TYPE, decodeBinaryChunkFrame } from '../../src/web/state/world';

export function inspectChunk(payload: Buffer) {
  if (payload[0] !== BINARY_CHUNK_FRAME_TYPE) return null;
  const chunk = decodeBinaryChunkFrame(Uint8Array.from(payload).buffer);
  if (!chunk) throw new Error('区块帧的头部、节目录或方块数据不完整');
  return { instanceId: chunk.instanceId, x: chunk.x, z: chunk.z, full: chunk.full,
    floorState: chunk.sections.find(s => s.y === 0)?.section[0] };
}

/** Compare the received bytes directly, including invalid UTF-8 surrounding a credential. */
export function frameContainsSecret(payload: string | Buffer, secrets: readonly Buffer[]) {
  const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
  return secrets.some(secret => secret.length > 0 && bytes.includes(secret));
}

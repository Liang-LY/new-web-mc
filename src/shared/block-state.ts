export type ChunkSection = Uint16Array | Uint32Array;

// Keep the original state key for 4-bit metadata, including extended block IDs.
// NotEnoughIDs uses 15-bit IDs and 16-bit metadata. Tag the upper range to avoid collisions.
export function packBlockState(id: number, meta: number): number {
  if (id === 0) return 0;
  return meta <= 15 ? id * 16 + meta : 0x80000000 + id * 65536 + meta;
}

export function blockIdOf(state: number): number {
  return state >= 0x80000000 ? (state >>> 16) & 0x7fff : state >>> 4;
}

export function blockMetaOf(state: number): number {
  return state & (state >= 0x80000000 ? 0xffff : 15);
}

/** Insert a state without truncating it when a previously narrow section gains a wide state. */
export function putBlockState(section: ChunkSection | null, index: number, state: number): ChunkSection {
  if (!section) section = state > 0xffff ? new Uint32Array(4096) : new Uint16Array(4096);
  else if (state > 0xffff && section instanceof Uint16Array) section = new Uint32Array(section);
  section[index] = state;
  return section;
}

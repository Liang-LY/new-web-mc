import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BINARY_CHUNK_FRAME_TYPE, decodeBinaryChunkFrame, world } from '../../src/web/state/world';
import { handleBinaryServerMessage, handleServerMessage, useStore } from '../../src/web/state/store';
import { packBlockState } from '../../src/shared/block-state';
import { getWorkerInfoCount, getWorkerSolidBufCapVerts, handleWorkerMessage, type MeshChunkOut } from '../../src/web/three/mesher.worker';
import { bindHoverSink, clearHoverFor, setHoverFor, virtualGridRange } from '../../src/web/components/Inventory';
import { logEntryKey } from '../../src/web/components/DebugPanel';
import { createChunkGroup, ItemIconLibrary, raycast, reconcileEntityDelta, type EntityReconcileContext } from '../../src/web/three/World3D';
import { disposeMobGeoCache, MobModel, MobTextures } from '../../src/web/three/mobModels';
import { EquipLibrary, type SkinLibrary } from '../../src/web/three/playerModel';
import type { EntityView, ItemStack } from '../../src/shared/types';
import type { LogEntry } from '../../src/shared/messages';

function encodeBinaryChunkFrame(opts: {
  instanceId: string;
  x: number;
  z: number;
  full?: boolean;
  sections: { y: number; bits: 16 | 32; data: Uint16Array | Uint32Array }[];
}): ArrayBuffer {
  const idBytes = new TextEncoder().encode(opts.instanceId);
  const idLen = idBytes.byteLength;
  const headerOffset = (2 + idLen + 3) & ~3;
  const dirOffset = headerOffset + 12;
  const dataOffset = dirOffset + opts.sections.length * 4;
  let totalBytes = dataOffset;
  for (const s of opts.sections) totalBytes += s.bits === 32 ? 16384 : 8192;

  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  u8[0] = BINARY_CHUNK_FRAME_TYPE;
  u8[1] = idLen;
  u8.set(idBytes, 2);

  dv.setInt32(headerOffset, opts.x, true);
  dv.setInt32(headerOffset + 4, opts.z, true);
  dv.setUint16(headerOffset + 8, opts.sections.length, true);
  dv.setUint16(headerOffset + 10, opts.full ? 1 : 0, true);

  let off = dataOffset;
  opts.sections.forEach((s, i) => {
    const dir = dirOffset + i * 4;
    dv.setUint16(dir, s.y, true);
    u8[dir + 2] = s.bits;
    u8[dir + 3] = 0;
    if (s.bits === 32) {
      for (let k = 0; k < 4096; k++) dv.setUint32(off + k * 4, s.data[k]!, true);
      off += 16384;
    } else {
      for (let k = 0; k < 4096; k++) dv.setUint16(off + k * 2, s.data[k]!, true);
      off += 8192;
    }
  });
  return buf;
}

function runMesh(cx: number, cz: number): MeshChunkOut & { empty?: boolean } {
  let out: any = null;
  handleWorkerMessage({ t: 'mesh', key: `${cx},${cz}`, cx, cz, gen: 1 }, (msg) => {
    out = msg;
  });
  return out;
}

const voxelIdx = (lx: number, ly: number, lz: number) => ((ly & 15) * 16 + (lz & 15)) * 16 + (lx & 15);

describe('0x01 binary chunk WebSocket frame decoder', () => {
  it('decodes 16-bit and 32-bit sections with strict 4-byte alignment across all UTF-8 instanceId lengths and 1.7.10 NEID states', () => {
    for (const instanceId of ['a', 'ab', 'abc', 'abcd', 'inst_5849383e1a']) {
      const s16 = new Uint16Array(4096);
      s16[voxelIdx(3, 5, 7)] = 16; // stone
      const s32 = new Uint32Array(4096);
      const neidState = packBlockState(4095, 30000); // > 0x80000000 unsigned 32-bit state
      s32[voxelIdx(15, 12, 0)] = neidState;

      const buf = encodeBinaryChunkFrame({
        instanceId,
        x: -17,
        z: 42,
        full: true,
        sections: [
          { y: 0, bits: 16, data: s16 },
          { y: 4, bits: 32, data: s32 },
        ],
      });

      const decoded = decodeBinaryChunkFrame(buf);
      expect(decoded).not.toBeNull();
      expect(decoded!.instanceId).toBe(instanceId);
      expect(decoded!.x).toBe(-17);
      expect(decoded!.z).toBe(42);
      expect(decoded!.full).toBe(true);
      expect(decoded!.sections).toHaveLength(2);
      expect(decoded!.sections[0]!.section).toBeInstanceOf(Uint16Array);
      expect(decoded!.sections[1]!.section).toBeInstanceOf(Uint32Array);
      expect((decoded!.sections[1]!.section.byteOffset & 3)).toBe(0);
      expect(decoded!.sections[0]!.section[voxelIdx(3, 5, 7)]).toBe(16);
      expect(decoded!.sections[1]!.section[voxelIdx(15, 12, 0)]).toBe(neidState);

      // Early instanceId filter skips unrelated instances
      expect(decodeBinaryChunkFrame(buf, 'other_inst')).toBeNull();
      expect(decodeBinaryChunkFrame(buf, instanceId)?.x).toBe(-17);
    }

    // Truncated / non-0x01 frames safely return null without throwing RangeError
    expect(decodeBinaryChunkFrame(new ArrayBuffer(0))).toBeNull();
    expect(decodeBinaryChunkFrame(new Uint8Array([0x02, 0x01, 0x61]).buffer)).toBeNull();
    expect(decodeBinaryChunkFrame(new Uint8Array([0x01, 10, 1, 2, 3]).buffer)).toBeNull();
  });

  it('routes binary chunks into WorldMirror only when worldView is open for the selected instance, and keeps entities out of Zustand', () => {
    useStore.setState({ selected: 'inst_bin', worldView: true });
    world.reset('inst_bin', 0, -64, 384, true);

    const s16 = new Uint16Array(4096);
    s16[voxelIdx(1, 2, 3)] = 32;
    const frame = encodeBinaryChunkFrame({
      instanceId: 'inst_bin',
      x: 2,
      z: -3,
      full: true,
      sections: [{ y: 4, bits: 16, data: s16 }], // y = -64 + 4*16 + 2 = 2
    });
    handleBinaryServerMessage(frame);
    expect(world.get(2 * 16 + 1, 2, -3 * 16 + 3)).toBe(32);

    // 20 TPS entity updates update world.entities without mutating Zustand store state reference
    const prevStoreRef = useStore.getState();
    handleServerMessage({
      type: 'entities',
      instanceId: 'inst_bin',
      upsert: [{ id: 101, kind: 'mob', type: 'Zombie', pos: { x: 4, y: 64, z: 4 }, yaw: 0, pitch: 0 }],
      remove: [],
    });
    expect(useStore.getState()).toBe(prevStoreRef);
    expect(world.entities.get(101)?.type).toBe('Zombie');
    handleServerMessage({ type: 'entities', instanceId: 'inst_bin', upsert: [], remove: [101] });
    expect(world.entities.has(101)).toBe(false);

    useStore.getState().setWorldView(false);
  });
});

describe('mesher.worker 3x3 neighbourhood, Uint16/Uint32 index switch, Guardrail 3 cutout safety, and clearInfo isolation', () => {
  it('culls boundary faces across the 3x3 chunk neighbourhood, merges double-sided plants into solid, and computes tight bounding spheres', () => {
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    handleWorkerMessage({ t: 'atlas', atlas: null }, () => {});
    handleWorkerMessage({
      t: 'info',
      states: {
        16: { name: 'Stone', reg: 'minecraft:stone', collision: 'full', color: '#808080' },
        496: { name: 'Tall Grass', reg: 'minecraft:tallgrass', collision: 'none', color: '#50a030' },
      },
    }, () => {});

    const c0 = new Uint16Array(4096);
    c0[voxelIdx(15, 0, 0)] = 16; // east edge of chunk (0,0) -> world x = 15, y = 0, z = 0
    c0[voxelIdx(5, 1, 5)] = 496; // plant -> 4 quads (24 indices) merged into solid
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections: [c0] }, () => {});

    // Without chunk (1,0), all 6 stone faces + 4 plant quads = 10 quads = 60 indices
    const mAlone = runMesh(0, 0);
    expect(mAlone.solid.idx).toBeInstanceOf(Uint16Array);
    expect(mAlone.solid.idx.length).toBe(10 * 6);
    expect(mAlone.solid.sphere).not.toBeNull();
    expect(mAlone.solid.sphere![3]).toBeGreaterThan(0);

    // Load neighbour chunk (1,0) with adjacent stone at local x=0 -> world (16, 0, 0) occludes +X face of (15, 0, 0)
    const c1 = new Uint16Array(4096);
    c1[voxelIdx(0, 0, 0)] = 16;
    handleWorkerMessage({ t: 'chunk', key: '1,0', sections: [c1] }, () => {});

    const mWithNeighbour = runMesh(0, 0);
    expect(mWithNeighbour.solid.idx.length).toBe(9 * 6); // 5 stone faces + 4 plant quads
  });

  it('switches index buffer from Uint16Array to Uint32Array automatically when vertex count exceeds 65535', () => {
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    handleWorkerMessage({ t: 'atlas', atlas: null }, () => {});
    handleWorkerMessage({
      t: 'info',
      states: {
        16: { name: 'Stone', reg: 'minecraft:stone', collision: 'full', color: '#808080' },
      },
    }, () => {});

    // Checkerboard across 12 sections: 12 * 2048 = 24,576 isolated cubes * 6 faces = 147,456 quads = 589,824 vertices (> 65,535)
    const sections: (Uint16Array | null)[] = new Array(16).fill(null);
    for (let sy = 0; sy < 12; sy++) {
      const sec = new Uint16Array(4096);
      for (let y = 0; y < 16; y++) {
        for (let z = 0; z < 16; z++) {
          for (let x = 0; x < 16; x++) {
            if (((x + y + z) & 1) === 0) sec[voxelIdx(x, y, z)] = 16;
          }
        }
      }
      sections[sy] = sec;
    }
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections }, () => {});

    const res = runMesh(0, 0);
    expect(res.solid.pos.length / 3).toBeGreaterThan(65535);
    expect(res.solid.idx).toBeInstanceOf(Uint32Array);
    // Verify high vertex indices are preserved without 16-bit wraparound
    let maxIdx = 0;
    for (let i = 0; i < res.solid.idx.length; i++) {
      if (res.solid.idx[i]! > maxIdx) maxIdx = res.solid.idx[i]!;
    }
    expect(maxIdx).toBe(res.solid.pos.length / 3 - 1);
  });

  it('Guardrail 3: preserves all sub-box and seam faces for cutout matTex, while culling internal & covered seams on solid and glass', () => {
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    handleWorkerMessage({ t: 'atlas', atlas: { cols: 4, rows: 4 } }, () => {});

    // Two abutting sub-boxes inside one pipe/pane cell: core [0, 0.25, 0.25, 0.5, 0.75, 0.75] + arm [0.5, 0.25, 0.25, 1.0, 0.75, 0.75]
    // They share an internal 0.5x0.5 wall at x=0.5 (2 internal faces), and touch neighbour along x=0 / x=1 (2 seam faces between x=0 and x=1).
    const pipeBoxes = [
      [0, 0.25, 0.25, 0.5, 0.75, 0.75],
      [0.5, 0.25, 0.25, 1.0, 0.75, 0.75],
    ];
    handleWorkerMessage({
      t: 'info',
      states: {
        // 100: cutout textured partial (e.g. iron bars / windowed pipe -> matTex, translucent: false)
        100: { name: 'Cutout Pipe', reg: 'mod:cutout_pipe', collision: 'partial', color: '#ffffff', faces: [0, 0, 0, 0, 0, 0], boxes: pipeBoxes, translucent: false },
        // 200: translucent glass partial (matGlass, translucent: true)
        200: { name: 'Glass Pipe', reg: 'mod:glass_pipe', collision: 'partial', color: '#ffffff', faces: [1, 1, 1, 1, 1, 1], boxes: pipeBoxes, translucent: true },
        // 300: untextured solid partial (matSolid, faces: undefined)
        300: { name: 'Solid Pipe', reg: 'mod:solid_pipe', collision: 'partial', color: '#a0a0a0', boxes: pipeBoxes },
        // 400: untextured bottom slab [0,0,0, 1,0.5,1]
        400: { name: 'Bottom Slab', reg: 'minecraft:stone_slab', collision: 'partial', color: '#999999', boxes: [[0, 0, 0, 1, 0.5, 1]] },
      },
    }, () => {});

    // 1) Cutout `tex` (state 100) placed side-by-side at (0,0,0) and (1,0,0):
    //    2 blocks * 2 boxes * 6 faces = 24 quads; NONE may be culled!
    const secCutout = new Uint16Array(4096);
    secCutout[voxelIdx(0, 0, 0)] = 100;
    secCutout[voxelIdx(1, 0, 0)] = 100;
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections: [secCutout] }, () => {});
    const mCutout = runMesh(0, 0);
    expect(mCutout.tex.idx.length).toBe(24 * 6);

    // 2) Translucent `glass` (state 200) at (0,0,0) and (1,0,0):
    //    Each block culls 2 internal abutting faces (x=0.5), plus 2 shared seam faces between (0,0,0) and (1,0,0) -> 24 - 4 - 2 = 18 quads!
    const secGlass = new Uint16Array(4096);
    secGlass[voxelIdx(0, 0, 0)] = 200;
    secGlass[voxelIdx(1, 0, 0)] = 200;
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections: [secGlass] }, () => {});
    const mGlass = runMesh(0, 0);
    expect(mGlass.glass.idx.length).toBe(18 * 6);

    // 3) Opaque `solid` (state 300) at (0,0,0) and (1,0,0) -> also 18 quads;
    //    Plus two bottom slabs (state 400) stacked VERTICALLY at (5,0,5) and (5,1,5) must NOT cull their horizontal faces (air gap between y=0.5 and y=1.0 -> 12 quads)!
    const secSolid = new Uint16Array(4096);
    secSolid[voxelIdx(0, 0, 0)] = 300;
    secSolid[voxelIdx(1, 0, 0)] = 300;
    secSolid[voxelIdx(5, 0, 5)] = 400;
    secSolid[voxelIdx(5, 1, 5)] = 400;
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections: [secSolid] }, () => {});
    const mSolid = runMesh(0, 0);
    expect(mSolid.solid.idx.length).toBe((18 + 12) * 6);
  });

  it('clears worker infos on cross-instance reset (clearInfo: true) while preserving infos on same-instance dimension change', () => {
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    handleWorkerMessage({
      t: 'info',
      states: {
        2656: { name: 'Mod Block A', reg: 'moda:block', collision: 'full', color: '#112233' },
      },
    }, () => {});
    expect(getWorkerInfoCount()).toBe(1);

    // Same-instance dimension reset (clearInfo: false) preserves block info
    handleWorkerMessage({ t: 'reset', clearInfo: false, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    expect(getWorkerInfoCount()).toBe(1);

    // Cross-instance reset (clearInfo: true) wipes stale FML block state definitions
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    expect(getWorkerInfoCount()).toBe(0);

    // Pure localized name change on WorldMirror does not mark changed=true
    world.reset('inst_lang', 0);
    const events: boolean[] = [];
    const off = world.on((ev) => { if (ev.t === 'blockinfo') events.push(ev.changed); });
    world.addBlockInfo({ 16: { name: 'Stone', reg: 'minecraft:stone', collision: 'full', color: '#808080' } });
    world.addBlockInfo({ 16: { name: '石头', reg: 'minecraft:stone', collision: 'full', color: '#808080' } });
    world.addBlockInfo({ 16: { name: '石头', reg: 'minecraft:stone', collision: 'none', color: '#808080', csrc: 'user' } });
    off();
    expect(events).toEqual([false, false, true]);
  });

  it('clamps virtualized grid startRow when item list shrinks dynamically at deep scrollTop', () => {
    // 120 items = 14 rows (> 108 threshold), while scrollTop is still at 4000px from a prior 1000-item list
    const r = virtualGridRange(120, 4000, 39);
    expect(r.virtualize).toBe(true);
    expect(r.totalRows).toBe(14);
    expect(r.startRow).toBe(3); // maxStartRow = 14 - 11 = 3
    expect(r.endRow).toBe(14);
    expect(r.endRow - r.startRow).toBe(11);
    expect(virtualGridRange(80, 4000, 43).virtualize).toBe(false);

    // Narrow mobile console viewport (rowPitch ~34.2px) aligns startRow accurately at deep scroll
    const narrow = virtualGridRange(450, 1400, 34.2); // 50 rows, row ~40
    expect(narrow.startRow).toBe(38);
    expect(narrow.endRow).toBe(49);
  });

  it.each(['small mesh', 'reset'])('shrinks a peak worker buffer on the next %s', (nextAction) => {
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: 0, worldHeight: 256, isFlattened: false }, () => {});
    handleWorkerMessage({ t: 'atlas', atlas: null }, () => {});
    handleWorkerMessage({
      t: 'info',
      states: { 16: { name: 'Stone', reg: 'minecraft:stone', collision: 'full', color: '#808080' } },
    }, () => {});

    // Extreme 10-section checkerboard expands SOLID_BUF well above 32,768 vertices
    const dense: (Uint16Array | null)[] = new Array(16).fill(null);
    for (let sy = 0; sy < 10; sy++) {
      const sec = new Uint16Array(4096);
      for (let i = 0; i < 4096; i++) {
        const x = i & 15, z = (i >> 4) & 15, y = i >> 8;
        if (((x + y + z) & 1) === 0) sec[i] = 16;
      }
      dense[sy] = sec;
    }
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections: dense }, () => {});
    const peak = runMesh(0, 0);
    expect(peak.solid.pos.length / 3).toBeGreaterThan(100_000);
    expect(getWorkerSolidBufCapVerts()).toBeGreaterThan(32768);
    if (nextAction === 'reset') {
      handleWorkerMessage({ t: 'reset', clearInfo: false, minY: -64, worldHeight: 384 }, () => {});
      expect(getWorkerSolidBufCapVerts()).toBe(2048);
      return;
    }

    // Subsequent normal small chunk (< 4,096 vertices) shrinks SOLID_BUF back to 2,048 vertices
    const small = new Uint16Array(4096);
    small[0] = 16;
    handleWorkerMessage({ t: 'chunk', key: '0,0', sections: [small] }, () => {});
    const next = runMesh(0, 0);
    expect(next.solid.idx.length).toBe(36);
    expect(getWorkerSolidBufCapVerts()).toBe(2048);
  });

  it('preserves adjacent local vertices, bounding spheres and world ray hits near the border at both height limits', () => {
    const x = 29_999_984, cx = x / 16;
    const section = new Uint16Array(4096);
    section[0] = section[1] = 1;
    const high = new Uint16Array(4096);
    high[15 << 8] = 1;
    world.reset('border', 0, -64, 384, true);
    world.addBinaryChunk(cx, 0, [{ y: 0, bits: 16, section }, { y: 23, bits: 16, section: high }]);
    handleWorkerMessage({ t: 'reset', clearInfo: true, minY: -64, worldHeight: 384, isFlattened: true }, () => {});
    handleWorkerMessage({ t: 'info', states: { 1: { name: 'stone', collision: 'full', reg: 'minecraft:stone', color: '#808080' } } }, () => {});
    handleWorkerMessage({ t: 'chunk', key: cx + ',0', sections: world.chunks.get(cx + ',0') }, () => {});
    const mesh = runMesh(cx, 0).solid;
    expect(new Set(mesh.pos.filter((_, i) => i % 3 === 0))).toEqual(new Set([0, 1, 2]));
    expect(mesh.sphere![0]).toBe(1);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(mesh.pos, 3));
    geometry.setIndex(new THREE.BufferAttribute(mesh.idx, 1));
    const rendered = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    const group = createChunkGroup(cx, 0);
    group.add(rendered);
    group.updateMatrixWorld();
    for (const [localX, y] of [[1.5, -64], [0.5, 319]]) {
      const origin = new THREE.Vector3(x + localX, y + 3, 0.5);
      const down = new THREE.Vector3(0, -1, 0);
      const hit = raycast(origin, down, 4);
      expect(hit).toMatchObject({ x: Math.floor(origin.x), y, z: 0 });
      expect(new THREE.Raycaster(origin, down, 0, 4).intersectObject(group)[0]?.point.toArray()).toEqual([origin.x, hit!.point.y, 0.5]);
    }
    geometry.dispose();
    rendered.material.dispose();
  });

  it('remeshes all eight loaded neighbours on column arrival and departure', () => {
    world.reset('ao', 0);
    const neighbours = ['-1,-1','0,-1','1,-1','-1,0','1,0','-1,1','0,1','1,1'];
    for (const key of neighbours) {
      const [x, z] = key.split(',').map(Number);
      world.addChunk(x!, z!, []);
    }
    const events: Set<string>[] = [];
    const off = world.on(e => { if (e.t === 'chunk' || e.t === 'unload') events.push(new Set(e.chunks)); });
    try {
      world.addBinaryChunk(0, 0, []);
      world.removeChunk(0, 0);
      expect(events).toEqual([new Set([...neighbours, '0,0']), new Set(neighbours)]);
    } finally { off(); world.clearRenderData(); }
  });

  it('removes a destroyed model subscriber while another model still waits for the same texture', () => {
    const textures = new MobTextures();
    textures.set('/gui?v=1', ['minecraft:entity/zombie/zombie']);
    let finish!: () => void;
    const loader = vi.spyOn(THREE.TextureLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      const texture = new THREE.Texture({ width: 64, height: 64 } as HTMLImageElement);
      finish = () => onLoad!(texture);
      return texture;
    });
    const called = vi.fn();
    const acquire = textures.acquireMaterial.bind(textures);
    vi.spyOn(textures, 'acquireMaterial').mockImplementation((path, opts, cb) => acquire(path, opts, (...args) => {
      called();
      cb(...args);
    }));
    try {
      const destroyed = new MobModel('zombie', textures), live = new MobModel('zombie', textures);
      destroyed.dispose();
      expect(loader).toHaveBeenCalledTimes(1);
      finish();
      expect(called).toHaveBeenCalledTimes(1);
      expect(live.group.getObjectsByProperty('type', 'Mesh').length).toBeGreaterThan(0);
      live.dispose();
    } finally { loader.mockRestore(); textures.dispose(); disposeMobGeoCache(); }
  });

  it('indexes both chunk encodings and incremental state counts; corners dirty exactly their AO neighbours', () => {
    world.reset('index', 0, -64, 384, true);
    const section = new Uint16Array(4096);
    section[0] = section[1] = 53;
    world.addBinaryChunk(0, 0, [{ y: 0, bits: 16, section }]);
    world.addChunk(2, 0, [{ y: 0, data: Buffer.from(section.buffer).toString('base64') }]);
    const touched: string[][] = [];
    const off = world.on(e => { if (e.t === 'blocks') touched.push(e.chunks); });
    try {
      world.setBlocks([[0, -64, 0, 70000]]);
      expect(new Set(touched.at(-1))).toEqual(new Set(['0,0','-1,0','0,-1','-1,-1']));
      world.setBlocks([[15, 319, 15, 70000]]);
      expect(new Set(touched.at(-1))).toEqual(new Set(['0,0','1,0','0,1','1,1']));
      expect(world.columnsWithStates([53, 70000])).toEqual(new Set(['0,0', '2,0']));
      world.setBlocks([[1, -64, 0, 0]]);
      expect(world.columnsWithStates([53])).toEqual(new Set(['2,0']));
      world.addChunk(2, 0, []);
      expect(world.columnsWithStates([53])).toEqual(new Set());
      world.removeChunk(0, 0);
      expect(world.columnsWithStates([70000])).toEqual(new Set());
    } finally { off(); world.clearRenderData(); }
  });

  it('cleans up cross-kind and cross-type entity reuse without ghost models, syncs fallback mesh material/scale, and handles icon load errors', () => {
    class MemoryMobTextures extends MobTextures {
      acquireCount = 0;
      releaseCount = 0;
      override acquire(_path: string, cb: (t: THREE.Texture) => void) {
        this.acquireCount++;
        const tex = new THREE.Texture({ width: 64, height: 64 } as HTMLImageElement);
        cb(tex);
      }
      override release(_path: string) {
        this.releaseCount++;
      }
    }

    const scene = new THREE.Scene();
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const entityMats = {
      mob: new THREE.MeshBasicMaterial({ color: 0x3a8f3a }),
      player: new THREE.MeshBasicMaterial({ color: 0x3050c0 }),
      item: new THREE.MeshBasicMaterial({ color: 0xf0d040 }),
      object: new THREE.MeshBasicMaterial({ color: 0x999999 }),
    };
    const mobTex = new MemoryMobTextures();
    mobTex.set('api/gui?', ['minecraft:entity/zombie/zombie', 'minecraft:entity/creeper/creeper']);

    const failCallbacks = new Map<string, () => void>();
    const liveEntities = new Map<number, EntityView>();
    let ctx!: EntityReconcileContext;
    const iconLib = new ItemIconLibrary(
      (failedUrl) => {
        const affected: EntityView[] = [];
        for (const [id, o] of ctx.itemSprites) {
          if (o.url === failedUrl) {
            scene.remove(o.sprite);
            iconLib.release(o.url);
            ctx.itemSprites.delete(id);
            const cur = liveEntities.get(id);
            if (cur) affected.push(cur);
          }
        }
        if (affected.length) reconcileEntityDelta(ctx, affected, []);
      },
      (url, _onLoad, onError) => {
        failCallbacks.set(url, onError);
        return new THREE.Texture();
      },
    );
    const innerMat = new THREE.MeshBasicMaterial();
    const outerMat = new THREE.MeshBasicMaterial();
    const fakeSkins = {
      acquire: () => ({ inner: innerMat, outer: outerMat }),
      release: () => {},
    } as unknown as SkinLibrary;
    const equipLib = new EquipLibrary();

    ctx = {
      scene,
      boxGeo,
      entityMats,
      entityMeshes: new Map(),
      otherPlayers: new Map(),
      mobModels: new Map(),
      itemSprites: new Map(),
      skins: fakeSkins,
      equipLib,
      mobTex,
      iconLib,
      getIconsBase: () => 'api/icon?v=1',
      applySkin: () => {},
      syncOtherPlayerEquip: () => {},
    };

    // 1) Spawn EID 50 as Zombie mob
    const eZombie: EntityView = { id: 50, kind: 'mob', type: 'zombie', pos: { x: 1, y: 64, z: 1 } };
    liveEntities.set(50, eZombie);
    reconcileEntityDelta(ctx, [eZombie], []);
    expect(ctx.mobModels.size).toBe(1);
    const zombieGroup = ctx.mobModels.get(50)!.model.group;
    expect(scene.children).toContain(zombieGroup);

    // 2) Same EID 50 reused as Creeper mob (different type) -> old Zombie model disposed & replaced
    const eCreeper: EntityView = { id: 50, kind: 'mob', type: 'creeper', pos: { x: 2, y: 64, z: 1 } };
    liveEntities.set(50, eCreeper);
    reconcileEntityDelta(ctx, [eCreeper], []);
    expect(scene.children).not.toContain(zombieGroup);
    const creeperGroup = ctx.mobModels.get(50)!.model.group;
    expect(creeperGroup).not.toBe(zombieGroup);
    expect(scene.children).toContain(creeperGroup);

    // 3) Same EID 50 coalesced remove+upsert into dropped Item with icon -> Creeper model removed, Sprite added
    const eItem: EntityView = { id: 50, kind: 'item', type: 'item', pos: { x: 2, y: 64, z: 1 }, item: { id: 264, damage: 0, count: 1, name: 'Diamond', icon: 'diamond', nbtHash: null } };
    liveEntities.set(50, eItem);
    reconcileEntityDelta(ctx, [eItem], []);
    expect(ctx.mobModels.size).toBe(0);
    expect(scene.children).not.toContain(creeperGroup);
    expect(ctx.itemSprites.size).toBe(1);

    // 4) Icon URL fails asynchronously (404) -> sprite cleaned up & replaced by yellow fallback item box (0.3 scale)
    const iconUrl = 'api/icon?v=1&k=diamond';
    expect(failCallbacks.has(iconUrl)).toBe(true);
    failCallbacks.get(iconUrl)!();
    expect(iconLib.hasFailed(iconUrl)).toBe(true);
    expect(ctx.itemSprites.size).toBe(0);
    expect(ctx.entityMeshes.size).toBe(1);
    const itemBox = ctx.entityMeshes.get(50)!;
    expect(itemBox.material).toBe(entityMats.item);
    expect(itemBox.scale.y).toBeCloseTo(0.3);

    // 5) Same EID 50 reused as Object (e.g. minecart/arrow) -> reuses fallback mesh but updates material & scale to 1.8
    const eObj: EntityView = { id: 50, kind: 'object', type: 'minecart', pos: { x: 3, y: 64, z: 3 } };
    liveEntities.set(50, eObj);
    reconcileEntityDelta(ctx, [eObj], []);
    expect(ctx.entityMeshes.get(50)).toBe(itemBox);
    expect(itemBox.material).toBe(entityMats.object);
    expect(itemBox.scale.y).toBeCloseTo(1.8);

    // 6) Same EID 50 reused as Player -> fallback box removed, PlayerModel added; then remove cleans everything
    const ePlayer: EntityView = { id: 50, kind: 'player', type: 'player', name: 'Peer', pos: { x: 4, y: 64, z: 4 } };
    liveEntities.set(50, ePlayer);
    reconcileEntityDelta(ctx, [ePlayer], []);
    expect(ctx.entityMeshes.size).toBe(0);
    expect(ctx.otherPlayers.size).toBe(1);
    reconcileEntityDelta(ctx, [], [50]);
    expect(ctx.otherPlayers.size).toBe(0);
    expect(scene.children).toHaveLength(0);

    const realTextures = new MobTextures();
    const texturePath = 'zombie/zombie';
    realTextures.set('api/gui?', ['minecraft:entity/' + texturePath]);
    ctx.mobTex = realTextures;
    let fail!: () => void;
    const loader = vi.spyOn(THREE.TextureLoader.prototype, 'load').mockImplementation((_u, _ok, _progress, onError) => {
      fail = () => onError!(new Error('missing texture'));
      return new THREE.Texture();
    });
    try {
      const removed = vi.fn();
      const cancel = realTextures.acquireMaterial(texturePath, {}, removed);
      reconcileEntityDelta(ctx, [eZombie], []);
      cancel();
      fail();
      const fallback = ctx.mobModels.get(50)!.model.group.children.find(o => o instanceof THREE.Mesh && o.geometry === boxGeo);
      expect(fallback?.visible).toBe(true);
      expect(removed).not.toHaveBeenCalled();
      reconcileEntityDelta(ctx, [eZombie], []);
      expect(ctx.entityMeshes.get(50)?.material).toBe(entityMats.mob);
      expect(loader).toHaveBeenCalledTimes(1);
      reconcileEntityDelta(ctx, [], [50]);
      expect(scene.children).toHaveLength(0);
    } finally { loader.mockRestore(); realTextures.dispose(); }

    iconLib.clear();
    mobTex.dispose();
    disposeMobGeoCache();
    boxGeo.dispose();
    innerMat.dispose();
    outerMat.dispose();
    for (const m of Object.values(entityMats)) m.dispose();
  });

  it('marks MobModel static box meshes matrixAutoUpdate=false, skips idle limb updates, and tracks villager lookKey', () => {
    class SyncMobTextures extends MobTextures {
      override acquire(_path: string, cb: (t: THREE.Texture) => void) {
        cb(new THREE.Texture({ width: 64, height: 64 } as HTMLImageElement));
      }
      override release(_path: string) {}
    }
    const tex = new SyncMobTextures();
    tex.set('api/gui?', ['minecraft:entity/zombie/zombie']);
    const mob = new MobModel('zombie', tex, { villager: false });

    let meshCount = 0;
    mob.group.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        meshCount++;
        expect(o.matrixAutoUpdate).toBe(false);
      }
    });
    expect(meshCount).toBeGreaterThan(0);

    const pos = new THREE.Vector3(10, 64, 10);
    mob.update(pos, 90, 105, 15, 0.05);
    // Count Euler->Quaternion conversions during stationary frame with identical pose
    let quatUpdates = 0;
    mob.group.traverse((o) => {
      const orig = o.quaternion.setFromEuler.bind(o.quaternion);
      o.quaternion.setFromEuler = ((...args: Parameters<typeof orig>) => {
        quatUpdates++;
        return orig(...args);
      }) as typeof orig;
    });
    mob.update(pos, 90, 105, 15, 0.05);
    expect(quatUpdates).toBe(0);

    // Changing headYaw still updates head rotation immediately
    mob.update(pos, 90, 135, 15, 0.05);
    expect(quatUpdates).toBeGreaterThan(0);

    // Toggling look.villager triggers rebuild (lookKey includes villager flag)
    const prevBuildChild = mob.group.children[0]!.children[0];
    mob.setLook({ villager: true });
    expect(mob.group.children[0]!.children[0]).not.toBe(prevBuildChild);

    mob.dispose();
    tex.dispose();
    disposeMobGeoCache();
  });

  it('clears stale hover tooltip only for the owning slot and assigns stable keys to reversed log entries', () => {
    let currentHover: ItemStack | null = null;
    bindHoverSink((v) => { currentHover = v?.it ?? null; });

    const slotA = Symbol('slotA');
    const slotB = Symbol('slotB');
    const itemA: ItemStack = { id: 1, damage: 0, count: 64, name: 'Stone', nbtHash: null };
    const itemB: ItemStack = { id: 4, damage: 0, count: 32, name: 'Cobblestone', nbtHash: null };

    setHoverFor(slotA, itemA, 100, 120);
    expect(currentHover).toBe(itemA);

    // Moving to slotB transfers ownership; late unmount/clear from slotA must NOT clear slotB's tooltip
    setHoverFor(slotB, itemB, 140, 120);
    expect(currentHover).toBe(itemB);
    clearHoverFor(slotA);
    expect(currentHover).toBe(itemB);

    // When slotB's item becomes null (e.g. Shift+click transfer), tooltip clears immediately without mouseleave
    setHoverFor(slotB, null, 140, 120);
    expect(currentHover).toBeNull();
    bindHoverSink(null);

    // Stable WeakMap keys for DebugPanel reversed log list
    const l1: LogEntry = { t: 1000, level: 'info', instanceId: 'a', area: 'bot', msg: 'one' };
    const l2: LogEntry = { t: 1001, level: 'warn', instanceId: 'a', area: 'bot', msg: 'two' };
    const k1 = logEntryKey(l1);
    const k2 = logEntryKey(l2);
    expect(k2).toBeGreaterThan(k1);
    const reversed = [l1, l2].reverse();
    expect(reversed.map(logEntryKey)).toEqual([k2, k1]);
  });
});

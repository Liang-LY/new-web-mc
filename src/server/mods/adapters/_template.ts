// Blueprint for adding support for a new mod (EnderIO, Immersive Engineering, Create, etc.).
// Copy this file to `src/server/mods/adapters/<modid>.ts` and register it with one line in `src/server/mods/index.ts`.
import { BufReader, BufWriter, pipeSubBoxes } from '../codec.js';
import type { ModAdapter } from '../types.js';

export const templateAdapterExample: ModAdapter = {
  id: 'example_mod',
  name: 'Example Mod Adapter Template',
  modIds: ['examplemod'], // FML modids that activate this adapter (or ['*'] for generic)
  channels: ['EXMOD'], // Forge SimpleImpl / custom_payload channel names
  mcVersions: ['1.12.2'], // omit to apply to all MC versions

  // 1) Exact block/item metadata -> langKey lookup (fixes wrong ordinal guesses in search_catalog / inspect_world)
  metaNames: {
    'examplemod:machine': {
      0: { langKey: 'tile.examplemod.alloy_smelter.name', fallbackName: 'Alloy Smelter' },
    },
  },

  // 2) Sub-hitboxes for multi-arm conduits / cables / panels (used by interact_world(subPart))
  subBoxes(reg) {
    if (reg === 'examplemod:conduit') return pipeSubBoxes(0.2, 0.2);
    return null;
  },

  // 3) Decode standard TileEntity NBT synced in chunks (used when a mod writes state into chunk TE NBT)
  decodeTileEntity(ctx, te) {
    if (!ctx.reg.startsWith('examplemod:')) return null;
    const raw = (te.nbt ?? {}) as Record<string, unknown>;
    return {
      adapterId: 'example_mod',
      updatedAt: Date.now(),
      dim: ctx.dim,
      pos: ctx.pos,
      energy: typeof raw.energy === 'number' ? raw.energy : undefined,
    };
  },

  // 4) Decode custom_payload sync packets pushed to the client on this mod's channel
  decodeChannel(ctx, _channel, data) {
    if (data.length < 13) return null;
    const r = new BufReader(data);
    const pktId = r.u8();
    if (pktId !== 1) return null;
    const pos = { x: r.i32(), y: r.i32(), z: r.i32() };
    return { adapterId: 'example_mod', updatedAt: Date.now(), dim: ctx.dim, pos, mode: r.i32() };
  },

  // 5) Advertise discoverable controls in inspect_world / inspect_window / mod_control(list)
  controls(ctx) {
    if (ctx.reg !== 'examplemod:machine') return [];
    return [{
      id: 'set_mode',
      label: '切换工作模式',
      description: '发送示例频道模式设置包',
      params: [{ name: 'mode', type: 'number', required: true, min: 0, max: 3, description: '目标模式 0..3' }],
    }];
  },

  // 6) Encode a structured control call into a real custom_payload packet or window_button click
  encodeAction(ctx, control, params) {
    if (control !== 'set_mode' || !ctx.pos) return null;
    const mode = Number(params.mode);
    const payload = new BufWriter().u8(1).i32(ctx.pos.x).i32(ctx.pos.y).i32(ctx.pos.z).i32(mode).build();
    return { kind: 'plugin_message', channel: 'EXMOD', payload, description: `设置模式=${mode}` };
  },
};

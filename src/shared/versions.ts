// Single source of truth for supported Minecraft versions and their protocol/UI capabilities.
// Adding future versions extends this table + its protocol boundary instead of scattering version checks.

export const SUPPORTED_MC_VERSIONS = ['1.20.1', '1.12.2', '1.7.10'] as const;
export type MinecraftVersion = (typeof SUPPORTED_MC_VERSIONS)[number];
export const DEFAULT_MC_VERSION: MinecraftVersion = '1.12.2';
export type AdapterKind = 'vanilla' | 'forge';

export interface VersionSpec {
  id: MinecraftVersion;
  label: string;
  note: string;
  /** Minecraft status/login protocol number */
  protocol: number;
  /** Adapters supported by this version */
  adapters: readonly AdapterKind[];
  /** Whether local client mods directory scanning is used for FML handshake */
  supportsLocalForgeMods: boolean;
  /** Whether ContainerPlayer has an offhand slot (45) */
  hasOffhand: boolean;
  /** Whether chest armor slot accepts elytra */
  hasElytra: boolean;
  /** Total player inventory window slots (45 without offhand, 46 with offhand) */
  playerSlots: number;
  /** Whether map_chunk carries chunk-level blockEntities NBT list */
  teInChunk: boolean;
  /** FML runtime EntitySpawn wire header format */
  fmlEntitySpawnFormat: 'v2_double_uuid' | 'v1_fixed_int';
  /** Whether FML runtime carries EntityAdjust (discriminator 3) */
  hasEntityAdjust: boolean;
  /** True for 1.13+ flattened blockStateId / itemId protocols */
  isFlattened: boolean;
  /** Default minimum world Y coordinate (e.g. -64 in 1.18+, 0 in legacy) */
  defaultMinY: number;
  /** Default total world height in blocks (e.g. 384 in 1.18+, 256 in legacy) */
  defaultWorldHeight: number;
  /** Whether window_click / window_items / set_slot track server stateId (1.17+) */
  hasClickStateId: boolean;
  /** Network wire slot layout */
  slotWireFormat: 'legacy' | 'flattened';
  /** Whether block_place / block_dig / use_item carry sequence numbers (1.19+) */
  hasBlockActionSequence: boolean;
  /** Whether spawn_entity carries both mobs and objects/items (1.19+) */
  hasMergedSpawnEntity: boolean;
  /** Whether anvil/merchant/beacon use dedicated packets instead of MC|* custom_payload */
  usesNativeGuiPackets: boolean;
  /** Whether position teleports are acknowledged with teleport_confirm */
  supportsTeleportConfirm: boolean;
  /** Forge login handshake protocol generation */
  forgeHandshake: 'fml3' | 'fml1' | 'fml1710';
  /** Imported resource pack layout */
  resourceFormat: 'flattened_json' | 'legacy';
  /** Brand plugin channel name */
  brandChannel: string;
  /** Item entity item-stack metadata index */
  itemEntityMetaKey: number;
  /** Player entity absorption metadata index */
  playerAbsorptionMetaKey: number;
  /** Max length of custom item name in anvil */
  anvilNameMaxLen: number;
}

export const VERSION_SPECS: Record<MinecraftVersion, VersionSpec> = {
  '1.20.1': {
    id: '1.20.1',
    label: '1.20.1',
    note: '原版 / 插件服 / Forge FML3',
    protocol: 763,
    adapters: ['vanilla', 'forge'],
    supportsLocalForgeMods: true,
    hasOffhand: true,
    hasElytra: true,
    playerSlots: 46,
    teInChunk: true,
    fmlEntitySpawnFormat: 'v2_double_uuid',
    hasEntityAdjust: false,
    isFlattened: true,
    defaultMinY: -64,
    defaultWorldHeight: 384,
    hasClickStateId: true,
    slotWireFormat: 'flattened',
    hasBlockActionSequence: true,
    hasMergedSpawnEntity: true,
    usesNativeGuiPackets: true,
    supportsTeleportConfirm: true,
    forgeHandshake: 'fml3',
    resourceFormat: 'flattened_json',
    brandChannel: 'minecraft:brand',
    itemEntityMetaKey: 8,
    playerAbsorptionMetaKey: 15,
    anvilNameMaxLen: 50,
  },
  '1.12.2': {
    id: '1.12.2',
    label: '1.12.2',
    note: '原版或 Forge',
    protocol: 340,
    adapters: ['vanilla', 'forge'],
    supportsLocalForgeMods: true,
    hasOffhand: true,
    hasElytra: true,
    playerSlots: 46,
    teInChunk: true,
    fmlEntitySpawnFormat: 'v2_double_uuid',
    hasEntityAdjust: false,
    isFlattened: false,
    defaultMinY: 0,
    defaultWorldHeight: 256,
    hasClickStateId: false,
    slotWireFormat: 'legacy',
    hasBlockActionSequence: false,
    hasMergedSpawnEntity: false,
    usesNativeGuiPackets: false,
    supportsTeleportConfirm: true,
    forgeHandshake: 'fml1',
    resourceFormat: 'legacy',
    brandChannel: 'MC|Brand',
    itemEntityMetaKey: 6,
    playerAbsorptionMetaKey: 11,
    anvilNameMaxLen: 35,
  },
  '1.7.10': {
    id: '1.7.10',
    label: '1.7.10',
    note: 'Forge；部分功能已在隔离真服验证',
    protocol: 5,
    adapters: ['forge'],
    supportsLocalForgeMods: false,
    hasOffhand: false,
    hasElytra: false,
    playerSlots: 45,
    teInChunk: false,
    fmlEntitySpawnFormat: 'v1_fixed_int',
    hasEntityAdjust: true,
    isFlattened: false,
    defaultMinY: 0,
    defaultWorldHeight: 256,
    hasClickStateId: false,
    slotWireFormat: 'legacy',
    hasBlockActionSequence: false,
    hasMergedSpawnEntity: false,
    usesNativeGuiPackets: false,
    supportsTeleportConfirm: false,
    forgeHandshake: 'fml1710',
    resourceFormat: 'legacy',
    brandChannel: 'MC|Brand',
    itemEntityMetaKey: 10,
    playerAbsorptionMetaKey: 11,
    anvilNameMaxLen: 30,
  },
};

export const VERSION_LIST: readonly VersionSpec[] = SUPPORTED_MC_VERSIONS.map((v) => VERSION_SPECS[v]);

export function normalizeMcVersion(v?: string | null): MinecraftVersion {
  if (v && Object.prototype.hasOwnProperty.call(VERSION_SPECS, v)) return v as MinecraftVersion;
  return DEFAULT_MC_VERSION;
}

export function versionSpecOf(v?: string | null): VersionSpec {
  return VERSION_SPECS[normalizeMcVersion(v)];
}

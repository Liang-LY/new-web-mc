// Declarative interfaces for the generic mod adapter framework.
import type { MinecraftVersion, Vec3 } from '../../shared/types.js';
import type { BlockInfo } from '../world/blocks.js';

export interface ModSubBox {
  /** sub-part id usable with interact_world(subPart), e.g. 'center', 'north', 'west' */
  id: string;
  /** bounding box in unit block space [x0, y0, z0, x1, y1, z1] */
  box: [number, number, number, number, number, number];
  label?: string;
  connected?: boolean;
  mode?: string;
}

export interface ModControlParam {
  name: string;
  type: 'number' | 'boolean' | 'string' | 'enum';
  required?: boolean;
  min?: number;
  max?: number;
  values?: readonly (string | number)[];
  description: string;
}

export interface ModControlDef {
  id: string;
  label: string;
  description: string;
  params?: readonly ModControlParam[];
}

export interface ModTankView {
  name?: string;
  amount: number;
  capacity?: number;
}

export interface ModBlockState {
  adapterId: string;
  updatedAt: number;
  dim: number;
  pos: Vec3;
  kind?: string;
  facing?: string;
  facingId?: number;
  formed?: boolean;
  active?: boolean;
  energy?: number;
  maxEnergy?: number;
  temperature?: number;
  mode?: string | number;
  tier?: number | string;
  tanks?: Record<string, ModTankView>;
  aspects?: Array<{ tag: string; amount: number }>;
  drawers?: Array<{ slot: number; item?: string; count: number; max?: number; locked?: boolean; void?: boolean }>;
  parts?: Array<{ side: string; item: string; meta?: number }>;
  extra?: Record<string, unknown>;
}

export interface ModMetaNameEntry {
  /** exact lang key to resolve localized Chinese/English names from the resource library first */
  langKey?: string;
  fallbackName: string;
}

export interface ModBlockResolver {
  getBlockInfo(pos: Vec3): BlockInfo | undefined;
}

export interface ModDecodeContext {
  dim: number;
  mcVersion: MinecraftVersion;
  world: ModBlockResolver;
  loadedModIds: ReadonlySet<string>;
}

export interface ModTeContext {
  dim: number;
  pos: Vec3;
  reg: string;
  meta: number;
  mcVersion: MinecraftVersion;
}

export interface ModNameContext {
  reg: string;
  meta: number;
  tileEntity: { id: string | null; nbt: unknown } | null;
  lang: ReadonlyMap<string, string>;
  modState?: ModBlockState | null;
}

export interface ModActionContext {
  dim: number;
  pos: Vec3 | null;
  reg: string | null;
  meta: number | null;
  mcVersion: MinecraftVersion;
  modState?: ModBlockState | null;
  tileEntity?: { id: string | null; nbt: unknown } | null;
  windowType?: string | null;
  windowTitle?: string | null;
}

export interface ModWindowUi {
  adapterId: string;
  summary?: string;
  friendlyTitle?: string;
  hints?: string[];
  containerSlotRoles?: Record<number, string>;
  state?: ModBlockState | null;
  controls: ModControlDef[];
}

export type ModActionResult =
  | { kind: 'plugin_message'; channel: string; payload: Buffer; description: string }
  | { kind: 'window_button'; buttonId: number; description: string };

export interface ModAdapter {
  readonly id: string;
  readonly name: string;
  readonly modIds: readonly string[];
  readonly channels: readonly string[];
  readonly mcVersions?: readonly MinecraftVersion[];
  /** Higher priority wins on overlaps; generic fallback uses -100, mod-specific default 0 */
  readonly priority?: number;
  /** Exact metadata -> localized langKey/fallback table (fixes 1.7.10/1.12.2 multi-meta name guesses) */
  readonly metaNames?: Readonly<Record<string, Readonly<Record<number, ModMetaNameEntry>>>>;

  resolveBlockName?(ctx: ModNameContext): string | null;
  subBoxes?(reg: string, meta: number, state?: ModBlockState | null): ModSubBox[] | null;
  decodeTileEntity?(ctx: ModTeContext, te: { id: string | null; nbt: unknown; updatedAt?: number }): ModBlockState | null;
  decodeChannel?(ctx: ModDecodeContext, channel: string, data: Buffer): ModBlockState | null;
  extractPacketPos?(channel: string, data: Buffer): { dim?: number; pos: Vec3 } | null;
  slotRoles?(ctx: ModActionContext): Record<number, string> | null;
  windowHints?(ctx: ModActionContext): string[] | null;
  controls?(ctx: ModActionContext): ModControlDef[];
  encodeAction?(ctx: ModActionContext, control: string, params: Record<string, unknown>): ModActionResult | null;
}

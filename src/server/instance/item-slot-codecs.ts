import { createRequire } from 'node:module';
import { toInternalId, type LegacyWireSlot } from '../inventory/slots.js';
import { legacyCustomPackets } from './proto1710.js';

const require = createRequire(import.meta.url);
const requireProtocol = createRequire(require.resolve('minecraft-protocol'));
const { Compiler: { ProtoDefCompiler }, types: { varint } } = requireProtocol('protodef');
const nbt = requireProtocol('prismarine-nbt');
const minecraftTypes = requireProtocol('./datatypes/compiler-minecraft');

function extendedId(raw: number) {
  if (raw === -1) return -1;
  const id = toInternalId(raw);
  if (id === null) throw new Error(`非法物品 ID ${raw}`);
  return id;
}

type SlotMode = 'jeid' | 'modularui';
interface SlotProto {
  read(buf: Buffer, at: number, type: string): { value: LegacyWireSlot; size: number };
  write(value: LegacyWireSlot, buf: Buffer, at: number, type: string): number;
  sizeOf(value: LegacyWireSlot, type: string): number;
}

function compile(mode: SlotMode, direction: 'toClient' | 'toServer', base: SlotProto): SlotProto {
  const protocol = require('minecraft-data')(mode === 'jeid' ? '1.12.2' : '1.7.10').protocol;
  const compiler = new ProtoDefCompiler();
  compiler.addTypes(minecraftTypes);
  const types = mode === 'jeid' ? jeidTypes(protocol.types) : modularTypes(protocol.types, base);
  compiler.addTypes(types.native);
  const play = mode === 'modularui' ? {
    ...protocol.play,
    toClient: { types: { ...protocol.play.toClient.types, ...legacyCustomPackets['1.7'].play.toClient.types } },
  } : protocol.play;
  compiler.addProtocol({ ...protocol, play, types: types.schema }, ['play', direction]);
  nbt.addTypesToCompiler('big', compiler);
  return compiler.compileProtoDefSync();
}

function jeidTypes(types: Record<string, any>) {
  // JEID/REID replace both short item IDs and the -1 sentinel with VarInts.
  const [container, [id, ...fields]] = types.slot;
  const slot = [container, [{ ...id, type: 'extendedItemId' }, ...fields]];
  const native = {
    Read: { extendedItemId: ['native', (buf: Buffer, at: number) => {
      const result = varint[0](buf, at);
      if (result.value < -1 || result.size > 5 || (result.size === 5 && (buf[at + 4]! & 0xf0))) {
        throw new Error('非法 VarInt 物品 ID');
      }
      return result;
    }] },
    Write: { extendedItemId: ['native', (id: number, buf: Buffer, at: number) => varint[1](extendedId(id), buf, at)] },
    SizeOf: { extendedItemId: ['native', (id: number) => varint[2](extendedId(id))] },
  };
  return { schema: { ...types, slot, extendedItemId: 'native' }, native };
}

function modularTypes(types: Record<string, unknown>, base: SlotProto) {
  // ModularUI 1.2 keeps the entire original slot, then appends the full stack count
  // as a VarInt after NBT. Empty slots still consist of the short sentinel alone.
  const legacySlot = (item: LegacyWireSlot): LegacyWireSlot => item.blockId === -1 ? item : {
    ...item, itemCount: (item.itemCount! << 24) >> 24,
  };
  const native = {
    Read: { slot: ['native', (buf: Buffer, at: number) => {
      const slot = base.read(buf, at, 'slot');
      if (slot.value.blockId === -1) return slot;
      const count = varint[0](buf, at + slot.size);
      if (count.value < 0 || count.size > 5 || (count.size === 5 && (buf[at + slot.size + 4]! & 0xf8))) {
        throw new Error('非法 VarInt 物品数量');
      }
      return { size: slot.size + count.size, value: { ...slot.value, itemCount: count.value, extendedCount: true } };
    }] },
    Write: { slot: ['native', (item: LegacyWireSlot, buf: Buffer, at: number) => {
      const end = base.write(legacySlot(item), buf, at, 'slot');
      return item.blockId === -1 ? end : varint[1](item.itemCount, buf, end);
    }] },
    SizeOf: { slot: ['native', (item: LegacyWireSlot) =>
      base.sizeOf(legacySlot(item), 'slot') + (item.blockId === -1 ? 0 : varint[2](item.itemCount))] },
  };
  return { schema: { ...types, slot: 'native' }, native };
}

const codecs = new Map<SlotMode, { inbound: SlotProto; outbound: SlotProto }>();

export function enableSlotCodec(client: { deserializer: { proto: SlotProto }; serializer: { proto: SlotProto } }, mode: SlotMode) {
  // minecraft-protocol caches customPackets by version and direction without including the
  // overrides in its key. Compile separate codecs and install them on this connection's streams.
  let codec = codecs.get(mode);
  if (!codec) {
    codec = { inbound: compile(mode, 'toClient', client.deserializer.proto), outbound: compile(mode, 'toServer', client.serializer.proto) };
    codecs.set(mode, codec);
  }
  client.deserializer.proto = codec.inbound;
  client.serializer.proto = codec.outbound;
}

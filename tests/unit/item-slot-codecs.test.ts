import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { fromWire, toWire } from '../../src/server/inventory/slots.js';
import { enableSlotCodec } from '../../src/server/instance/item-slot-codecs.js';
import { legacyCustomPackets } from '../../src/server/instance/proto1710.js';
import { parseTradeList } from '../../src/server/inventory/trades.js';

const mc = createRequire(import.meta.url)('minecraft-protocol');
const hex = (bytes: string) => Buffer.from(bytes.replaceAll(' ', ''), 'hex');

function playClient() {
  const client = new mc.Client(false, '1.12.2');
  client.state = mc.states.PLAY;
  return client;
}

describe('connection-scoped 1.12.2 JEID/REID slots', () => {
  it('reads VarInt IDs and the empty slot without changing standard connections', () => {
    const standard = playClient();
    const client = playClient();
    enableSlotCodec(client, 'jeid');
    const packet = hex('14 00 0003 ffffffff0f 8802 03 0000 00 c229 01 0080 00');
    const decoded = client.deserializer.parsePacketBuffer(packet);
    expect(decoded.metadata.size).toBe(packet.length);
    expect(decoded.data.params.items.map(fromWire)).toEqual([
      null,
      expect.objectContaining({ id: 264, count: 3, damage: 0 }),
      expect.objectContaining({ id: 5314, count: 1, damage: 128 }),
    ]);
    for (const normal of [standard, playClient()]) {
      const vanilla = normal.deserializer.parsePacketBuffer(hex('14 00 0002 ffff 0108 03 0000 00'));
      expect(vanilla.data.params.items.map(fromWire)).toEqual([null, expect.objectContaining({ id: 264, count: 3 })]);
    }
  });

  it.each([[32768, '808002'], [65535, 'ffff03'], [65536, '808004']] as const)('writes full item ID %i in a click', (id, varint) => {
    const client = playClient();
    enableSlotCodec(client, 'jeid');
    const item = toWire(fromWire({ blockId: id, itemCount: 1, itemDamage: 2 }));
    const payload = client.serializer.createPacketBuffer({
      name: 'window_click',
      params: { windowId: 0, slot: 1, mouseButton: 0, action: 1, mode: 0, item },
    });
    expect(payload).toEqual(hex('07 00 0001 00 0001 00 ' + varint + ' 01 0002 00'));
  });

  it('decodes a merchant trade with the active connection codec', () => {
    const client = playClient();
    enableSlotCodec(client, 'jeid');
    const data = hex('00000005 01 8802 03 0000 00 c229 01 0080 00 00 00 00000000 00000007');
    const { windowId, trades } = parseTradeList(data, '1.12.2', client.deserializer.proto);
    expect(windowId).toBe(5);
    expect(trades[0]).toMatchObject({ in1: { id: 264 }, out: { id: 5314, damage: 128 }, in2: null, maxUses: 7 });
  });
});

describe('ModularUI 1.7.10 slots', () => {
  it('keeps the full count after NBT and leaves neighboring stacks and vanilla codecs intact', () => {
    const standard = new mc.Client(false, '1.7.10', legacyCustomPackets);
    standard.state = mc.states.PLAY;
    const client = new mc.Client(false, '1.7.10', legacyCustomPackets);
    client.state = mc.states.PLAY;
    enableSlotCodec(client, 'modularui');
    const payload = hex('30 00 0003 ffff 0108 2c 0000 ffff ac02 0001 01 0000 ffff 01');
    const decoded = client.deserializer.parsePacketBuffer(payload);
    expect(decoded.metadata.size).toBe(payload.length);
    const items = decoded.data.params.items.map(fromWire);
    expect(items).toEqual([null, expect.objectContaining({ id: 264, count: 300 }), expect.objectContaining({ id: 1, count: 1 })]);
    const params = { windowId: 0, slot: 9, mouseButton: 0, action: 1, mode: 0, item: toWire(items[1]) };
    expect(client.serializer.createPacketBuffer({ name: 'window_click', params })).toEqual(hex('0e 00 0009 00 0001 00 0108 2c 0000 ffff ac02'));
    params.item = toWire(items[2]);
    expect(standard.serializer.createPacketBuffer({ name: 'window_click', params })).toEqual(hex('0e 00 0009 00 0001 00 0001 01 0000 ffff'));
  });
});

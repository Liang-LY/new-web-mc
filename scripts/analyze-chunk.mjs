#!/usr/bin/env node
// Offline section-boundary inspector for chunk-capture-v1 JSON files.
import fs from 'node:fs';
import path from 'node:path';

function readVarInt(buf, state, label) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (state.offset >= buf.length) throw new Error(`${label}: truncated VarInt at offset ${state.offset}`);
    const byte = buf[state.offset++];
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return value >>> 0;
  }
  throw new Error(`${label}: VarInt exceeds 5 bytes at offset ${state.offset - 5}: ${buf.subarray(state.offset - 5, state.offset).toString('hex')}`);
}

function inspect(file, skyLightOverride = null) {
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.format !== 'new-web-mc-chunk-error-v1') throw new Error('unsupported capture format');
  const data = Buffer.from(record.chunkDataBase64, 'base64');
  if (data.length !== record.chunkDataLength) throw new Error(`base64 length mismatch: ${data.length} != ${record.chunkDataLength}`);
  const skyLightSent = skyLightOverride ?? record.skyLightSent;
  const state = { offset: 0 };
  const sections = [];
  let parseError = null;
  try {
    for (let section = 0; section < 16; section++) {
      if (!(record.bitMap & (1 << section))) continue;
      const start = state.offset;
      if (state.offset >= data.length) throw new Error(`section ${section}: missing bitsPerBlock at offset ${state.offset}`);
      const bitsPerBlock = data[state.offset++];
      const paletteLengthOrGlobalMarker = readVarInt(data, state, `section ${section} palette length/marker`);
      let paletteLength = null;
      if (bitsPerBlock <= 8) {
        paletteLength = paletteLengthOrGlobalMarker;
        if (paletteLength > 1_000_000) throw new Error(`section ${section}: implausible palette length ${paletteLength}`);
        for (let i = 0; i < paletteLength; i++) readVarInt(data, state, `section ${section} palette entry ${i}`);
      }
      const dataArrayLength = readVarInt(data, state, `section ${section} data array length`);
      const dataBytes = dataArrayLength * 8; // VarInt counts 64-bit longs; the dependency's readBuffer length is Uint32 slots.
      const dataOffset = state.offset;
      state.offset += dataBytes;
      const blockLightOffset = state.offset;
      state.offset += 2048;
      const skyLightOffset = skyLightSent ? state.offset : null;
      if (skyLightSent) state.offset += 2048;
      if (state.offset > data.length) throw new Error(`section ${section}: overrun at ${state.offset}/${data.length}`);
      sections.push({ section, start, bitsPerBlock, paletteMode: bitsPerBlock <= 8 ? 'local' : 'global', paletteLength, dataArrayLength, dataBytes, dataOffset, blockLightOffset, skyLightOffset, end: state.offset });
    }
  } catch (error) {
    parseError = error.message;
  }
  const biomeOffset = !parseError && record.groundUp ? state.offset : null;
  if (!parseError && record.groundUp) state.offset += 256;
  return {
    file: path.resolve(file), x: record.x, z: record.z, groundUp: record.groundUp,
    bitMap: `0x${record.bitMap.toString(16)}`, capturedSkyLightSent: record.skyLightSent, skyLightSent,
    originalError: record.error, chunkDataLength: data.length, sections,
    parseError,
    biomeOffset, finalOffset: state.offset, trailingBytes: data.length - state.offset,
    tailHex: data.subarray(Math.max(0, state.offset - 8), Math.min(data.length, state.offset + 24)).toString('hex'),
  };
}

const args = process.argv.slice(2);
const skyArg = args.find((arg) => arg.startsWith('--sky-light='));
const skyLightOverride = skyArg ? skyArg.slice('--sky-light='.length) === 'true' : null;
const inputs = args.filter((arg) => !arg.startsWith('--sky-light='));
if (!inputs.length) {
  console.error('Usage: node scripts/analyze-chunk.mjs [--sky-light=true|false] <capture.json> [...]');
  process.exitCode = 2;
} else {
  for (const file of inputs) {
    try { console.log(JSON.stringify(inspect(file, skyLightOverride), null, 2)); }
    catch (error) { console.log(JSON.stringify({ file: path.resolve(file), parseError: error.message }, null, 2)); }
  }
}

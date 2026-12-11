import { SimServer } from './server.js';
const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
const sim = new SimServer({
  port: Number(arg('port', '25599')), controlPort: Number(arg('control', '25598')), forge: process.argv.includes('--forge'),
  windowIdCycle: Number(arg('window-cycle', '3')), smeltMs: Number(arg('smelt-ms', '1000')),
  ...(arg('session-server', '') ? { sessionServer: arg('session-server', '') } : {}),
});
await sim.start();
console.log(`[sim] PROTOCOL SIMULATOR (not a Minecraft server) listening 127.0.0.1:${sim.opt.port} forge=${sim.opt.forge}${sim.opt.sessionServer ? ` online(session ${sim.opt.sessionServer})` : ''}; control 127.0.0.1:${sim.opt.controlPort}`);
process.on('SIGTERM', () => { sim.stop(); process.exit(0); });
process.on('SIGINT', () => { sim.stop(); process.exit(0); });

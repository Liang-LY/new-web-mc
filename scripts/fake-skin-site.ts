// TEST-ONLY: run the fake authlib-injector skin site standalone (for the simulator in online mode, the browser
// tests and the local Forge online-mode check). Accounts are fixed test data; skins are drawn procedurally.
//   node --import tsx scripts/fake-skin-site.ts --port 25640
import { FakeSkinSite, FAKE_USERS } from '../src/sim/yggdrasil.js';

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };

const site = new FakeSkinSite(FAKE_USERS, { name: arg('name', '本地测试皮肤站') });
await site.start(Number(arg('port', '25640')));
console.log(`[fake-skin-site] TEST-ONLY skin site ${site.base} (API root ${site.root})`);
process.on('SIGTERM', () => { void site.close().then(() => process.exit(0)); });
process.on('SIGINT', () => { void site.close().then(() => process.exit(0)); });

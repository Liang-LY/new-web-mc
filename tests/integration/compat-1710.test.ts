import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { Instance } from '../../src/server/instance/instance';
import { freePort } from './harness';

const require = createRequire(import.meta.url);
const mc = require('minecraft-protocol');

// Negative compatibility evidence. The peer is a LOCAL 1.7.10 PROTOCOL SIMULATOR that advertises a
// Forge-like FML modList in its status response. It is NOT a real Forge/mod server and contains no game save.
// This checks the gate BEFORE FML/mod GUI: status reports protocol 5 (1.7.10) while our backend requires 340.
describe('1.7.10 protocol compatibility (local simulator only)', () => {
  it('reads Forge-like status, then rejects protocol 5 before login or world operations', async () => {
    const port = await freePort();
    const seenLoginVersions: number[] = [];
    const peer: any = mc.createServer({
      host: '127.0.0.1', port, version: '1.7.10', 'online-mode': false,
      beforePing: (resp: any) => {
        resp.modinfo = { type: 'FML', modList: [
          { modid: 'minecraft', version: '1.7.10' }, { modid: 'FML', version: '7.10.99.99' },
          { modid: 'Forge', version: '10.13.4.1614' }, { modid: 'testmod', version: '1.0' },
        ] };
        return resp;
      },
    });
    peer.on('connection', (client: any) => client.on('set_protocol', (p: any) => {
      if (p.nextState === 2) seenLoginVersions.push(p.protocolVersion);
    }));
    let inst: Instance | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        peer.once('listening', resolve);
        peer.once('error', reject);
      });
      const status: any = await mc.ping({ host: '127.0.0.1', port, version: '1.12.2' });
      expect(status.version.protocol).toBe(5); // protocol 5 = 1.7.10, vs 340 = 1.12.2
      expect(status.modinfo.modList.some((m: any) => m.modid === 'Forge')).toBe(true);

      inst = new Instance({
        id: 'inst_probe1710', name: '本地协议版本检查', host: '127.0.0.1', port, username: 'Probe1710',
        auth: 'offline', adapter: 'forge', autoReconnect: true, reconnectMaxAttempts: 2,
        reconnectBaseDelaySec: 2, viewDistance: 4, simulator: true,
      });
      await inst.connect();
      expect(inst.conn).toBe('error');
      expect(inst.connDetail).toMatch(/版本不兼容.*1\.7\.10.*协议 5.*1\.12\.2.*协议 340/);
      expect(seenLoginVersions).toEqual([]); // no login handshake, no opportunity for packet-format confusion
      expect((inst as any).reconnectTimer).toBeNull(); // even with autoReconnect enabled, do not retry an unsupported version
      expect(inst.spawned).toBe(false);
    } finally {
      inst?.disconnect(true);
      peer.close();
    }
  }, 15000);
});

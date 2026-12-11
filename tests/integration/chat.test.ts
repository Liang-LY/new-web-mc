import { afterEach, describe, expect, it } from 'vitest';
import { startHarness, until, type Harness } from './harness';

// chat and commands against the simulator, which answers like a vanilla 1.12 server (spam counter, illegal chars)
let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

describe('chat and commands', () => {
  it('sends a message (server echoes "<name> text" in colour), commands get a system answer, own lines never trigger events', async () => {
    h = await startHarness();
    const iid = await h.addBot('Talker');
    const { inst } = h.mgr.get(iid);
    expect(inst.sendChat('  hello   world ')).toEqual({ status: 'sent' });
    await until(() => inst.chatLog.find((l) => l.kind === 'chat' && l.text === '<Talker> hello world'), 'echo from server');
    const echo = inst.chatLog.find((l) => l.kind === 'chat')!;
    expect(echo.segs.find((s) => s.t === 'Talker')?.c).toBe('#55FFFF');
    expect(h.sim.chatLog.at(-1)).toEqual({ username: 'Talker', message: 'hello world' }); // whitespace normalised like the server
    expect(inst.chatLog.find((l) => l.kind === 'sent')?.text).toBe('hello world');

    inst.sendChat('/gamemode 1');
    await until(() => inst.gameMode === 1, 'command applied by the server');
    await until(() => inst.chatLog.find((l) => l.kind === 'system' && l.text.includes('game mode')), 'system answer');
  });

  it('refuses what the server would kick for: too long, § / control characters, spam; tab completion from the server', async () => {
    h = await startHarness();
    const iid = await h.addBot('Spammer');
    const { inst } = h.mgr.get(iid);
    expect(() => inst.sendChat('x'.repeat(257))).toThrow(/过长/);
    expect(() => inst.sendChat('§ccolour')).toThrow(/不允许的字符/);
    let sent = 0, refused = '';
    for (let i = 0; i < 20; i++) { try { inst.sendChat(`m${i}`); sent++; } catch (e) { refused = (e as Error).message; break; } }
    expect(sent).toBeGreaterThanOrEqual(5);
    expect(sent).toBeLessThan(10); // the server would kick above 200 (= 10 quick messages)
    expect(refused).toMatch(/发送过快/);
    await until(() => h!.sim.chatLog.filter((c) => c.username === 'Spammer').length === sent, 'all sent messages arrived');
    expect(inst.conn).toBe('ready'); // not kicked
    expect(await inst.tabComplete('/ga')).toEqual(['/gamemode']);
    expect(await inst.tabComplete('hi Spa')).toEqual(['Spammer']);
    // action bar (position 2) is not part of the chat log
    const before = inst.chatLog.length;
    await fetch(`http://127.0.0.1:${h.sim.opt.controlPort}/chat`, { method: 'POST', body: JSON.stringify({ username: 'Spammer', json: { text: 'Energy: 50%', color: 'gold' }, position: 2 }) });
    await until(() => inst.actionBar?.text === 'Energy: 50%', 'action bar');
    expect(inst.chatLog.length).toBe(before);
  });
});

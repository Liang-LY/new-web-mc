import { describe, expect, it, vi } from 'vitest';
import { chatSegments, chatText, segText } from '../../src/server/instance/chat';
import { Instance } from '../../src/server/instance/instance';
import type { InstanceConfig } from '../../src/shared/types';

function chatTestInstance() {
  const inst = new Instance({
    id: 'chat-test', name: 'Chat test', host: '127.0.0.1', port: 25565, username: 'ChatTest',
    auth: 'offline', adapter: 'vanilla', autoReconnect: false, reconnectMaxAttempts: 0,
    reconnectBaseDelaySec: 1, viewDistance: 6, simulator: true,
  } satisfies InstanceConfig);
  const send = vi.spyOn(inst, 'send').mockReturnValue(true);
  return { inst, send };
}

describe('chat connection gate', () => {
  it('allows chat and tab completion after spawn while the instance is loading', async () => {
    const { inst, send } = chatTestInstance();
    inst.conn = 'loading';
    inst.spawned = true;

    expect(inst.sendChat('/help')).toEqual({ status: 'sent' });
    const completion = inst.tabComplete('/lo');
    expect(send).toHaveBeenCalledWith('chat', { message: '/help' });
    expect(send).toHaveBeenCalledWith('tab_complete', { text: '/lo', assumeCommand: false });
    (inst as any).tabWaiters[0](['login']);
    await expect(completion).resolves.toEqual(['login']);
  });

  it('keeps chat unavailable before spawn and outside loading/ready', async () => {
    const { inst, send } = chatTestInstance();
    inst.conn = 'loading';
    inst.spawned = false;
    expect(() => inst.sendChat('/help')).toThrow();
    await expect(inst.tabComplete('/lo')).rejects.toThrow('未连接');

    inst.conn = 'handshaking';
    inst.spawned = true;
    expect(() => inst.sendChat('/help')).toThrow();
    await expect(inst.tabComplete('/lo')).rejects.toThrow('未连接');

    inst.conn = 'disconnected';
    expect(() => inst.sendChat('/help')).toThrow();
    await expect(inst.tabComplete('/lo')).rejects.toThrow('未连接');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends login credentials unchanged but stores only the redacted text in chat history', () => {
    const { inst, send } = chatTestInstance();
    inst.conn = 'loading';
    inst.spawned = true;
    const raw = '/login not-a-real-password';

    expect(inst.sendChat(raw)).toEqual({ status: 'sent' });
    expect(send).toHaveBeenCalledWith('chat', { message: raw });
    const history = inst.chatLog[inst.chatLog.length - 1];
    expect(history).toMatchObject({
      kind: 'sent', text: '/login [已隐藏]', segs: [{ t: '/login [已隐藏]' }],
    });
    expect(JSON.stringify(history)).not.toContain('not-a-real-password');
  });
});

describe('chat / window title text (as sent by a real Forge 1.12.2 server)', () => {
  it('translates vanilla container keys, keeps custom titles and unknown keys verbatim', () => {
    expect(chatText('{"translate":"container.chest"}')).toBe('箱子');
    expect(chatText('{"translate":"container.furnace"}')).toBe('熔炉');
    expect(chatText('{"text":"My Storage"}')).toBe('My Storage');
    expect(chatText('{"translate":"tile.somemod.machine.name"}')).toBe('tile.somemod.machine.name');
    expect(chatText('"plain"')).toBe('plain');
    expect(chatText('not json')).toBe('not json');
  });
  it('flattens kick reasons incl. extra/with', () => {
    expect(chatText('{"translate":"multiplayer.disconnect.kicked"}')).toBe('被管理员踢出');
    expect(chatText({ text: 'Bye ', extra: [{ text: 'now' }] })).toBe('Bye now');
    expect(chatText('{"translate":"x.y","with":["a",{"text":"b"}]}')).toBe('x.y(a, b)');
  });
  it('formats vanilla chat types as players see them (real Forge 1.12.2 payloads)', () => {
    expect(chatText({ translate: 'chat.type.announcement', with: ['Server', 'hello-probe-chat'] })).toBe('[Server] hello-probe-chat');
    expect(chatText({ translate: 'chat.type.text', with: [{ text: 'Steve' }, 'hi all'] })).toBe('<Steve> hi all');
    expect(chatText({ translate: 'commands.message.display.incoming', with: ['Alex', { text: 'come here' }] })).toBe('Alex whispers to you: come here');
    expect(chatText({ translate: 'multiplayer.player.joined', with: ['Bot_A'] })).toBe('Bot_A 加入了游戏');
    expect(chatText({ translate: 'chat.type.text', with: ['Solo'] })).toBe('<Solo> ');
  });
});


describe('styled chat (vanilla colours / formats)', () => {
  it('JSON colours and flags are inherited by children and extra; plain text equals chatText', () => {
    const msg = JSON.stringify({ text: 'A', color: 'red', bold: true, extra: [{ text: 'B', bold: false }, { text: 'C', color: 'green' }] });
    const segs = chatSegments(msg);
    expect(segs).toEqual([{ t: 'A', c: '#FF5555', b: 1 }, { t: 'B', c: '#FF5555' }, { t: 'C', c: '#55FF55', b: 1 }]);
    expect(segText(segs)).toBe(chatText(msg));
  });
  it('legacy § codes inside text: a colour resets formatting, §r returns to the component style', () => {
    const segs = chatSegments(JSON.stringify({ text: '§aGreen §lBold§cRed§r plain', color: 'yellow' }));
    expect(segs).toEqual([
      { t: 'Green ', c: '#55FF55' }, { t: 'Bold', c: '#55FF55', b: 1 }, { t: 'Red', c: '#FF5555' }, { t: ' plain', c: '#FFFF55' },
    ]);
    expect(chatSegments('§6plain string')).toEqual([{ t: 'plain string', c: '#FFAA00' }]);
  });
  it('translate: the format around the arguments uses the component style, arguments keep their own', () => {
    const segs = chatSegments(JSON.stringify({ translate: 'chat.type.text', with: [{ text: 'Steve', color: 'aqua' }, 'hello'] }));
    expect(segText(segs)).toBe('<Steve> hello');
    expect(segs.find((s) => s.t === 'Steve')).toEqual({ t: 'Steve', c: '#55FFFF' });
    const unknown = chatSegments(JSON.stringify({ translate: 'some.mod.key', with: ['x'] }));
    expect(segText(unknown)).toBe('some.mod.key(x)'); // never invented
  });
  it('imported language files: Chinese import > built-in Chinese > imported English > key; %% and %1$s', () => {
    const lang = new Map([
      ['commands.generic.notFound', 'Unknown command. Try /help for a list of commands'],
      ['multiplayer.player.joined', '%s joined the game'], // built-in Chinese wins over an English import
      ['tile.mymod.grinder.name', '研磨机'],
      ['mymod.msg', '%2$s -> %1$s: 100%%'],
    ]);
    const L = (k: string) => lang.get(k);
    const txt = (o: unknown) => segText(chatSegments(JSON.stringify(o), L));
    expect(txt({ translate: 'commands.generic.notFound', color: 'red' })).toBe('Unknown command. Try /help for a list of commands');
    expect(txt({ translate: 'multiplayer.player.joined', with: ['Bob'] })).toBe('Bob 加入了游戏');
    expect(txt({ translate: 'tile.mymod.grinder.name' })).toBe('研磨机');
    expect(txt({ translate: 'mymod.msg', with: ['a', 'b'] })).toBe('b -> a: 100%');
    expect(txt({ translate: 'no.such.key', with: ['x'] })).toBe('no.such.key(x)');
    expect(segText(chatSegments(JSON.stringify({ translate: 'commands.generic.notFound' })))).toBe('commands.generic.notFound'); // no import: raw key
  });
  it('bounded: a huge component yields at most 120 segments', () => {
    const extra = Array.from({ length: 1000 }, (_, i) => ({ text: String(i), color: i % 2 ? 'red' : 'blue' }));
    expect(chatSegments(JSON.stringify({ text: '', extra })).length).toBeLessThanOrEqual(120);
  });
});

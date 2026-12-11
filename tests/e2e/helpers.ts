import { expect, type Locator, type Page } from '@playwright/test';
import { E2E_PORTS } from '../../playwright.config';
import { inspectChunk } from '../helpers/ws-evidence';
import type { ServerMessage } from '../../src/shared/messages';

/** Shared E2E helpers. The simulator control API is test-only (never exposed by the product backend). */
export const CTL = `http://127.0.0.1:${E2E_PORTS.SIM_CTL}`;
export const simState = async () => (await fetch(`${CTL}/state`)).json() as Promise<any>;

export function observeWorld(page: Page) {
  const rendered = new Set(['chunk', 'chunk.unload', 'blockinfo', 'blocks', 'entities']);
  const frames: string[] = [], requests: string[] = [], framesBySocket: string[][] = [];
  const chunks: NonNullable<ReturnType<typeof inspectChunk>>[] = [];
  const blocks: Extract<ServerMessage, { type: 'blocks' }>[] = [];
  page.on('websocket', socket => {
    const ownFrames: string[] = [];
    framesBySocket.push(ownFrames);
    socket.on('framereceived', ({ payload }) => {
      let type: string;
      if (typeof payload === 'string') {
        const msg = JSON.parse(payload) as ServerMessage;
        if (!rendered.has(msg.type)) return;
        if (msg.type === 'blocks') blocks.push(msg);
        type = msg.type;
      } else {
        const chunk = inspectChunk(payload);
        if (!chunk) return;
        chunks.push(chunk);
        type = 'chunk';
      }
      ownFrames.push(type);
      frames.push(type);
    });
  });
  page.on('request', req => {
    if (/(?:\/assets\/(?:three-|WorldView-|mesher\.worker-)|\/api\/resources\/atlas\.png)/i.test(req.url())) requests.push(req.url());
  });
  return { frames, requests, framesBySocket, chunks, blocks };
}

const readGeometry = (page: Page, cx: number, cz: number) =>
  page.evaluate(([x, z]) => window.__mcDebug?.chunkGeometry?.(x, z) ?? null, [cx, cz] as const);

/** Check a full, decoded centre column and both attributes of its actual attached Three geometry. */
export async function expectWorldChunk(page: Page, observed: ReturnType<typeof observeWorld>, bedrock: number) {
  const selected = await page.evaluate(() => localStorage.getItem('mc.selected'));
  expect(selected).toBeTruthy();
  await expect.poll(() => observed.chunks.some(c => c.full && c.x === 0 && c.z === 0 && c.instanceId === selected && c.floorState === bedrock)).toBe(true);
  expect(new Set(observed.chunks.map(c => c.instanceId))).toEqual(new Set([selected]));
  await expect.poll(async () => {
    const g = await readGeometry(page, 0, 0);
    return !!g && g.vertices > 0 && g.indices > 0;
  }).toBe(true);
  return selected!;
}

/** An isolated cube adds six quads. Removing it must restore this same column's original geometry. */
export async function expectIsolatedBlockUpdate(page: Page, obs: ReturnType<typeof observeWorld>, instanceId: string,
  y: number, state: number, set: (x: number, y: number, z: number, state: number) => unknown) {
  const x = 8, z = 8;
  await expect.poll(() => new Set(obs.chunks.filter(c => c.instanceId === instanceId && c.full && Math.abs(c.x) <= 1 && Math.abs(c.z) <= 1)
    .map(c => c.x + ',' + c.z)).size).toBe(9);
  await expect.poll(() => page.evaluate(() => window.__perf?.meshQueue)).toBe(0);
  const before = (await readGeometry(page, 0, 0))!;
  const mark = obs.blocks.length;
  try {
    await set(x, y, z, state);
    await expect.poll(() => obs.blocks.slice(mark).some(m => m.instanceId === instanceId &&
      m.changes.some(([bx, by, bz, id]) => bx === x && by === y && bz === z && id === state))).toBe(true);
    await expect.poll(() => readGeometry(page, 0, 0)).toEqual({ vertices: before.vertices + 24, indices: before.indices + 36 });
  } finally {
    await set(x, y, z, 0);
  }
  await expect.poll(() => readGeometry(page, 0, 0)).toEqual(before);
  expect(new Set(obs.chunks.map(c => c.instanceId))).toEqual(new Set([instanceId]));
}

export async function openTool(page: Page, panel: string) {
  const tab = page.getByTestId(`tab-${panel}`);
  if (panel !== 'tasks' && !(await tab.isVisible())) await page.getByTestId('more-tools').click();
  await tab.click();
}

export async function selectInstance(page: Page, tab: Locator) {
  if (!(await tab.isVisible())) await page.getByTestId('instance-switcher').click();
  await tab.click();
}

export async function openWorld(page: Page) {
  const action = page.getByTestId('open-3d');
  if (await action.isVisible()) await action.click();
  await expect(page.getByTestId('world-canvas')).toBeVisible();
}

export async function createAndConnect(page: Page, name: string, user: string) {
  await page.getByTestId('new-instance').click();
  await page.getByTestId('inst-name').fill(name);
  await page.getByTestId('inst-host').fill('127.0.0.1');
  await page.getByTestId('inst-port').fill(String(E2E_PORTS.SIM));
  await page.getByTestId('inst-user').fill(user);
  await page.getByTestId('inst-adapter').selectOption('forge');
  await page.getByTestId('inst-sim').check();
  await page.getByTestId('inst-save').click();
  // never auto-connects: state must be "未连接" until the user clicks connect
  await expect(page.getByTestId('conn-state')).toHaveText('未连接');
  await page.getByTestId('connect').click();
  await expect(page.getByTestId('conn-state')).toHaveText('可操作', { timeout: 30_000 });
}

export async function pickBlock(page: Page, x: number, y: number, z: number) {
  // project the top-face centre of block (x,y,z) with the live camera, click the real canvas pixel
  await expect.poll(async () => page.evaluate(([a, b, c]) => (window as any).__mcDebug?.project?.(a, b, c)?.visible ?? false, [x + 0.5, y + 0.98, z + 0.5])).toBe(true);
  const pt = await page.evaluate(([a, b, c]) => (window as any).__mcDebug.project(a, b, c), [x + 0.5, y + 0.98, z + 0.5]);
  await page.mouse.move(pt.x, pt.y);
  await expect.poll(async () => page.evaluate(() => (window as any).__mcDebug?.hit)).toMatchObject({ x, y, z });
  await page.mouse.down();
  await page.mouse.up();
}

export async function addTarget(page: Page, name: string, kind: string, pos: [number, number, number]) {
  await page.getByTestId('tg-name').fill(name);
  await page.getByTestId('tg-kind').selectOption(kind);
  await page.getByTestId('tg-pick').click();
  await pickBlock(page, ...pos);
  await expect(page.getByTestId('tg-pos')).toHaveText(`(${pos.join(',')})`);
  await page.getByTestId('tg-save').click();
  await expect(page.getByTestId(`target-${name}`)).toBeVisible();
}


export async function simPost(path: string, body: unknown = {}) {
  const r = await fetch(`${CTL}${path}`, { method: 'POST', body: JSON.stringify(body) });
  return r.json() as Promise<any>;
}

/** Build + start "produce iron ingots then deposit" through the real editor UI (targets must exist). */
export async function buildProduceTask(page: Page, name: string, count: number) {
  await page.getByTestId('tab-tasks').click();
  await page.getByTestId('task-new').click();
  await page.getByTestId('task-name').fill(name);
  await page.getByTestId('add-step').selectOption('produce');
  await page.getByTestId('insp-source').selectOption({ label: '基地 / 原料箱（容器）' });
  await page.getByTestId('insp-machine').selectOption({ label: '基地 / 熔炉（机器）' });
  await page.getByTestId('insp-count').fill(String(count));
  await page.getByTestId('add-step').selectOption('deposit');
  await page.getByTestId('insp-target').selectOption({ label: '基地 / 输出箱（容器）' });
  await page.getByTestId('insp-item').click();
  await page.getByTestId('insp-item-q').fill('iron ingot');
  await page.locator('.picklist > div', { hasText: 'Iron Ingot' }).first().click();
  await page.getByTestId('insp-count').fill(String(count));
  await page.getByTestId('task-save').click();
  await expect(page.getByTestId('task-save')).toBeDisabled();
}

export async function startTask(page: Page) {
  await page.getByTestId('task-start').click();
  await page.getByTestId('start-confirm-ok').click();
}

export const countIn = (slots: any[], id: number) => (slots ?? []).filter(Boolean).reduce((a: number, s: any) => a + (s.id === id ? s.count : 0), 0);

/** server truth: total of an item across containers, player inventories and cursors */
export function totalOf(st: any, id: number) {
  let n = 0;
  for (const c of Object.values<any>(st.containers)) n += countIn(c.slots, id);
  for (const p of Object.values<any>(st.players)) n += countIn(p.inv, id) + (p.cursor?.id === id ? p.cursor.count : 0);
  for (const it of st.items ?? []) if (it.item?.id === id) n += it.item.count;
  return n;
}

const autoConfirm = new WeakSet<Page>();

/** the product allows at most 3 instances: remove old ones from earlier specs through the real UI (disconnect -> delete) */
export async function freeInstanceSlot(page: Page) {
  if (!autoConfirm.has(page)) {
    autoConfirm.add(page);
    page.on('dialog', (d) => void d.accept());
  }
  for (let i = 0; i < 3 && (await page.getByTestId('new-instance').isDisabled()); i++) {
    const tabs = page.locator('[data-testid^="inst-tab-"]');
    const before = await tabs.count();
    const tab = tabs.first();
    await selectInstance(page, tab);
    const disc = page.getByTestId('disconnect');
    if (await disc.isVisible()) await disc.click();
    await expect(page.getByTestId('conn-state')).toHaveText(/^(未连接|错误|断开)$/);
    await openTool(page, 'settings');
    await page.getByRole('button', { name: '删除实例' }).click();
    await expect(tabs).toHaveCount(before - 1);
  }
  await expect(page.getByTestId('new-instance')).toBeEnabled();
}

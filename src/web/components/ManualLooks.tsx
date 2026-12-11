// Textures for mod blocks that have no model files: 1.7.10 mods draw their blocks in code, so the imported resources
// cannot say directly which texture belongs to which block. Round 27: the server matches them automatically by name
// (modMatch.ts: registry name / lang key / texture file name); metadata variants of one registry entry are GUESSED by
// lang-file order and marked "推测". Here the user sees those matches, corrects one (a manual look wins), switches one
// off, or switches automatic matching off. Texture groups found by file name ("<name>_top/_side/_front") are still
// suggested for manual picks, ranked by the words of the registry and display name (shared/looks.ts). Saved in the
// resource library (all instances); the 3D view updates at once. Generic: no mod-specific tables.
import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../state/store';
import { ws } from '../state/ws';
import { world } from '../state/world';
import { LOOK_FACES, rankGroups, type AutoLookMatch, type LookFace, type LookFaces, type ManualItemLook, type ManualLook, type TextureGroup } from '../../shared/looks';
import type { CreativeItemView, CreativeTabView } from '../../shared/messages';

interface LooksData {
  groups: TextureGroup[]; previews: Record<string, string>; textures: string[]; manual: ManualLook[];
  /** automatic matching: on/off, switched-off entries, matches of the block states sent in the request */
  auto?: { enabled: boolean; off: { block: string; meta: number | null }[]; matches: AutoLookMatch[] };
}
const HOW_LABEL: Record<AutoLookMatch['how'], string> = { exact: '名字一致', pattern: '名字规律', guess: '推测' };
const HOW_TITLE: Record<AutoLookMatch['how'], string> = {
  exact: '注册名、语言键、贴图文件名一致', pattern: '贴图名＝语言名加上这个 mod 多个名字共有的前缀/后缀',
  guess: '同一个注册名的不同元数据按语言文件顺序推测，可能不对：不对就点“修改”指定正确的贴图，或点“关闭”',
};
interface Edit { reg: string; name: string; meta: number; all: boolean; faces: LookFaces }
const FACE_LABEL: Record<LookFace, string> = { top: '顶面', bottom: '底面', side: '侧面', front: '正面' };
const metaText = (m: number | null) => (m === null ? '所有元数据' : `元数据 ${m}`);
const MAX_DATALIST_OPTIONS = 50;

function filterTextures(textures: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return textures.slice(0, MAX_DATALIST_OPTIONS);
  const out: string[] = [];
  for (const t of textures) {
    if (t.toLowerCase().includes(q)) {
      out.push(t);
      if (out.length >= MAX_DATALIST_OPTIONS) break;
    }
  }
  return out;
}

function Thumb({ k, previews }: { k: string | undefined; previews: Record<string, string> }) {
  if (!k) return <span className="muted" style={{ display: 'inline-block', width: 24, textAlign: 'center' }}>—</span>;
  const src = previews[k];
  return src
    ? <img src={src} alt={k} title={k} width={24} height={24} style={{ imageRendering: 'pixelated', verticalAlign: 'middle', border: '1px solid #0003' }} />
    : <span className="muted" title={k} style={{ fontSize: 11 }}>{k}</span>;
}

export function ManualLooksSection() {
  const toast = useStore((s) => s.toast);
  const worldView = useStore((s) => s.worldView);
  const view = useStore((s) => s.resources);
  const [data, setData] = useState<LooksData | null>(null);
  const [rev, setRev] = useState(0);
  const [tick, setTick] = useState(0);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [faceQuery, setFaceQuery] = useState('');
  const [filter, setFilter] = useState('');
  const iid = view?.instanceId ?? null;
  // reload when the effective resources change (not on every job progress push of the view)
  const sig = view ? `${iid}|${view.packs.length}|${view.stats.textures}|${view.stats.textured}|${view.stats.autoMatch}` : '';
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = world.on((ev) => { if ((ev.t === 'blockinfo' || ev.t === 'reset') && !t) t = setTimeout(() => { t = null; setTick((n) => n + 1); }, 500); });
    return () => { off(); if (t) clearTimeout(t); };
  }, []);
  // mod block states of the loaded world: the server returns their automatic matches
  const seen = useMemo(() => {
    const out: [string, number][] = [];
    const have = new Set<string>();
    for (const [s, i] of world.info) {
      if (!i.reg.includes(':') || i.reg.startsWith('minecraft:') || out.length >= 600) continue;
      const meta = world.isFlattened ? 0 : (s & 15);
      const k = `${i.reg}|${meta}`;
      if (!have.has(k)) { have.add(k); out.push([i.reg, meta]); }
    }
    return out.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
  }, [tick, worldView, iid]);
  const seenSig = seen.map((x) => x.join('|')).join(',');
  useEffect(() => {
    if (!sig) return;
    let live = true;
    ws.req<LooksData>({ type: 'resources.looks', instanceId: iid, blocks: seen }).then((d) => { if (live) setData(d); }).catch(() => { if (live) setData(null); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, rev, iid, seenSig]);
  // mod blocks of the loaded world: registry name -> metadata -> display name + whether it has a look
  const blocks = useMemo(() => {
    const m = new Map<string, Map<number, { name: string; look: boolean }>>();
    for (const [s, i] of world.info) {
      if (!i.reg.includes(':') || i.reg.startsWith('minecraft:')) continue;
      const metas = m.get(i.reg) ?? new Map<number, { name: string; look: boolean }>();
      metas.set(world.isFlattened ? 0 : (s & 15), { name: i.name, look: !!i.faces });
      m.set(i.reg, metas);
    }
    return m;
  }, [tick, data, worldView, iid]);
  const faceOptions = useMemo(() => (data && edit ? filterTextures(data.textures, faceQuery) : []), [data, !!edit, faceQuery]);
  if (!data) return null;
  const manual = data.manual;
  const assigned = (reg: string, meta: number) => manual.some((l) => l.block === reg && (l.meta === meta || l.meta === null));
  const f = filter.trim().toLowerCase();
  const match = (reg: string, name: string) => !f || reg.toLowerCase().includes(f) || name.toLowerCase().includes(f);
  const auto = data.auto;
  const autoOn = auto?.enabled !== false;
  const autoAll = autoOn ? auto?.matches ?? [] : [];
  const autoKeys = new Set(autoAll.map((a) => `${a.block}|${a.meta}`));
  const autoRows = autoAll.filter((a) => match(a.block, a.name ?? a.block));
  const guessN = autoAll.filter((a) => !a.off && a.how === 'guess').length;
  const offN = autoAll.filter((a) => a.off).length;
  const missing: { reg: string; meta: number; name: string }[] = [];
  for (const [reg, metas] of blocks) for (const [meta, i] of metas) if (!i.look && !assigned(reg, meta) && !autoKeys.has(`${reg}|${meta}`) && match(reg, i.name)) missing.push({ reg, meta, name: i.name });
  missing.sort((a, b) => a.reg.localeCompare(b.reg) || a.meta - b.meta);
  const nameOf = (reg: string, meta: number | null) => blocks.get(reg)?.get(meta ?? 0)?.name ?? blocks.get(reg)?.values().next().value?.name ?? reg;
  const save = async () => {
    if (!edit) return;
    const faces = Object.fromEntries(LOOK_FACES.filter((x) => edit.faces[x]?.trim()).map((x) => [x, edit.faces[x]!.trim()]));
    if (!Object.keys(faces).length) { toast('warn', '至少指定一个面的贴图'); return; }
    try {
      await ws.req({ type: 'resources.looks.set', block: edit.reg, meta: edit.all ? null : edit.meta, faces });
      toast('info', `已为 ${edit.name}（${metaText(edit.all ? null : edit.meta)}）指定材质`);
      setEdit(null);
      setRev((n) => n + 1);
    } catch (e) { toast('error', (e as Error).message); }
  };
  const remove = (l: ManualLook) => ws.req({ type: 'resources.looks.delete', block: l.block, meta: l.meta })
    .then(() => setRev((n) => n + 1)).catch((e) => toast('error', (e as Error).message));
  const switchOff = (a: AutoLookMatch) => ws.req({ type: 'resources.auto.off', block: a.block, meta: a.meta, off: !a.off })
    .then(() => setRev((n) => n + 1)).catch((e) => toast('error', (e as Error).message));
  const setEnabled = (on: boolean) => ws.req({ type: 'resources.auto.enabled', enabled: on })
    .then(() => { toast('info', on ? '已开启 mod 名字/材质自动匹配' : '已关闭 mod 名字/材质自动匹配'); setRev((n) => n + 1); })
    .catch((e) => toast('error', (e as Error).message));
  const suggestions = edit ? rankGroups(edit.reg, edit.name, data.groups).slice(0, 8) : [];
  return (
    <>
      <h3>mod 方块材质（自动匹配＋手动指定）</h3>
      <div className="card col" data-testid="looks-section">
        {iid && !worldView && <div className="row muted">打开 3D 后可查看周围方块的材质。 <button className="small" onClick={() => useStore.getState().setWorldView(true)}>打开 3D</button></div>}
        <div className="muted" style={{ fontSize: 12 }}>
          部分旧版本（如 1.7.10）的 mod 方块由代码绘制，资源里没有直接写“哪个方块用哪张贴图”。现在按名字自动对应：注册名、语言键、贴图文件名能对上的直接使用；
          同一个注册名下的不同元数据按语言文件顺序推测，标“推测”，可能不对，可点“修改”指定或点“关闭”。
          手动指定优先，保存在材质库里，对所有实例生效；正面画在北侧（这类方块的朝向无法得知）。
        </div>
        <div className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="auto-summary">
          <span style={{ flex: 1 }}>
            自动匹配：{autoOn ? `已开启（已加载区域里 ${autoAll.length - offN} 个在用，其中 ${guessN} 个是推测${offN ? `；${offN} 个已关闭` : ''}）` : '已关闭'}
          </span>
          <button onClick={() => void setEnabled(!autoOn)} data-testid="auto-toggle">{autoOn ? '关闭自动匹配' : '开启自动匹配'}</button>
        </div>
        <div className="muted" style={{ fontSize: 12 }} data-testid="looks-summary">
          已加载区域里没有材质的 mod 方块状态：{missing.length}；已指定 {manual.length} 条；可用贴图组 {data.groups.length}
        </div>
        {(missing.length > 8 || manual.length > 8) && <input placeholder="筛选名称或注册名" value={filter} onChange={(e) => setFilter(e.target.value)} data-testid="looks-filter" />}
        <div className="col scrolllist" data-testid="looks-list">
          {autoRows.map((a) => (
            <div key={`auto|${a.block}|${a.meta}`} className="row" style={{ fontSize: 12, alignItems: 'center', opacity: a.off ? 0.55 : 1 }}
              data-testid="looks-auto" data-reg={a.block} data-meta={a.meta} data-how={a.how} data-off={a.off ? '1' : '0'}>
              <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${a.block}${a.key ? ` · ${a.key}` : ''}`}>
                {a.name ?? nameOf(a.block, a.meta)} <span className="muted">{a.block} · {metaText(a.meta)}</span>
              </div>
              {LOOK_FACES.map((x) => <Thumb key={x} k={a.faces[x]} previews={data.previews} />)}
              <span title={a.off ? '已关闭：这个方块不用自动匹配的名字和材质' : HOW_TITLE[a.how]} data-testid="looks-auto-how"
                style={{ padding: '0 5px', borderRadius: 3, color: '#fff', whiteSpace: 'nowrap', background: a.off ? '#777' : a.how === 'guess' ? '#b7791f' : '#2f855a' }}>
                {a.off ? '已关闭' : HOW_LABEL[a.how]}
              </span>
              <button onClick={() => setEdit({ reg: a.block, name: a.name ?? nameOf(a.block, a.meta), meta: a.meta, all: false, faces: { ...a.faces } })} data-testid="looks-auto-edit">修改</button>
              <button onClick={() => void switchOff(a)} data-testid="looks-auto-off">{a.off ? '恢复' : '关闭'}</button>
            </div>
          ))}
          {manual.filter((l) => match(l.block, nameOf(l.block, l.meta))).map((l) => (
            <div key={`${l.block}|${l.meta}`} className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="looks-assigned" data-reg={l.block}>
              <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={l.block}>
                {nameOf(l.block, l.meta)} <span className="muted">{l.block} · {metaText(l.meta)}</span>
              </div>
              {LOOK_FACES.map((x) => <Thumb key={x} k={l.faces[x]} previews={data.previews} />)}
              <button onClick={() => setEdit({ reg: l.block, name: nameOf(l.block, l.meta), meta: l.meta ?? 0, all: l.meta === null, faces: { ...l.faces } })}>修改</button>
              <button onClick={() => void remove(l)} data-testid="looks-delete">删除</button>
            </div>
          ))}
          {missing.map((r) => (
            <div key={`${r.reg}|${r.meta}`} className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="looks-missing" data-reg={r.reg}>
              <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.reg}>
                {r.name} <span className="muted">{r.reg} · {metaText(r.meta)}</span>
              </div>
              <span className="muted">没有材质</span>
              <button onClick={() => setEdit({ reg: r.reg, name: r.name, meta: r.meta, all: false, faces: { ...(rankGroups(r.reg, r.name, data.groups)[0]?.faces ?? {}) } })} data-testid="looks-pick">选择材质</button>
            </div>
          ))}
          {!missing.length && !manual.length && !autoRows.length && <div className="muted" style={{ fontSize: 12 }}>已加载区域里没有缺材质的 mod 方块。</div>}
        </div>
        {edit && (
          <div className="card col" data-testid="looks-editor">
            <b style={{ fontSize: 13 }}>{edit.name} <span className="muted">{edit.reg}</span></b>
            <div className="seg">
              <button className={!edit.all ? 'active' : ''} onClick={() => setEdit({ ...edit, all: false })}>只用于元数据 {edit.meta}</button>
              <button className={edit.all ? 'active' : ''} onClick={() => setEdit({ ...edit, all: true })}>所有元数据（没有单独指定的）</button>
            </div>
            {suggestions.length > 0 && <div className="muted" style={{ fontSize: 12 }}>建议（按文件名和方块名排序，点“用这组”后再保存）：</div>}
            {suggestions.map((g) => (
              <div key={g.id} className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="looks-suggestion" data-group={g.id}>
                <span style={{ flex: 1 }}>{g.id}</span>
                {LOOK_FACES.map((x) => <Thumb key={x} k={g.faces[x]} previews={data.previews} />)}
                <button onClick={() => setEdit({ ...edit, faces: { ...g.faces } })}>用这组</button>
              </div>
            ))}
            {LOOK_FACES.map((x) => (
              <label key={x} className="row" style={{ fontSize: 12, alignItems: 'center' }}>
                <span style={{ width: 40 }}>{FACE_LABEL[x]}</span>
                <input list="looks-textures" value={edit.faces[x] ?? ''} placeholder={x === 'side' ? '其余各面' : '空＝用侧面'} style={{ flex: 1 }}
                  onFocus={(e) => setFaceQuery(e.target.value)}
                  onChange={(e) => { setFaceQuery(e.target.value); setEdit({ ...edit, faces: { ...edit.faces, [x]: e.target.value } }); }} data-testid={`looks-face-${x}`} />
                <Thumb k={edit.faces[x]} previews={data.previews} />
              </label>
            ))}
            <datalist id="looks-textures">{faceOptions.map((t) => <option key={t} value={t} />)}</datalist>
            <div className="row">
              <button onClick={() => void save()} data-testid="looks-save">保存</button>
              <button onClick={() => setEdit(null)}>取消</button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Inventory icons of mod items: many 1.7.10 mod items are drawn in code as well, so the resources cannot say which
// texture is their icon. Automatic name matching covers most; the rest (no icon, or a guessed one) can be given an
// icon texture here by hand. Saved in the resource library (all instances); inventories update at once.
interface ItemLooksData { manual: ManualItemLook[]; previews: Record<string, string>; suggestions: string[]; textures: string[] }
interface ItemEdit { reg: string; name: string; meta: number; all: boolean; tex: string }
const damageText = (m: number | null) => (m === null ? '所有损伤值' : `损伤值 ${m}`);
const MAX_ITEM_ROWS = 150;

export function ManualItemLooksSection() {
  const toast = useStore((s) => s.toast);
  const view = useStore((s) => s.resources);
  const selected = useStore((s) => s.selected);
  const conn = useStore((s) => (s.selected ? s.instances[s.selected]?.conn : undefined));
  const iconsBase = view?.icons?.base;
  const [data, setData] = useState<ItemLooksData | null>(null);
  const [items, setItems] = useState<CreativeItemView[] | null>(null);
  const [rev, setRev] = useState(0);
  const [edit, setEdit] = useState<ItemEdit | null>(null);
  const [filter, setFilter] = useState('');
  const [showAll, setShowAll] = useState(false);
  const iid = view?.instanceId ?? null;
  const sig = view ? `${iid}|${view.packs.length}|${view.stats.textures}|${view.stats.itemTextures}|${iconsBase ?? ''}` : '';
  // the instance's items (its registry: mod items need a connection once) with their current icons
  useEffect(() => {
    if (!selected || conn !== 'ready') { setItems(null); return; }
    let live = true;
    ws.req<CreativeTabView[]>({ type: 'items.creative', instanceId: selected })
      .then((t) => { if (live) setItems(t.find((x) => x.id === 'search')?.items ?? []); }).catch(() => { if (live) setItems(null); });
    return () => { live = false; };
  }, [selected, conn, sig, rev]);
  // preview of a typed texture: asked for once it names a texture of the list
  const [pv, setPv] = useState('');
  useEffect(() => {
    if (!sig) return;
    let live = true;
    ws.req<ItemLooksData>({ type: 'resources.itemLooks', instanceId: iid, ...(edit ? { item: { reg: edit.reg, name: edit.name } } : {}), ...(pv ? { preview: [pv] } : {}) })
      .then((d) => { if (live) setData(d); }).catch(() => { if (live) setData(null); });
    return () => { live = false; };
  }, [sig, rev, iid, edit?.reg, edit?.name, pv]);
  const itemTexOptions = useMemo(() => (data && edit ? filterTextures(data.textures, edit.tex) : []), [data, edit?.tex, !!edit]);
  if (!data) return null;
  const manual = data.manual;
  const mods = (items ?? []).filter((it) => it.registry.includes(':') && !it.registry.startsWith('minecraft:'));
  const assigned = (reg: string, meta: number) => manual.find((l) => l.item === reg && l.meta === meta) ?? manual.find((l) => l.item === reg && l.meta === null);
  const f = filter.trim().toLowerCase();
  const match = (reg: string, name: string) => !f || reg.toLowerCase().includes(f) || name.toLowerCase().includes(f);
  const noIcon = mods.filter((it) => !it.icon && !assigned(it.registry, it.damage));
  const guessed = mods.filter((it) => it.icon && it.guess && !assigned(it.registry, it.damage));
  const rows = (showAll ? mods.filter((it) => !assigned(it.registry, it.damage)) : [...noIcon, ...guessed]).filter((it) => match(it.registry, it.name));
  const nameOf = (reg: string, meta: number | null) => mods.find((it) => it.registry === reg && (meta === null || it.damage === meta))?.name ?? reg;
  const icon = (k: string | undefined) => (k && iconsBase ? <img src={`${iconsBase}&k=${encodeURIComponent(k)}`} alt="" width={24} height={24} style={{ imageRendering: 'pixelated', verticalAlign: 'middle' }} /> : <span className="muted" style={{ display: 'inline-block', width: 24, textAlign: 'center' }}>—</span>);
  const save = async () => {
    if (!edit) return;
    const tex = edit.tex.trim();
    if (!tex) { toast('warn', '先选一张贴图'); return; }
    try {
      await ws.req({ type: 'resources.itemLooks.set', item: edit.reg, meta: edit.all ? null : edit.meta, tex });
      toast('info', `已为 ${edit.name}（${damageText(edit.all ? null : edit.meta)}）指定图标`);
      setEdit(null);
      setRev((n) => n + 1);
    } catch (e) { toast('error', (e as Error).message); }
  };
  const remove = (l: ManualItemLook) => ws.req({ type: 'resources.itemLooks.delete', item: l.item, meta: l.meta })
    .then(() => setRev((n) => n + 1)).catch((e) => toast('error', (e as Error).message));
  const pick = (it: CreativeItemView) => setEdit({ reg: it.registry, name: it.name, meta: it.damage, all: false, tex: '' });
  return (
    <>
      <h3>mod 物品图标（手动指定）</h3>
      <div className="card col" data-testid="item-looks-section">
        <div className="muted" style={{ fontSize: 12 }}>
          部分旧版本（如 1.7.10）的 mod 物品由代码绘制，资源里没有写“哪个物品用哪张图标”。自动匹配对不上（没有图标）或只是推测的，可以在这里手动指定一张贴图；
          手动指定优先，保存在材质库里，对所有实例生效。
        </div>
        {!items && <div className="muted" style={{ fontSize: 12 }} data-testid="item-looks-offline">物品列表来自实例的物品注册表：先选择一个实例并连接（进入世界）后显示。已指定的条目仍可修改或删除。</div>}
        {items && <div className="muted" style={{ fontSize: 12 }} data-testid="item-looks-summary">mod 物品 {mods.length} 个：没有图标 {noIcon.length}，图标是推测的 {guessed.length}；已手动指定 {manual.length} 条</div>}
        <div className="row" style={{ fontSize: 12, alignItems: 'center' }}>
          <input placeholder="筛选名称或注册名" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: 1 }} data-testid="item-looks-filter" />
          {items && <label className="row" style={{ alignItems: 'center', gap: 4 }}><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} data-testid="item-looks-all" />显示全部 mod 物品</label>}
        </div>
        <div className="col scrolllist" data-testid="item-looks-list">
          {manual.filter((l) => match(l.item, nameOf(l.item, l.meta))).map((l) => (
            <div key={`m|${l.item}|${l.meta}`} className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="item-looks-assigned" data-reg={l.item}>
              <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${l.item} → ${l.tex}`}>
                {nameOf(l.item, l.meta)} <span className="muted">{l.item} · {damageText(l.meta)}</span>
              </div>
              <Thumb k={l.tex} previews={data.previews} />
              <button onClick={() => setEdit({ reg: l.item, name: nameOf(l.item, l.meta), meta: l.meta ?? 0, all: l.meta === null, tex: l.tex })}>修改</button>
              <button onClick={() => void remove(l)} data-testid="item-looks-delete">删除</button>
            </div>
          ))}
          {rows.slice(0, MAX_ITEM_ROWS).map((it) => (
            <div key={`${it.registry}|${it.damage}`} className="row" style={{ fontSize: 12, alignItems: 'center' }} data-testid="item-looks-row" data-reg={it.registry} data-meta={it.damage}>
              {icon(it.icon)}
              <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.registry}>
                {it.name} <span className="muted">{it.registry} · {damageText(it.damage)}</span>
              </div>
              <span className="muted">{!it.icon ? '没有图标' : it.guess ? '推测' : ''}</span>
              <button onClick={() => pick(it)} data-testid="item-looks-pick">指定图标</button>
            </div>
          ))}
          {rows.length > MAX_ITEM_ROWS && <div className="muted" style={{ fontSize: 12 }}>还有 {rows.length - MAX_ITEM_ROWS} 个，请用上面的筛选缩小范围</div>}
          {items && !rows.length && !manual.length && <div className="muted" style={{ fontSize: 12 }}>没有缺图标或图标是推测的 mod 物品。</div>}
        </div>
        {edit && (
          <div className="card col" data-testid="item-looks-editor">
            <b style={{ fontSize: 13 }}>{edit.name} <span className="muted">{edit.reg}</span></b>
            <div className="seg">
              <button className={!edit.all ? 'active' : ''} onClick={() => setEdit({ ...edit, all: false })}>只用于损伤值 {edit.meta}</button>
              <button className={edit.all ? 'active' : ''} onClick={() => setEdit({ ...edit, all: true })}>所有损伤值（没有单独指定的）</button>
            </div>
            {data.suggestions.length > 0 && <div className="muted" style={{ fontSize: 12 }}>建议（按贴图文件名和物品名排序）：</div>}
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {data.suggestions.map((k) => (
                <button key={k} onClick={() => setEdit({ ...edit, tex: k })} className={edit.tex === k ? 'active' : ''} title={k} data-testid="item-looks-suggestion" data-tex={k}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
                  <Thumb k={k} previews={data.previews} /> {k.slice(k.lastIndexOf('/') + 1)}
                </button>
              ))}
            </div>
            <label className="row" style={{ fontSize: 12, alignItems: 'center' }}>
              <span style={{ width: 40 }}>贴图</span>
              <input list="item-looks-textures" value={edit.tex} placeholder="例如 chisel:items/chisel_iron（物品贴图在前，也可以用方块贴图）" style={{ flex: 1 }}
                onChange={(e) => { const v = e.target.value; setEdit({ ...edit, tex: v }); if (data.textures.includes(v.trim()) && !data.previews[v.trim()]) setPv(v.trim()); }} data-testid="item-looks-tex" />
              <Thumb k={edit.tex.trim() || undefined} previews={data.previews} />
            </label>
            <datalist id="item-looks-textures">{itemTexOptions.map((t) => <option key={t} value={t} />)}</datalist>
            <div className="row">
              <button onClick={() => void save()} data-testid="item-looks-save">保存</button>
              <button onClick={() => setEdit(null)}>取消</button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

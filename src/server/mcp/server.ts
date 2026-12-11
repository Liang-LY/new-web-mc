import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { chatTextForDisplay } from '../../shared/chat-privacy.js';
import type { McpActivityEntry } from '../../shared/types.js';
import { versionSpecOf } from '../../shared/versions.js';
import {
  mcpAnnotateKnowledge,
  mcpBatchBlocks,
  mcpDropItems,
  mcpInteractWorld,
  mcpManageTarget,
  mcpManageTask,
  mcpModControl,
  mcpMoveTo,
  mcpOperateWindow,
  mcpRunTaskPlan,
  mcpSendChat,
  mcpSendPluginMessage,
} from './actions.js';
import { computeModListHash } from './knowledge.js';
import { inspectWindow, inspectWorld, observeSnapshot, searchCatalog, WORLD_HORIZONTAL_LIMIT, type McpDeps } from './views.js';

const horizontalCoordinate = () => z.number().finite().min(-WORLD_HORIZONTAL_LIMIT).max(WORLD_HORIZONTAL_LIMIT);
const vec3Schema = z.object({
  x: horizontalCoordinate().describe('X(±3e7)'),
  y: z.number().finite().describe('Y(-64..319)'),
  z: horizontalCoordinate().describe('Z(±3e7)'),
}).strict();

function jsonContent(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

function summarizeMcpArgs(tool: string, args: Record<string, unknown>): string {
  const pos = (args.pos ?? args.center) as { x: number; y: number; z: number } | undefined;
  const posStr = pos ? `(${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)})` : '';
  switch (tool) {
    case 'observe_snapshot':
      return `半径 ${args.entityRadius ?? 16}`;
    case 'inspect_world':
      return `${String(args.mode ?? 'block')}${posStr ? ' ' + posStr : ''}${args.radius ? ` r=${args.radius}` : ''}`;
    case 'inspect_window':
      return args.expandSlot !== undefined ? `展开槽 #${args.expandSlot}` : '当前窗口';
    case 'search_catalog':
      return `“${String(args.query ?? '').slice(0, 40)}”`;
    case 'move_to':
      return posStr ? `前往 ${posStr}` : '寻路移动';
    case 'interact_world':
      return `${String(args.action ?? '')}${posStr ? ' ' + posStr : ''}${args.itemReg ? ` [${String(args.itemReg)}]` : ''}${args.entityId !== undefined ? ` #${args.entityId}` : ''}`;
    case 'batch_blocks': {
      const list = Array.isArray(args.actions) ? args.actions : [];
      return `${list.length} 个方块 (${list.slice(0, 2).map((a: any) => a?.op ?? '?').join(',')}${list.length > 2 ? ',…' : ''})`;
    }
    case 'drop_items':
      return `${args.itemReg ?? (args.slot !== undefined ? `槽#${args.slot}` : '物品')} (${args.count ?? 'one'})`;
    case 'operate_window':
      return `${String(args.action ?? '')}${args.itemReg ? ` ${String(args.itemReg)}` : ''}${args.slot !== undefined ? ` 槽#${args.slot}` : ''}${posStr ? ' ' + posStr : ''}`;
    case 'send_chat': {
      const safe = chatTextForDisplay(String(args.text ?? ''));
      return safe.slice(0, 60);
    }
    case 'send_plugin_message':
      return String(args.channel ?? '');
    case 'mod_control':
      return `${String(args.action ?? 'list')}${args.control ? `:${String(args.control)}` : ''}${posStr ? ' ' + posStr : ''}`;
    case 'run_task_plan':
      return String(args.taskId ?? (args.task as { name?: string } | undefined)?.name ?? '临时计划');
    case 'manage_task':
      return `${String(args.action ?? 'status')}`;
    case 'manage_target':
      return `${String(args.action ?? 'list')}${args.name ? `「${String(args.name)}」` : ''}`;
    case 'annotate_knowledge':
      return `${String(args.kind ?? '')}${args.reg ? ` ${String(args.reg)}` : ''}`;
    case 'request_human_help':
      return `${String(args.kind ?? '')}: ${String(args.title ?? '').slice(0, 40)}`;
    default:
      return '';
  }
}

function summarizeMcpResult(data: unknown): string {
  if (!data || typeof data !== 'object') return '完成';
  const r = data as Record<string, any>;
  if (typeof r.succeeded === 'number' && typeof r.total === 'number') {
    return `成功 ${r.succeeded}/${r.total}${r.skipped ? ` 跳过 ${r.skipped}` : ''}${r.failed ? ` 失败 ${r.failed}` : ''} (${r.durationMs ?? 0}ms)`;
  }
  if (typeof r.result?.totalMovedCount === 'number') return `转移 ${r.result.totalMovedCount} 个`;
  if (typeof r.result?.craftedTimes === 'number') return `合成 ${r.result.craftedTimes} 次 (${r.result.totalOutputCount ?? 0} 个)`;
  if (typeof r.outcome === 'string') return r.outcome;
  if (typeof r.status === 'string') return r.status;
  if (r.receipt?.outcome) return String(r.receipt.outcome);
  if (r.resolution?.decision) return `人工回应: ${r.resolution.decision}`;
  if (r.timedOut) return '等待人工超时';
  if (Array.isArray(r.matches)) return `匹配 ${r.matches.length} 项`;
  if (Array.isArray(r.columns)) return `地表 ${r.columns.length} 列`;
  if (Array.isArray(r.blocks)) return `查询 ${r.blocks.length} 方块`;
  if (r.window) return `窗口 ${r.window.type ?? 'open'}`;
  if (r.conn) return `状态 ${r.conn}`;
  return '成功';
}

function wrapTool<A>(
  deps: McpDeps,
  toolName: string,
  category: McpActivityEntry['category'],
  fn: (args: A) => unknown | Promise<unknown>,
) {
  return async (args: A) => {
    const rec = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const iid = typeof rec.instanceId === 'string' && rec.instanceId ? rec.instanceId : null;
    const actId = iid ? deps.mcp.recordToolStart(iid, toolName, category, summarizeMcpArgs(toolName, rec)) : null;
    try {
      const data = await fn(args);
      const r = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
      const batchAllFailed = !!(r && r.ok === false && r.succeeded === 0 && r.skipped === 0 && typeof r.failed === 'number' && r.failed > 0);
      const nestedResult = r?.result && typeof r.result === 'object' ? (r.result as Record<string, unknown>) : null;
      const transferAllFailed = !!(nestedResult && nestedResult.ok === false && nestedResult.totalMovedCount === 0 && Array.isArray(nestedResult.failures) && nestedResult.failures.length > 0);
      const unconfirmedGridClick = toolName === 'mod_control' && r?.control === 'me_click' && r.ok === false;
      const failed = batchAllFailed || transferAllFailed || unconfirmedGridClick;
      if (iid) deps.mcp.recordToolFinish(iid, actId, !failed, summarizeMcpResult(data));
      return failed ? { isError: true, ...jsonContent(data) } : jsonContent(data);
    } catch (e) {
      let msg = (e as Error).message;
      if (msg === '实例不存在') {
        const avail = [...deps.mgr.entries.values()]
          .map((en) => `${en.inst.config.id} (${en.inst.config.name}, ${en.inst.mcVersion}, ${en.inst.conn})`)
          .join('; ');
        msg = avail
          ? `实例不存在（${iid ?? '未传'}）。当前可用实例: ${avail}。可先调 observe_snapshot({}) 或读取 mc://instances`
          : `实例不存在（${iid ?? '未传'}）。当前尚未配置任何实例，请先在网页控制台创建并连接实例`;
      }
      if (iid) deps.mcp.recordToolFinish(iid, actId, false, msg);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `错误: ${msg}` }],
      };
    }
  };
}

const MCP_INSTRUCTIONS = [
  'new-web-mc MCP 协同指南：',
  '1. 首步直接调用 observe_snapshot({})（可省略 instanceId 自动发现并定位就绪实例）或读取只读资源 mc://instances 获取 instanceId、坐标、游戏模式、背包、capabilities（如 hasOffhand、defaultMinY）与控制权状态。',
  '2. 探测地形用 inspect_world（例: { instanceId, mode:"scan", center:{x,y,z}, radius:24, blocks:["mod:block"] } 最大半径 32 并直接返回匹配坐标 matches[]；block 最多 256 个 positions[]；surface 返回地表高度与平坦地基）；查物品/方块用 search_catalog（1.12.2 多 meta 模组会返回同 reg 下已知/推断 meta 变体）。',
  '3. 严禁并发调用写入类工具（move_to、interact_world、batch_blocks、drop_items、operate_window、mod_control(exec)、send_chat、send_plugin_message、run_task_plan）：同一时刻只允许一个写操作在飞。',
  '4. 建造或挖矿优先合并为大批量 batch_blocks（单次最多 1024 格，键名为 actions[] 与 itemReg，不要传 blocks 或 reg；内置 3D 手长球面排序、创造自动 3D 飞行、生存自动垫脚手架与回收、铁栏杆等非完整方块免 face 叠放、铁砧/楼梯/熔炉等朝向方块幂等跳过、生存自动切最快挖掘工具及快捷栏工具/食物保护）；move_to 飞行到达地面默认自动着陆（悬停传 land:false）；interact_world 支持 lookAt 自动瞄准、subPart 多臂管道精确点击，以及水桶/空桶 use_block 自动对齐面射线倒舀水；drop_items 须显式指定 slot 或 itemReg，传整数方块坐标 aimAt 时自动居中并做抛物线重力补偿。',
  '5. 容器/Mod 机器/创造补货用 operate_window（open 已直接返回 playerSlotRange/containerNonEmpty/playerNonEmpty，省去二次 inspect_window；creative_set 须显式传 itemReg，清空须 itemReg:null）；注意部分 Mod 窗口玩家背包槽位不在末尾，务必按返回的真实槽位索引操作；遇到已适配 Mod 机器（Mekanism/Thermal/IC2/AE2/Botania/Thaumcraft/StorageDrawers/Tinkers）先调 mod_control(action:"list", pos) 查可用控制项与 params，再调 mod_control(action:"exec")；可用 manage_target 绑定作业目标后交由 run_task_plan 自动化。',
].join('\n');

export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer(
    { name: 'new-web-mc', version: '0.1.0' },
    { instructions: MCP_INSTRUCTIONS },
  );

  // ---------------- Resources ----------------
  server.registerResource(
    'instances',
    'mc://instances',
    {
      title: '实例列表与能力位',
      description: '列出所有已配置 Minecraft 实例、连接状态、VersionSpec 能力位与 MCP 控制权锁状态',
      mimeType: 'application/json',
    },
    async () => {
      const list = [...deps.mgr.entries.values()].map((e) => {
        const id = e.inst.config.id;
        return {
          ...deps.mgr.summary(id),
          capabilities: versionSpecOf(e.inst.mcVersion),
          mcp: deps.mcp.stateView(id),
        };
      });
      return {
        contents: [{ uri: 'mc://instances', mimeType: 'application/json', text: JSON.stringify(list) }],
      };
    },
  );

  server.registerResource(
    'instance_targets',
    new ResourceTemplate('mc://instance/{instanceId}/targets', {
      list: async () => ({
        resources: [...deps.mgr.entries.keys()].map((id) => ({
          uri: `mc://instance/${id}/targets`,
          name: `Targets for ${id}`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: '实例已绑定空间目标与备注',
      description: '返回指定实例的容器/机器/坐标/区域 Target，含槽位说明与保护标志',
      mimeType: 'application/json',
    },
    async (uri, vars) => {
      const instanceId = String(vars.instanceId ?? '');
      deps.mgr.get(instanceId);
      const list = deps.mgr.targets.filter((t) => t.instanceId === instanceId);
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(list, null, 2) }] };
    },
  );

  server.registerResource(
    'instance_knowledge',
    new ResourceTemplate('mc://instance/{instanceId}/knowledge', {
      list: async () => ({
        resources: [...deps.mgr.entries.keys()].map((id) => ({
          uri: `mc://instance/${id}/knowledge`,
          name: `Knowledge for ${id}`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: '实例知识库与模组配方线索',
      description: '返回四级来源知识库条目（user > verified > static_hint > ai_hypothesis）及当前服务器 modListHash',
      mimeType: 'application/json',
    },
    async (uri, vars) => {
      const instanceId = String(vars.instanceId ?? '');
      const { inst } = deps.mgr.get(instanceId);
      const modHash = computeModListHash(inst.fmlMods());
      const prof = deps.library.profileFor(instanceId);
      const payload = {
        instanceId,
        modListHash: modHash,
        entries: deps.knowledge.list(modHash),
        staticRecipeHints: [...(prof.recipes ?? []), ...deps.knowledge.externalStaticHints()].slice(0, 2000),
        staticHintsUnverified: true,
      };
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }] };
    },
  );

  server.registerResource(
    'instance_tasks',
    new ResourceTemplate('mc://instance/{instanceId}/tasks', {
      list: async () => ({
        resources: [...deps.mgr.entries.keys()].map((id) => ({
          uri: `mc://instance/${id}/tasks`,
          name: `Tasks for ${id}`,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: '实例自动化任务与运行状态',
      description: '返回实例已保存任务树与当前 TaskRunner 运行态',
      mimeType: 'application/json',
    },
    async (uri, vars) => {
      const instanceId = String(vars.instanceId ?? '');
      deps.mgr.get(instanceId);
      const payload = {
        runtime: deps.mgr.runtimeView(instanceId),
        tasks: deps.mgr.tasks.filter((t) => t.instanceId === instanceId),
      };
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }] };
    },
  );

  // ---------------- L1: Read-Only Perception Tools ----------------
  server.registerTool(
    'observe_snapshot',
    {
      title: '观测当前全局快照（可省略 instanceId 发现实例）',
      description: '只读获取实例状态、玩家坐标/血量/饥饿度、控制权锁、任务状态、背包非空槽位（含简化NBT）、附近实体（含掉落物与敌对属性）、最近聊天及 actionBar。首次接入可省略 instanceId：存在唯一就绪/唯一实例时自动选中并返回快照，存在多个或无实例时返回实例列表。',
      inputSchema: {
        instanceId: z.string().trim().nullish().describe('实例 ID；省略/空串/null 自动发现实例'),
        entityRadius: z.number().min(1).max(64).optional().describe('实体搜索半径(默认24)'),
        maxEntities: z.number().int().min(1).max(100).optional().describe('实体上限(默认30)'),
        maxChat: z.number().int().min(0).max(50).optional().describe('聊天条数(默认10)'),
        includeNbt: z.boolean().optional().describe('含物品简化NBT(默认true)'),
        includeRecentActions: z.boolean().optional().describe('含近期MCP动作(默认false)'),
        recentActionsLimit: z.number().int().min(1).max(40).optional().describe('近期动作上限(默认12)'),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(deps, 'observe_snapshot', 'read', (args) => observeSnapshot(deps, args)),
  );

  server.registerTool(
    'inspect_world',
    {
      title: '探测世界方块与TileEntity',
      description: '只读探测世界：scan（搜周边方块/TE，传 blocks 或 hasTileEntity 直接返回 matches[]）、surface（查地表 standY 与平坦地基 flatSpots）、raycast（视线命中）、block（单点 pos 或批量 positions[] 最多 256 格详情）。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID（可先调 observe_snapshot({}) 获取）'),
        mode: z.enum(['block', 'raycast', 'scan', 'surface']).describe('探测模式：block=查指定坐标 | scan=球形扫描 | surface=查地表与平地 | raycast=视线射线命中'),
        pos: vec3Schema.optional().describe('block 模式的单点坐标，或 scan/surface 的中心坐标（默认玩家位置）'),
        center: vec3Schema.optional().describe('scan/surface 的中心坐标别名（与 pos 等价）'),
        positions: z.array(vec3Schema).min(1).max(256).optional().describe('block 模式批量查询的坐标数组（最多 256 格）'),
        radius: z.number().int().min(1).max(32).optional().describe('扫描半径：scan 默认 6 最大 32；surface 默认 5 最大 16'),
        blocks: z.array(z.string().min(1).max(120)).max(32).optional().describe('scan 模式按注册名过滤（如 ["minecraft:chest","mekanism:machineblock"]），传此项时直接返回 matches[]'),
        hasTileEntity: z.boolean().optional().describe('scan 模式仅筛选含 TileEntity/方块实体的方块（true 时返回 matches[]）'),
        maxResults: z.number().int().min(1).max(200).optional().describe('scan 的 matches[] 或 surface 的 columns 返回上限（scan 默认 40，surface 默认 64）'),
        includeSummary: z.boolean().optional().describe('scan 模式是否返回按方块种类统计的 summary（未过滤时默认 true）'),
        includeSubBoxes: z.boolean().optional().describe('block 模式 >4 格时是否展开子碰撞箱 subBoxes（默认 false 仅返回 hasSubBoxes）'),
        yaw: z.number().finite().optional().describe('raycast 模式覆盖视线水平角 yaw（度，默认角色当前朝向）'),
        pitch: z.number().finite().optional().describe('raycast 模式覆盖视线俯仰角 pitch（度，-90 仰视到 90 俯视）'),
        maxDistance: z.number().min(1).max(32).optional().describe('raycast 最大探测距离（格，默认 8）'),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(deps, 'inspect_world', 'read', (args) => inspectWorld(deps, args)),
  );

  server.registerTool(
    'inspect_window',
    {
      title: '检查当前容器/背包窗口',
      description: '只读查看当前打开的容器或玩家背包、GUI 布局、playerSlotRange、modUi/meGrid（AE2 实时网格）及 modChannelWarning；可传 expandSlot 展开单槽深层 NBT。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        expandSlot: z.number().int().min(0).max(250).optional().describe('需要展开完整深层 NBT 的窗口槽位编号'),
        includeRawHex: z.boolean().optional().describe('是否返回未截断的 Mod 私有频道原始报文 hex（默认 false 仅预览前 64 字节）'),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(deps, 'inspect_window', 'read', (args) => inspectWindow(deps, args)),
  );

  server.registerTool(
    'search_catalog',
    {
      title: '检索物品/方块/语言/知识库',
      description: '跨 Forge 注册表、已观测物品、导入的 .lang/.json 本地化词典与实例知识库搜索注册名、meta 变体和中文译名。',
      inputSchema: {
        instanceId: z.string().min(1).optional().describe('可选实例 ID（传入可同时检索该实例的 Forge 注册表与知识库）'),
        query: z.string().max(120).describe('搜索关键词（支持注册名片段、英文名或中文译名，如 "iron"、"圆石"、"mekanism:"）'),
        limit: z.number().int().min(1).max(100).optional().describe('返回条数上限（默认 25）'),
        includeLang: z.boolean().optional().describe('是否同时搜索 .lang/.json 全量本地化文本/手册词条（默认 false）'),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(deps, 'search_catalog', 'read', (args) => searchCatalog(deps, args)),
  );

  // ---------------- L2: Direct Atomic Action Tools ----------------
  server.registerTool(
    'move_to',
    {
      title: 'A* 寻路移动',
      description: '通过后端物理引擎与 A* 寻路走到目标坐标附近（创造/可飞行模式遇高空目标自动切换 3D 飞行，到达可站立地面上方默认自动降落着陆），返回服务端确认回执。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        pos: vec3Schema.describe('目标坐标（方块坐标或精确浮点坐标）'),
        range: z.number().min(0).max(6).optional().describe('到达判定距离（格，默认 1.5；靠近交互建议 2..3）'),
        timeoutMs: z.number().int().min(500).max(60000).optional().describe('寻路移动超时时间（毫秒，默认 20000）'),
        land: z.boolean().optional().describe('飞行抵达地面/半砖上方时是否自动降落着陆（默认 true；空中悬停传 false）'),
      },
    },
    wrapTool(deps, 'move_to', 'write', (args) => mcpMoveTo(deps, args)),
  );

  server.registerTool(
    'interact_world',
    {
      title: '世界交互（右键/轻敲/放置/挖掘/使用物品/实体）',
      description: '执行单个世界交互原语并返回因果回执。use_block/tap_block/place_block/dig_block 需传 pos；use_entity/attack_entity 需传 entityId；use_item/eat 无需 pos（可用 lookAt 瞄准）。多格建造/挖矿请优先用 batch_blocks。',
      inputSchema: z.object({
        instanceId: z.string().min(1).describe('实例 ID'),
        action: z.enum(['use_block', 'tap_block', 'place_block', 'dig_block', 'use_item', 'eat', 'swap_offhand', 'use_entity', 'attack_entity'])
          .describe('use_block=右键方块/倒舀液 | tap_block=轻敲 | place_block=放方块 | dig_block=挖掘 | use_item=用物品 | eat=吃 | swap_offhand=换副手 | use_entity/attack_entity=实体'),
        pos: vec3Schema.optional().describe('目标方块坐标(place_block为空气格)'),
        face: z.number().int().min(0).max(5).optional().describe('面朝向:0下 1上 2北 3南 4西 5东'),
        cursor: z.object({
          x: z.number().min(0).max(1).describe('局部X(0..1)'),
          y: z.number().min(0).max(1).describe('局部Y(0..1)'),
          z: z.number().min(0).max(1).describe('局部Z(0..1)'),
        }).strict().optional().describe('面内点击点(0..1)'),
        subPart: z.string().min(1).max(32).optional().describe('多臂管道子部件名(见subBoxes)'),
        lookAt: vec3Schema.optional().describe('自动瞄准世界坐标(use_item常用)'),
        yaw: z.number().finite().optional().describe('水平视角yaw(度)'),
        pitch: z.number().min(-90).max(90).optional().describe('俯仰角pitch(-90..90)'),
        sneak: z.boolean().optional().describe('是否潜行(靠容器放块传true)'),
        hand: z.union([z.literal(0), z.literal(1)]).optional().describe('0=主手(默认) 1=副手'),
        holdMs: z.number().int().min(0).max(5000).optional().describe('按住右键毫秒数'),
        entityId: z.number().int().optional().describe('实体ID(use/attack_entity必填)'),
        allowTileEntity: z.boolean().optional().describe('dig_block拆箱子/机器须传true'),
        hotbarSlot: z.number().int().min(0).max(8).optional().describe('快捷栏索引0..8'),
        itemReg: z.string().min(1).max(128).optional().describe('纯注册名(不含:meta)'),
        meta: z.number().int().min(0).max(32767).optional().describe('1.12/1.7物品meta(默认0)'),
        nbt: z.union([z.string().max(16384), z.record(z.unknown())]).optional().describe('创造补货NBT'),
        autoMove: z.boolean().optional().describe('默认false；超出手长或重叠时传true自动靠近/让位'),
        autoCreative: z.boolean().optional().describe('创造缺料自动补货(默认true)'),
        allowOverwriteNbt: z.boolean().optional().describe('创造补货允许覆盖NBT槽(默认false)'),
        watchCoords: z.array(vec3Schema).max(24).optional().describe('回执额外观察坐标'),
      }).strict(),
    },
    wrapTool(deps, 'interact_world', 'write', (args) => mcpInteractWorld(deps, args)),
  );

  server.registerTool(
    'batch_blocks',
    {
      title: '批量放置/挖掘方块（单回合建造）',
      description: '单次互斥动作执行最多 1024 格 place/dig（严格校验字段：键名须为 actions[] 与 itemReg，不接受 blocks 或 reg）。内置 3D 手长球面排序、创造自动 3D 飞行、生存自动垫脚手架与回收、铁栏杆等非完整方块免 face 叠放、朝向方块幂等跳过、生存挖掘自动切最快工具与快捷栏工具/食物防挤占。生存空手挖硬方块耗时较长，建议备好工具并分批。',
      inputSchema: z.object({
        instanceId: z.string().min(1).describe('目标实例 ID'),
        actions: z.array(z.object({
          op: z.enum(['place', 'dig']).describe('操作类型：place=在 pos 放方块 | dig=挖掉 pos 方块'),
          pos: vec3Schema.describe('目标方块整数坐标'),
          itemReg: z.string().min(1).max(128).optional().describe('place 时要放的纯注册名（不含 :meta，如 "minecraft:stone"）或 dig 时指定工具'),
          meta: z.number().int().min(0).max(32767).optional().describe('1.12.2/1.7.10 方块/物品 meta 值（不要拼在 itemReg 后）'),
          ignoreMeta: z.boolean().optional().describe('幂等跳过检测时是否忽略该格 meta 差异（覆盖顶层 ignoreMeta）'),
          nbt: z.union([z.string().max(16384), z.record(z.unknown())]).optional().describe('创造补货附带的 NBT'),
          hotbarSlot: z.number().int().min(0).max(8).optional().describe('指定该格使用的快捷栏槽位 0..8（覆盖顶层 hotbarSlot）'),
          face: z.number().int().min(0).max(5).optional().describe('放置支撑面或挖掘面：0=下 1=上 2=北 3=南 4=西 5=东'),
          cursor: z.object({
            x: z.number().min(0).max(1).describe('方块面局部 X (0..1)'),
            y: z.number().min(0).max(1).describe('方块面局部 Y (0..1)'),
            z: z.number().min(0).max(1).describe('方块面局部 Z (0..1)'),
          }).strict().optional().describe('表面精确点击点 (0..1)，例如放上半砖时 y=0.8'),
          yaw: z.number().finite().optional().describe('放置前朝向水平角 yaw（度，决定楼梯/熔炉/箱子方向）'),
          pitch: z.number().min(-90).max(90).optional().describe('放置前俯仰角 pitch（度）'),
          sneak: z.boolean().optional().describe('是否潜行放置（靠容器/机器放方块默认自动处理）'),
          allowTileEntity: z.boolean().optional().describe('dig 挖箱子/机器等 TileEntity 时须显式传 true'),
        }).strict()).min(1).max(1024).describe('待执行的方块操作列表（1..1024 格），自动按 3D 球面可达性优化顺序'),
        hotbarSlot: z.number().int().min(0).max(8).optional().describe('整批默认使用的快捷栏槽位 0..8'),
        ignoreMeta: z.boolean().optional().describe('整批幂等跳过检查是否忽略 meta（默认 false，楼梯/铁砧/熔炉等朝向方块已自动忽略朝向位）'),
        autoMove: z.boolean().optional().describe('超出交互手长时是否自动寻路/飞行/垫脚手架接近（默认 true）'),
        autoHold: z.boolean().optional().describe('是否自动切手/补货/挖掘选最快工具（默认 true）'),
        autoCreative: z.boolean().optional().describe('创造模式缺料时是否自动补货（默认创造模式下 true）'),
        allowOverwriteNbt: z.boolean().optional().describe('创造补货满栏时是否允许覆盖带 NBT 的快捷栏槽（默认 false）'),
        collectDrops: z.boolean().optional().describe('生存模式挖完后是否自动走近拾取掉落物（默认 false）'),
        stopOnError: z.boolean().optional().describe('遇到单格失败时是否立即中止剩余批次（默认 false，跳过失败格继续）'),
        stepDelayMs: z.number().int().min(0).max(500).optional().describe('相邻两格之间的额外延时（毫秒，默认 0）'),
        optimizeOrder: z.boolean().optional().describe('是否按 3D 手长球面和支撑依赖重排执行顺序（默认 true；有严格前后顺序时传 false）'),
      }).strict(),
    },
    wrapTool(deps, 'batch_blocks', 'write', (args) => mcpBatchBlocks(deps, args)),
  );

  server.registerTool(
    'drop_items',
    {
      title: '精准丢弃/投掷物品',
      description: '面向植物魔法（魔力池/花药台/符文祭坛）或神秘坩埚等非 GUI 仪式：必须显式传 slot 或 itemReg（防误丢）；校验目标水平距离 >=1.6 格防自吸回、护甲与 NBT 防误丢护栏，自动做重力抛物线瞄准 aimAt 并返回命运回执。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        slot: z.number().int().min(0).max(45).optional().describe('窗口 0 玩家槽位号（9..35 主背包，36..44 快捷栏；禁止 5..8 盔甲槽）；与 itemReg 至少传其一'),
        itemReg: z.string().min(1).max(120).optional().describe('要丢弃的物品纯注册名（如 "minecraft:iron_ingot"）；与 slot 至少传其一'),
        count: z.enum(['one', 'all']).default('one').describe('丢弃数量：one=丢 1 个（默认）| all=丢整组'),
        aimAt: vec3Schema.optional().describe('投掷落点坐标（传整数方块坐标自动居中并做抛物线补偿；须与角色水平距离 >=1.6 格）'),
        confirmNbtHash: z.string().max(64).optional().describe('目标物品携带 NBT 时必须传入匹配的 nbtHash 确认防误丢神装'),
        watchCoords: z.array(vec3Schema).max(16).optional().describe('额外观察 TileEntity/方块变化的坐标（如魔力池/坩埚坐标）'),
      },
    },
    wrapTool(deps, 'drop_items', 'write', (args) => mcpDropItems(deps, args)),
  );

  server.registerTool(
    'operate_window',
    {
      title: '容器与背包窗口操作',
      description: '统一操作容器/工作台/背包：open(需 pos，直接返回 playerSlotRange/containerNonEmpty/playerNonEmpty)、close、close_backpack、click(需 slot)、transfer_items(需 direction+transfers)、preview_craft(需 pattern)、button(需 slot 为按钮 ID)、rename(需 name)、hold_hotbar(需 hotbarSlot)、creative_set(需 slot+itemReg，清空传 itemReg:null)。',
      inputSchema: z.object({
        instanceId: z.string().min(1).describe('目标实例 ID'),
        action: z.enum(['open', 'close', 'close_backpack', 'click', 'button', 'rename', 'hold_hotbar', 'creative_set', 'preview_craft', 'transfer_items'])
          .describe('窗口动作：open=开容器 | close=关容器 | close_backpack=关背包退回2x2合成格 | click=单次点槽 | transfer_items=批量存取 | preview_craft=工作台合成 | button=点附魔台/机器按钮 | rename=铁砧改名 | hold_hotbar=切手持快捷栏 | creative_set=创造改槽'),
        pos: vec3Schema.optional().describe('action="open" 必填：目标容器/机器坐标'),
        autoMove: z.boolean().optional().describe('action="open" 超出手长是否自动靠近（默认 false，建议传 true）'),
        windowId: z.number().int().min(0).max(255).optional().describe('可选显式指定窗口 ID（默认当前打开窗口，背包为 0）'),
        gen: z.number().int().min(0).optional().describe('可选窗口代次校验（防止窗口切换后误操作）'),
        slot: z.number().int().min(-999).max(250).optional().describe('目标槽位号：click/creative_set 必填（窗口 0 时 9..35=主背包 36..44=快捷栏 5..8=盔甲 45=副手；打开容器时按 open 返回的真实槽位号）；button 时为按钮编号'),
        button: z.union([z.literal(0), z.literal(1)]).optional().describe('click 鼠标按键：0=左键（默认，整堆拿放）1=右键（分半/单放）'),
        mode: z.union([z.literal(0), z.literal(1)]).optional().describe('click 点击模式：0=普通点击（默认）1=Shift 快速转移'),
        splitCount: z.number().int().min(1).max(64).optional().describe('click 精确拆出指定数量到光标（仅 mode=0 时可用）'),
        name: z.string().max(64).optional().describe('action="rename" 必填：铁砧改名文本'),
        hotbarSlot: z.number().int().min(0).max(8).optional().describe('action="hold_hotbar" 必填：快捷栏索引 0..8'),
        itemReg: z.string().min(1).max(128).nullable().optional().describe('action="creative_set" 必填：物品纯注册名（如 "minecraft:stone"），传 null 表示清空该槽'),
        meta: z.number().int().min(0).max(32767).optional().describe('creative_set 的 1.12.2/1.7.10 物品 meta/damage 值（默认 0）'),
        nbt: z.union([z.string().max(16384), z.record(z.unknown())]).optional().describe('creative_set 附带的 SNBT 字符串或对象'),
        count: z.number().int().min(1).max(64).optional().describe('creative_set 设置的物品数量（默认 64 或最大堆叠）'),
        times: z.number().int().min(1).max(64).optional().describe('action="preview_craft" 连续合成次数（默认 1）'),
        pattern: z.array(z.object({
          gridSlot: z.number().int().min(1).max(9).describe('合成格编号（2x2 为 1..4，3x3 工作台为 1..9，左上到右下）'),
          itemReg: z.string().min(1).max(128).describe('材料物品纯注册名'),
          meta: z.number().int().min(0).max(32767).optional().describe('可选材料 meta 值'),
        }).strict()).min(1).max(9).optional().describe('action="preview_craft" 必填：合成摆放配方数组'),
        take: z.boolean().optional().describe('action="preview_craft" 是否取出合成产物（默认 true；false 仅预览输出）'),
        direction: z.enum(['to_container', 'to_player']).optional().describe('action="transfer_items" 必填：to_container=背包存入容器 | to_player=容器取到背包'),
        useShiftClick: z.boolean().optional().describe('transfer_items 是否优先用 Shift 快速整堆转移（默认 false）'),
        transfers: z.array(z.object({
          itemReg: z.string().min(1).max(128).optional().describe('按纯注册名匹配要转移的物品（与 fromSlot 二选一）'),
          meta: z.number().int().min(0).max(32767).optional().describe('可选 meta 过滤'),
          fromSlot: z.number().int().min(0).max(250).optional().describe('显式指定源槽位号'),
          toSlot: z.number().int().min(0).max(250).optional().describe('显式指定目标槽位号（不传则自动挑空槽/可叠槽）'),
          role: z.string().min(1).max(32).optional().describe('按机器槽位角色筛选（如 "input" / "fuel" / "output"）'),
          useShiftClick: z.boolean().optional().describe('该项是否使用 Shift 快速转移'),
          count: z.number().int().min(1).max(2304).optional().describe('转移数量（不传则转移全部匹配物品）'),
        }).strict()).min(1).max(36).optional().describe('action="transfer_items" 必填：待转移条目列表'),
      }).strict(),
    },
    wrapTool(deps, 'operate_window', 'write', (args) => mcpOperateWindow(deps, args)),
  );

  server.registerTool(
    'send_chat',
    {
      title: '发送聊天或玩家指令',
      description: '复用反刷屏限流以角色身份发送聊天消息或指令（人类接管/急停锁定期间拒绝）。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        text: z.string().min(1).max(256).describe('聊天正文或以 "/" 开头的游戏指令（不含非法控制符 §）'),
      },
    },
    wrapTool(deps, 'send_chat', 'write', (args) => mcpSendChat(deps, args)),
  );

  server.registerTool(
    'send_plugin_message',
    {
      title: '发送通用插件频道请求（custom_payload）',
      description: '向服务端非系统 Minecraft 插件/Mod 频道发送真实 custom_payload 数据包并捕获回包回执。支持 dataHex、dataBase64 或大端 ByteBuf 结构化 fields；禁止系统保留频道。已适配 Mod 优先用 mod_control。',
      inputSchema: z.object({
        instanceId: z.string().min(1).describe('目标实例 ID'),
        channel: z.string().min(1).max(64).describe('目标非系统插件/Mod 频道名（禁止 MC|*、FML|*、REGISTER、minecraft:*）'),
        dataHex: z.string().max(65534).optional().describe('十六进制原始负载（与 dataBase64/fields 三选一）'),
        dataBase64: z.string().max(44000).optional().describe('Base64 原始负载（与 dataHex/fields 三选一）'),
        fields: z.array(z.object({
          type: z.enum(['u8', 'i8', 'u16', 'i16', 'i32', 'i64', 'f32', 'f64', 'bool', 'varint', 'utf8', 'mc_string', 'hex']).describe('大端字段编码类型'),
          value: z.union([z.number(), z.string(), z.boolean()]).describe('字段值'),
        }).strict()).min(1).max(256).optional().describe('结构化大端 ByteBuf 字段序列（与 dataHex/dataBase64 三选一）'),
        allowUnregistered: z.boolean().optional().describe('允许向服务端尚未 REGISTER 的频道发送（默认 false，已显式 UNREGISTER 仍拒绝）'),
        waitMs: z.number().int().min(0).max(3000).optional().describe('等待服务端频道回包毫秒数（默认 350）'),
        captureAllChannels: z.boolean().optional().describe('是否捕获等待窗内所有非系统频道回包（默认 false 仅捕获同频道）'),
        watchCoords: z.array(vec3Schema).max(16).optional().describe('额外观察状态变化的方块坐标'),
      }).strict(),
    },
    wrapTool(deps, 'send_plugin_message', 'write', (args) => mcpSendPluginMessage(deps, args)),
  );

  server.registerTool(
    'mod_control',
    {
      title: '声明式 Mod 机器查询与控制',
      description: '基于内置 Mod 适配框架（Mekanism/Thermal/IC2/AE2/Botania/Thaumcraft/StorageDrawers/Tinkers/通用 NBT 回退）操作模组机器。强烈建议先传 pos 调 action:"list"（只读）查询该方块支持的 adapterId、control 名称与 params 定义，再调 action:"exec" 执行。',
      inputSchema: z.object({
        instanceId: z.string().min(1).describe('目标实例 ID'),
        action: z.enum(['list', 'exec']).describe('list=只读查询可用适配器与该方块控制项（人类锁定期间可用）| exec=执行指定控制动作'),
        adapterId: z.string().min(1).max(40).optional().describe('可选适配器 ID（如 "mekanism"、"ae2"、"thermal"；不传自动匹配）'),
        pos: vec3Schema.optional().describe('目标 Mod 方块坐标（未传时默认当前已打开容器的方块坐标）'),
        control: z.string().min(1).max(64).optional().describe('action="exec" 必填：控制项 ID（先通过 action:"list" 获取，如 "me_click"）'),
        params: z.record(z.unknown()).optional().describe('控制项参数对象（结构以 action:"list" 返回的 params 描述为准）'),
        waitMs: z.number().int().min(0).max(3000).optional().describe('等待服务端确认/回包毫秒数（默认 350）'),
        watchCoords: z.array(vec3Schema).max(16).optional().describe('额外观察变化的坐标列表'),
        verbose: z.boolean().optional().describe('action="list" 时是否附带完整适配器元数据与已注册 Mod 频道列表（默认 false）'),
      }).strict(),
    },
    wrapTool(deps, 'mod_control', 'write', (args) => mcpModControl(deps, args)),
  );

  // ---------------- L3: Cerebellum TaskRunner Tools ----------------
  server.registerTool(
    'run_task_plan',
    {
      title: '提交并执行 TaskRunner 自动化计划',
      description: '核心大脑-小脑协同入口：运行已有 taskId 或临时/持久化结构化 Task 步骤树（挖矿/生产/搬运/循环/条件事件）。构造临时 task 时请先用 manage_target 创建所需 target，step 鉴别字段为 kind（不是 type）。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        taskId: z.string().min(1).max(64).optional().describe('运行已保存任务的 ID（来自 mc://instance/{id}/tasks；与 task 二选一）'),
        task: z.record(z.unknown()).optional().describe('临时/新建 Task JSON（id/instanceId/updatedAt/layout/events/auth 可省略，auth 省略时默认全拒绝只读安全授权）。最小合法模板：{ name:"示例", steps:[{ id:"s1", kind:"goto", target:"tg_xxx", range:2 }], auth:{ areas:[], allowMine:false, allowPlace:false, allowAttack:false, allowAttackPlayers:false } }；常用 kind: goto/open_container/withdraw/deposit/produce/mine/place/wait/loop/if/close_container'),
        save: z.boolean().optional().describe('传入 task 时是否持久化保存到任务列表（默认 false 仅临时执行）'),
        waitMs: z.number().int().min(0).max(30000).optional().describe('启动后同步等待任务结束的最大毫秒数（默认 0 立即返回运行态）'),
      },
    },
    wrapTool(deps, 'run_task_plan', 'task', (args) => mcpRunTaskPlan(deps, args)),
  );

  server.registerTool(
    'manage_task',
    {
      title: '管理任务运行（状态/暂停/继续/取消/队列）',
      description: '查询或控制指定实例的 TaskRunner 执行状态。即使在人类锁定期间仍允许只读 status 查询。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        action: z.enum(['status', 'pause', 'resume', 'step', 'cancel', 'set_queue', 'start_queue'])
          .describe('任务操作：status=只读查运行态 | pause=暂停 | resume=继续 | step=单步 | cancel=取消 | set_queue=设队列(需 taskIds) | start_queue=启动队列'),
        ack: z.enum(['normal', 'confirm_unknown']).optional().describe('action="resume" 确认类型：normal=普通恢复（默认）| confirm_unknown=确认已核对未知操作结果'),
        taskIds: z.array(z.string().min(1).max(64)).max(50).optional().describe('action="set_queue" 必填：按序执行的任务 ID 列表'),
      },
    },
    wrapTool(deps, 'manage_task', 'task', (args) => mcpManageTask(deps, args)),
  );

  server.registerTool(
    'manage_target',
    {
      title: '管理作业目标（容器/机器/坐标/区域/路线）',
      description: '读取(list)、创建/更新(upsert)或删除(delete)实例的作业目标 Target，使 run_task_plan 与 annotate_knowledge 能绑定新发现的容器或机器。人类锁定期间仍允许只读 list。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        action: z.enum(['list', 'upsert', 'delete']).describe('list=列出目标 | upsert=新增或更新目标(需 name+kind+对应坐标) | delete=删除目标(需 id)'),
        id: z.string().min(1).max(64).optional().describe('更新既有目标或 delete 时的目标 ID（如 "tg_xxx"）'),
        name: z.string().min(1).max(64).optional().describe('upsert 必填：目标名称（如 "原料箱"）'),
        group: z.string().min(1).max(64).optional().describe('可选分组标签（默认 "ai"）'),
        kind: z.enum(['container', 'machine', 'position', 'area', 'route']).optional().describe('upsert 必填：目标类型（container/machine/position 需 pos；area 需 min+max；route 需 points）'),
        pos: vec3Schema.optional().describe('container / machine / position 类型的方块坐标'),
        min: vec3Schema.optional().describe('area 类型的最小角坐标'),
        max: vec3Schema.optional().describe('area 类型的最大角坐标'),
        points: z.array(vec3Schema).max(64).optional().describe('route 类型的路径点坐标数组'),
        note: z.string().max(400).optional().describe('可选备注说明'),
        slotNotes: z.record(z.string()).optional().describe('可选容器槽位用途映射（如 {"0":"输入","2":"输出"}）'),
        protected: z.boolean().optional().describe('是否标记为受保护区域/设备（保护区挖掘/放置需人工确认）'),
      },
    },
    wrapTool(deps, 'manage_target', 'task', (args) => mcpManageTarget(deps, args)),
  );

  // ---------------- L4: Collaboration & Knowledge Tools ----------------
  server.registerTool(
    'annotate_knowledge',
    {
      title: '记录假设、目标注解或方块碰撞标记',
      description: '更新 Target 备注、槽位用途、保护标记、mod 方块碰撞或 AI 假设笔记。人工锁定期间仅允许写入普通备注；人类 user 与内核 verified 条目受保护。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        kind: z.enum(['target_note', 'collision', 'hypothesis']).describe('target_note=更新目标备注(需 targetId) | collision=设 Mod 方块碰撞(需 reg+collisionMode) | hypothesis=记录 Mod 方块/窗口 AI 假设(需 reg)'),
        targetId: z.string().min(1).max(64).optional().describe('kind="target_note" 必填：目标 ID'),
        note: z.string().max(400).optional().describe('备注或假设说明文本（不要写数字 ID）'),
        slotNotes: z.record(z.string()).optional().describe('槽位用途标注（如 {"0":"燃料","1":"矿石"}）'),
        protected: z.boolean().optional().describe('kind="target_note" 修改保护标志（人工锁定期间拒绝）'),
        reg: z.string().max(128).optional().describe('kind="collision"/"hypothesis" 必填：方块/物品纯注册名（如 "mekanism:transmitter"）'),
        collisionMode: z.enum(['full', 'none', 'auto']).optional().describe('kind="collision" 必填：full=实心整块 | none=可穿过 | auto=恢复默认'),
        meta: z.number().int().min(0).max(15).nullable().optional().describe('kind="hypothesis" 可选方块 meta (0..15)'),
        teId: z.string().max(128).nullable().optional().describe('kind="hypothesis" 可选 TileEntity ID'),
        windowType: z.string().max(128).nullable().optional().describe('kind="hypothesis" 可选窗口类型'),
        containerSlots: z.number().int().min(0).max(256).nullable().optional().describe('kind="hypothesis" 可选容器槽位总数'),
        noDig: z.boolean().optional().describe('kind="hypothesis" 标记禁止 AI 自动挖掘（人工锁定期间拒绝）'),
        wrenchOnly: z.boolean().optional().describe('kind="hypothesis" 标记仅允许用扳手拆卸'),
      },
    },
    wrapTool(deps, 'annotate_knowledge', 'collab', (args) => mcpAnnotateKnowledge(deps, args)),
  );

  server.registerTool(
    'request_human_help',
    {
      title: '在 Web 控制台发起人类协助请求',
      description: '遇到私有 Mod GUI（如神秘时代研究台/AE2终端）、权限确认或意外卡点时，在控制台弹窗求助，支持同步等待人类回应。',
      inputSchema: {
        instanceId: z.string().min(1).describe('目标实例 ID'),
        kind: z.enum(['private_gui', 'confirm_action', 'blocked', 'question']).describe('求助类别：private_gui=需人工操作私有界面 | confirm_action=危险动作确认 | blocked=遇阻求助 | question=向用户提问'),
        title: z.string().min(1).max(120).describe('弹窗卡片简短标题'),
        detail: z.string().min(1).max(600).describe('详细现场说明与期望用户执行的操作'),
        waitMs: z.number().int().min(0).max(120000).optional().describe('同步等待人类点击回应的最大毫秒数（0=立即返回不阻塞）'),
      },
    },
    wrapTool(deps, 'request_human_help', 'collab', (args) => deps.mcp.createHelp(args.instanceId, args)),
  );

  return server;
}

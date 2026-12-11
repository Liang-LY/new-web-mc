# 架构

> 2026-12-06 补充：同进程 MCP 服务（`src/server/mcp/`，4 类只读 Resources + 17 个 L1–L4 工具 + 三态仲裁 + 知识库）、声明式 Mod 适配层（`src/server/mods/`，9 个已注册适配器：8 个常用 Mod 专用适配 + 通用 NBT 回退）、国际化译名同步（`src/server/resources/i18nSync.ts`）及前端多主题皮肤（`src/web/skins/`，含第 4 套「白丝瓷梦」浅色主题 `white-lace.ts`）均已纳入本架构。

> 2026-11-24 更新（1.20.1 架构接入）：**Minecraft Java 1.20.1（协议 763）** 沿用同一 `VersionSpec` 能力位与协议边界设计接入，统一在 `src/shared/versions.ts`（`VERSION_SPECS['1.20.1']`）声明 `isFlattened`、`defaultMinY`（`-64`）、`defaultWorldHeight`（`384`）、`hasClickStateId`、`slotWireFormat: 'flattened'`、`hasBlockActionSequence`、`hasMergedSpawnEntity`、`usesNativeGuiPackets`、`supportsTeleportConfirm`、`forgeHandshake: 'fml3'`、`resourceFormat: 'flattened_json'`、`brandChannel: 'minecraft:brand'` 等能力位，业务层（`src/server/mcp/**`、`src/server/tasks/runner.ts`）零版本分支硬编码。1.20.1 线格式转换隔离于 `src/server/instance/proto1201.ts`（`dimensionCodec` 动态维度高度、`modernOutbound`/`modernInbound`、`MENU_TYPES_1201`、`BLOCK_ENTITY_TYPES_1201`、`decodeMultiBlockChange1201`、`sequence` 确认、`chat_message`/`chat_command`/`system_chat`/`player_chat`、合并版 `spawn_entity`）；Forge 1.20.1 FML3 握手隔离于 `src/server/forge/fml3.ts`（`\0FML3\0` 标记、`fml:loginwrapper`、`S2CModList`→`C2SModListReply`、`S2CRegistry`、`S2CConfigData`/`S2CModData`→`C2SAcknowledge`），`client-mods.ts` 同步支持读取 `META-INF/mods.toml`。`World` 与前端 `WorldMirror`/`mesher.worker.ts` 均支持按维度动态 `minY` 与 `worldHeight`（含负 Y 区块与射线/3D 渲染）；`BlockRegistry`/`ItemRegistry` 在 `isFlattened=true` 时按 `blocksByStateId` 与独立物品 ID 解析（不拆高低 4 位），`Inventory` 支持 `stateId` + `changedSlots` 点击及 `MACHINE_LAYOUTS_1201`（木桶/高炉/烟熏炉等，铁砧 50 字），资源导入支持 `.json` 语言包与 `data/<ns>/recipes/*.json`。

> 2026-10-31 代码核对补充：当前入口为 [CURRENT_STATUS.md](CURRENT_STATUS.md)。实现已加入背包增量基线回退：出生超过 6 秒、周围 9 区块已加载且收到槽位更新后，可将未同步背包标为已同步，未收到的槽位保留初始空值。这是兼容性假设，不能理解为每个槽位都已获服务器明确确认。连接请求的 ack 表示受理，最终结果由状态推送。

> 本文主体描述 1.12.2 的整体架构。Forge 1.7.10（协议 5）已在第廿～廿一轮作为**同一架构内的版本边界翻译**接入，并在项目内隔离真服做了部分专项验收（远未全功能对齐，范围见 `docs/HANDOFF.md` 最新章节与 `docs/COMPATIBILITY.md`）：每个实例配置 `mcVersion`（默认 1.12.2），方块／物品注册表按版本创建；登录前 ping 核对协议号（340／5），不匹配时直接报不兼容、不发登录包；1.7.10 时 `instance.ts` 在发送／接收边界经 `src/server/instance/proto1710.ts` 翻译（`legacyOutbound`／`legacyInbound`，以及 `legacyCustomPackets` 覆盖的两个 1.7 包：Forge 服务端→客户端 `custom_payload` 的 varshort 长度；`multi_block_change` 每条记录按原始 i32 读取再拆分，因为 minecraft-data 1.7 的字段顺序有误），区块由 `src/server/world/legacy-chunk.ts` 解码（方块 ID、meta、光照、高 ID 半字节、生物群系，独立于 1.12 的调色板解码），Forge 握手用 `src/server/forge/fml1710.ts` 的 `Fml1710Handshake`（单个 ModIdData）。背包事务、任务执行器、网关和网页沿用同一套（背包按版本处理 1.7 无副手等差异；原版机器布局另有 1.7 表 `MACHINE_LAYOUTS_1710`：槽位相同的机器共用 1.12 布局，酿造台/附魔台用 1.7 布局，熔炉按 1.7 属性含义）；1.12.2 路径保持不变。旧版文档中“1.7 暂停／没有适配层”的说法已过时。

单一 npm 包，三部分：`src/server`（Node 后端，所有游戏状态的唯一权威）、`src/web`（React + Three.js 前端，只负责显示和把用户意图发给后端）、`src/shared`（前后端共用的 zod schema、版本能力表 `versions.ts` 与任务模型）。`src/sim` 是**测试用**的协议模拟器（`server.ts` 为 1.12.2，`server1201.ts` 为 1.20.1），与产品代码分开，不会被后端引用。

```
浏览器 (React/zustand/Three.js, Worker 网格化)
   │  相对路径 /ws (JSON, zod 校验, 带版本号 + rid/ack)      /api (健康检查/登录/上传)
   ▼
gateway.ts ── 访问控制 (Host/Origin/令牌/会话Cookie), 按订阅推送, 节流, 内置 /api/mcp
   │
instance/manager.ts ── 最多 3 个实例; 每个实例一个 Instance + Runner (互相隔离)
   │
   ├── instance/instance.ts   连接生命周期, 物理 tick, 手动控制权, 基本动作(挖/放/攻击/使用)
   │     ├── protocol: minecraft-protocol 1.68.0 (createClient, 1.20.1 / 1.12.2 / 1.7.10, 离线 / 账号认证; proto1201.ts / proto1710.ts)
   │     ├── auth/: 账号（微软 prismarine-auth 设备码、authlib-injector 皮肤站）、令牌只在后端、皮肤下载缓存
   │     ├── forge/            fml3.ts (1.20.1 FML3) / fml.ts (1.12.2 FML|HS + OpenGui) / fml1710.ts (1.7.10) / client-mods.ts (mods.toml) / runtime-modlist.ts
   │     ├── world/world.ts    区块状态机 (未收到/完整/部分更新/卸载), 方块碰撞查询
   │     ├── world/blocks.ts   方块形状表; 有名字的 mod 方块默认实心整块 (用户可按种类标记可穿过), 无名方块 = "碰撞未知"
   │     ├── physics/physics.ts 原版风格 AABB 物理 (重力/跳跃/潜行/疾跑/台阶/授权 3D 飞行)
   │     ├── physics/pathfind.ts 有界 A* (节点上限), bodyDist 到达判定, flyGoto 授权飞行寻路
   │     └── inventory/*       窗口/槽位模型 + 点击事务 (预测→服务器确认/拒绝/超时=未知)
   ├── mcp/*                  同进程 MCP Server (4 Resources + 17 Tools + Human>TaskRunner>MCP 三态仲裁 + 知识库)
   ├── mods/*                 声明式 Mod 适配层 (mods/index.ts 注册 9 个适配器：8 大常用 Mod + generic 通用 NBT 回退)
   ├── tasks/runner.ts        任务执行器 (在后端运行, 不依赖浏览器), 进度持久化
   └── tasks/scheduler.ts     定时 (显式 IANA 时区), 错过不补跑, 忙时跳过并记录
store/persist.ts + store/atomic-json.ts  JsonStore 与 mod-version-overrides 共用原子写入 (data/)，损坏文件读取策略仍各自保留
resources/importer.ts  只读解析 jar/zip/lang 中的材质、`.lang`/`.json` 语言文件、1.12/1.13+ 配方 JSON 与 `META-INF/mods.toml` (不执行代码; 防穿越/zip 炸弹/超大文件)
resources/i18nSync.ts  国际化译名同步与按需缓存
resources/appearance.ts  blockstate → 模型 → 逐面贴图（叠加层合成、旋转）→ 16×16 图集 PNG（GET /api/resources/atlas.png?p=<列表>&v=N）
resources/library.ts  材质库（唯一权威）：data/resources/ 下保存每个包的资源子集（packs/<sha256>.json.gz）与列表（library.json：共享列表 + 各实例模式/独立列表）；按列表合并解析结果并缓存
resources/…＋shared/looks.ts  mod 方块手动材质（第廿五轮）：按贴图文件名分组、按注册名/显示名排序建议；用户确认的指定存 library.json 的 manualLooks，appearance.ts 构建图集时应用；网关 resources.looks/.set/.delete
inventory/trades.ts  村民交易列表解析（1.12.2/1.7.10 MC|TrList，1.20.1 原生 trade_list 包）；铁砧/村民/信标发送按 VersionSpec.usesNativeGuiPackets 分发（1.20.1 原生 name_item/select_trade/set_beacon_effect，旧版 MC|ItemName/MC|TrSel/MC|Beacon）
resources/itemIcons.ts  物品栏图标（第廿六轮）：原版箱子/元数据表/物品模型/方块外观/items 贴图，按需渲染 32×32 PNG（GET /api/resources/icon.png?p=&v=&k=），ItemStack.icon 为图标键
resources/modMatch.ts  mod 名字/材质自动匹配（第廿七轮）：按名字把注册名、语言键、贴图文件名对起来（exact/pattern/guess），名字（names.ts）、方块外观（appearance.ts lookFor + 图集）、物品图标（itemIcons.ts）共用；开关与关闭列表存 library.json（autoMatch/autoOff），网关 resources.looks（带 blocks）/resources.auto.enabled/resources.auto.off
world/creative.ts  原版创造物品栏数据（第廿八轮）：1.7.10/1.12.2 各分类的物品与子类（原版数据表），按服务器注册表取 ID，名字/图标来自实例的资源；网关 items.creative
world/mobMeta.ts  生物外观元数据（幼年、羊毛颜色、村民职业、史莱姆大小）按协议版本解析，EntityView.mob
web/skins/*  前端皮肤主题（含第 4 套内置皮肤 `white-lace.ts`「白丝瓷梦」浅色主题，于 `web/main.tsx` 注册）
web/three/mobModels.ts  原版生物盒子模型（ModelBox 顶点/UV 与原版一致）＋贴图（resources.gui 的 minecraft:entity/...），World3D 用它画生物，掉落物画成物品图标精灵
builtin/vanilla/  内置原版资源（1.7.10＋1.12.2，scripts/build-vanilla-builtin.ts 生成，资源子集格式同 packs/），资源库每个列表的最底层；MC_BUILTIN_VANILLA=0 关闭
resources/stateMappings.ts  仅原版方块的已核对 meta → 方块状态解码表（每条写明依据；不对单个 mod 写专门映射）
diag/log.ts  分级日志 (不记录凭据), 文件 logs/backend-YYYY-MM-DD.log
```

## 单一权威

| 状态 | 权威 | 前端怎么拿 |
|---|---|---|
| 玩家位置/速度/着地 | 后端物理 + 服务器校正 (`position` 包) | `player` 消息 (节流) |
| 世界方块/区块状态 | 后端 `World` (只来自服务器包) | 按视距增量推送区块, Worker 网格化 |
| 背包/容器/光标 | 后端 `Inventory` (服务器 `window_items`/`set_slot`/`transaction`) | `inventory` 消息；未同步时显示「未同步」，**绝不显示为空** |
| 任务运行状态/进度 | 后端 `Runner` (持久化到 `data/runs/<实例>.json`) | `task.runtime` 消息 |
| 手动控制权 | 后端 `Instance.controlOwner` (每实例唯一) | 实例摘要（接管/释放时立即推送，先于 ack） |

前端从不模拟游戏状态，显示后端维护的状态；物品事务可能包含待确认预测，背包有文首说明的增量基线回退，不能将这些状态视为每个槽位都已完整确认。操作状态分为：已请求 / 等待确认 / 已完成 / 被拒绝 / 结果未知，**发包不等于成功**。

## 连接生命周期

`disconnected → connecting → handshaking(登录 + FML) → loading(等待出生点周围区块 + 首次位置) → ready`；异常进入 `lost`/`error`。
- 自动重连：可关闭；次数上限；指数退避 `min(600, base·2^n)` 秒；成功进入世界后计数清零；**用户手动断开永远不会被自动重连撤销**。
- 断线时正在进行的物品操作 → 标记「结果未知」，任务暂停，需用户核对后确认。
- 维度切换 / 换服：清空世界与实体，重新等待地形。

## 世界与物理（不掉穿、不假地面）

- 区块状态：`未收到` / `完整(可能全空)` / `部分更新(未完整加载时忽略并保持未知)` / `已卸载`。
- 玩家所在或前方区块未加载：**停止移动与物理模拟**（`moveBlocked = chunk_not_loaded`），不发送移动包，不假装着地，也不模拟下落。
- 碰撞：有注册名的 mod 方块默认按实心整块（第十二轮用户选择），`InstanceConfig.collisionOverrides` 按种类改为可穿过；连注册名都没有的方块是「碰撞未知」：只有真正与玩家包围盒相交时才阻止移动，并暂停受影响的任务步骤。
- 服务器 `position`：支持相对标志位（x/y/z/yaw/pitch），绝对轴清零速度；支持 `teleport_confirm` 的版本（1.12.2 / 1.20.1）额外回复 `teleport_confirm`，1.7.10 仅回复 `position_look`。物理/寻路与 3D 区块渲染统一以当前维度 `world.minY` / `world.maxY` 为边界（例如 1.20.1 主世界 `-64..319`）。
- 仅在服务器授权飞行（`allowFlying` / 创造模式）时启用 3D 飞行；常规行走无 Y 锁定、不伪造 `onGround`，走下悬崖正常下落。

## 物品事务（不丢、不复制）

- **1.12.2 / 1.7.10** `window_click` 发送点击前槽位 `item` 与递增 `action`，预测结果先挂起，等服务器 `transaction` 确认或拒绝回滚并完整同步；
- **1.20.1（`hasClickStateId=true`）** `window_click` 携带当前窗口 `stateId`、`changedSlots` 差异列表与 `cursorItem`，`mode=0` 短窗内未被服务端覆盖即确认预测；服务器如因状态不一致下发 `window_items`/`set_slot` 则更新窗口快照与 `stateId`；
- 超时（默认 5s）→ **结果未知**，窗口标记需重新同步，任务暂停等用户确认。
- 网页点击采用 `mode=0` 精确拿放；后端与 MCP `operate_window` 另有受控 `mode=1`（Shift 快速转移，依赖同步校验或重开降级），仍不使用数字键交换或拖拽分配。
- 解析失败的窗口数据 → 窗口标为未同步，而不是当成空。
- 窗口 ID 复用：旧窗口的迟到包按窗口 ID + 打开序号丢弃。
- 任务里「移动了多少」一律按**玩家侧**数量变化计算（机器可能同时在消耗/产出，按机器槽计数会算错——测试中实际发现并修复过）。

## 任务模型

`src/shared/task.ts`：任务 = 步骤树（顺序、条件、循环）+ 事件处理器（受限步骤）+ 授权范围 + 图布局。列表视图和节点图视图编辑**同一个模型**。

- 数量语义：记录「本次运行新完成的数量」和已确认进度；暂停/重启后只补完剩余部分；归属不明确（例如机器里本来就有别人的产物）→ 暂停并说明。
- 接管：暂停任务、停止自动输入、把未确认操作标为待核对；继续只能由用户点击，且会重新校验目标、背包和窗口，而不是盲目重放。
- 事件：暂停主流程 → 执行处理器 → 检查 → 恢复；有优先级、冷却、每次运行最多触发次数、禁止递归；失败则暂停。
- 授权：允许的区域/方块/动作/攻击目标，开始前确认；攻击玩家在 schema 层就禁止（`allowAttackPlayers` 只能为 false）。
- 固定次数和条件循环有上限。持续循环使用 `mode: 'forever'`，每轮可被暂停或取消，并丢弃已完成的旧轮次检查点。单个步骤的确认、超时和重试仍按各自规则约束。后端重启后保守暂停，恢复时沿已保存的轮次与步骤继续。
- `item_space` 在主背包及快捷栏统计空格和匹配堆叠的剩余容量。`deposit` 的 `count: 'all'` 在步骤开始时记录匹配数量，仍通过服务器确认的点击更新已搬运数。放不完时保留进度并提示。

## 多实例

最多 3 个实例，互相隔离（独立连接、世界、背包、任务）。网页默认只订阅当前实例的聊天、玩家和背包等状态，不下载世界画面。WebSocket `settings.set` 的可选 `worldView` 标志只控制该浏览器连接的区块、方块和实体推送；开启时重发当前世界快照。未发送该字段的旧客户端保留原有行为。后端仍接收游戏服的区块，用于碰撞、寻路和自动任务。切换实例时后端释放该浏览器会话在旧实例上的手动控制权与按键。

## 前后端消息

`src/shared/messages.ts`：客户端消息 `{v, rid?, msg}` 用 zod 校验，带协议版本；请求有 ack（成功/失败原因）；WebSocket 限制单包 256KB。服务端推送按类型节流（位置 ≤20Hz，背包只在变化时，区块增量；实例摘要每 200ms 合并推送，但接管/释放控制权时立即推送且先于 ack，因为网页按 `controlOwner` 放行槽位点击等手动操作）。位置更新不会导致背包界面重新渲染（zustand 分片订阅）。

## 渲染

Three.js；区块网格在 Worker 中生成（同时最多 3 个请求）；卸载时释放几何体/材质；视距可调；默认「流畅优先」（像素比 1），可切换「锁定画质」。未知碰撞方块用洋红格纹显示。导入资源后，有真实外观的方块（blockinfo 里每个状态带 6 面图集编号）画进单独的贴图网格：图集最近邻采样、无 mipmap、sRGB，顶点色 = 方向明暗 × 环境光遮蔽；图集加载完成前先用平均色，避免新旧编号错位。诊断面板区分网络、服务器确认延迟、主线程和 GPU（估计值，基于渲染调用耗时）。

## 模拟器（仅测试）

- `src/sim/server.ts`：基于 `minecraft-protocol.createServer` 的 1.12.2 离线服务端，含 FML 握手、箱子/熔炉/一个「模组机器」(FML OpenGui)、挖掘/放置/僵尸/掉落物、故障注入（拒绝、丢确认、延迟确认、坏槽位）和一个仅限本机的 HTTP 控制接口。
- `src/sim/server1201.ts`：基于 `minecraft-protocol.createServer` 的 1.20.1（协议 763）离线服务端，含动态 `-64..319` 区块与负 Y 深板岩矿/箱子/熔炉/工作台、可选 Forge FML3 登录插件握手、`stateId` 校验与重同步、`sequence` 确认及物品实体元数据键 `8`。两者均只用于产生**可重复的测试证据**，不代表真实服务器行为，也不会被产品后端引用。

## 材质库（持久化、按实例）

- 磁盘上保存的是**原始资源子集**（贴图 PNG、方块状态、方块与物品模型、语言和识别/配方线索所需的清单与提取结果，base64 + gzip）。加载时按当前导入规则解析。PNG 只解码到有效 IEND，图像尺寸与 CRC 检查仍然生效。资源库不存 class 文件。
- 内存里只有可重建的缓存：每个包的解析结果、每个列表（`shared` / `inst:<id>`）的合并结果（颜色、语言、外观、图集）。列表变化时失效，下次用到时重建，版本号全局递增，图集地址带版本。
- 列表按优先级从低到高保存，后面的覆盖前面的；页面显示时反过来（靠上优先）。
- 一致性：`library.json` 原子写；导入串行；包文件先写临时文件再改名；没有被任何列表引用的包连文件一起删除；损坏的包在页面上报告，其余包照常使用。


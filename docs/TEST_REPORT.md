# 测试报告

初始基线运行环境：**云端沙箱**（Linux，2 核 CPU，约 2GB 内存，Node v22.23.3，Chromium 1187 + SwiftShader 软件渲染）。**不是**用户的 Windows 电脑，也不是目标硬件；早期沙箱基线完整运行在 2026-09-25。下面分轮列出的第十三轮以后的测试在**用户 Windows 电脑**上经 MCP 执行，不能与沙箱或真实 Minecraft 服务器测试混为一谈。

原始报告：`test-results/vitest-report.json`（`npm run test:unit` 与 `npm run test:integration` 共用同一输出文件，先后运行后者会覆盖前者；全量合跑 `npx vitest run` 可生成完整 JSON）、`test-results/e2e-report.json`（或指定 `PW_CHANNEL=msedge` 时为 `test-results/e2e-report-msedge.json`，未传 `--reporter` 覆盖时重新生成）。

## 2026-12-10：外部模型首次上手 MCP 体验两轮黑盒实测与迭代优化

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **两轮黑盒对抗实测（隔离 1.12.2 / 1.20.1 模拟器 + Streamable HTTP + `mcp-stdio.mjs`）** | 模拟零上下文外部模型从 `initialize`/`tools/list` 到首轮发现、常见误用、完整游玩、会话过期与延迟启动的全链路实测与两轮修复 | **第 1 轮落地**：`observe_snapshot({})` 零参数自动发现实例（0/唯一/多实例三态）、未知 `instanceId` 报错列出全部可用实例、17 工具 157/157 参数补全中文 `.describe()`（0% → 100%）、`drop_items` 强制显式传 `slot`/`itemReg` 防误丢、`run_task_plan` 缺 `auth` 默认安全只读授权并补 `kind` 示例报错、`mod_control(exec)` 错名引导、`scripts/mcp-stdio.mjs` 按仓库相对 `../logs/backend.pid` 查找及 404 过期会话自动重连、紧凑 JSON 序列化使 `surface` 载荷降幅 62%（16.3 KB → 6.2 KB），并同步修正 `docs/MCP_GUIDE.md` 解锁说明。<br>**第 2 轮发现并闭环**：原版容器（`minecraft:chest`/`furnace`/`shulker_box` 等）无 TE 数据包时仍拦截 `dig_block` 并提示 `allowTileEntity: true`、`observe_snapshot` 兼容 `instanceId: ""/null` 触发自动发现、修正 `interact_world`/`operate_window` `autoMove` 默认值描述为 `false` 并在超距/脚下重叠报错补充 `autoMove: true` 引导、`mc://instances` 紧凑序列化，以及 `mcp-stdio.mjs` 支持“先开 AI 客户端、后开后端”延迟启动自动补握手自愈。 |
| **类型检查 + 构建** | `npm run build` | TypeScript 0 错误、Vite 构建通过（`3.13s`）。 |
| **离线全量单元测试** | `npm run test:unit` | **81 文件 656 项全通过**（新增 `tests/unit/mcp-first-timer-ux.test.ts` 6 项，覆盖 100% 参数描述覆盖门禁、自动发现三态、`drop_items` 防误丢、无 TE 原版箱子防误挖、`run_task_plan` 安全默认与 `mcp-stdio.mjs` 双重自愈）。 |
| **MCP 全套集成测试（1.12.2 + 1.20.1 模拟器）** | `npx vitest run tests/integration/mcp-e2e.test.ts tests/integration/mcp-1201.test.ts tests/integration/mcp-adversarial.test.ts` | **3 文件 15 项全通过**（`95.94s`，0 失败、0 跳过）。 |
| **系统 Edge 定向 E2E（模拟器）** | `$env:PW_CHANNEL='msedge'; npx playwright test tests/e2e/mcp-collab.spec.ts` | **1/1 通过**（`18.5s`）。 |
| **未本机实测项** | 真实外部 AI 客户端宿主（Claude Desktop / Cursor / Cherry Studio）实连、本地隔离真服复测与 `package:public` ZIP 打包 | 本轮以隔离协议模拟器、真实 `mcp-stdio.mjs` 子进程及系统 Edge 定向 E2E 验证为主。 |

## 2026-12-09：跨模型交叉审查（`gpt-6.2-astra` × 主代理复核）、43 项安全/正确性/性能修复与全量回归

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **跨模型交叉审查与修复闭环** | 两路只读 `codex::gpt-6.2-astra` 深度审查 + 主代理源码复核 + 两路无冲突 `workspace-exec` 修复 + 主代理二审与补修 | 修复全部 **43 项去重问题（9 项 P0 + 21 项 P1 + 13 项 P2）**，涵盖：异步/同步原子落盘防乱序覆盖（`persist.ts`/`atomic-json.ts`）、WS 服务端 `connId` 权限隔离与防未握手断连释放他人控制权（`gateway.ts`/`instance.ts`）、三态控制权仲裁与跨 `await` 发包前二次校验（`runner.ts`/`manager.ts`/`mcp/control.ts`）、资源批次先落盘后删旧包与 `PackMeta` 快照冻结（`library.ts`）、PNG Adam7 IDAT 解压硬上限与低透明度玻璃贴图保留（`importer.ts`）、目录导入逐项 `realpath` 防越界（`gateway.ts`）、地表扫描整数偏移防死循环（`mcp/views.ts`）、脚手架保护/实时替换监测/垫高后复选原物品（`mcp/actions.ts`）、WS `hello.caps.binaryChunks` 能力协商、1.20.1 扁平物品反查与 Shift 差量核对、背包单消费者队列、对角潜行防坠、Forge 多版本清单筛选与缓存有效期、3D 区块局部坐标防大坐标 `Float32` 压扁、八邻 AO 标脏、ME 虚拟格守卫、「白丝瓷梦」低 GPU 对比度及多项性能与测试加固。主代理全量验证期间另拦截并补修 2 处缺陷：`SocketRequestBudget.takeToken()` IEEE 754 浮点精度舍入误拒与倒扣保护（`gateway/security.ts`）、`Inventory.tsx` 普通槽位误用 `slotsReady` 静默吞连续点击回归（同时更新 `inventory-extras.spec.ts` 堆叠物品 `title` 选择器）。 |
| **类型检查 + 构建** | `npm run build`（`tsc -p tsconfig.json --noEmit && vite build`） | TypeScript 0 错误、Vite 构建通过（`1.49s`）。 |
| **离线单元测试（纯代码/模拟对象）** | `npm run test:unit` | **80 文件 650 项全通过**（含新增 6 个专项回归测试：`review-fixes-backend.test.ts`、`review-gateway-store.test.ts`、`review-task-inventory.test.ts`、`review-fixes-frontend-resources.test.ts`、`review-resource-pipeline.test.ts`、`review-forge-scan.test.ts`）。*(注：修复 `Inventory.tsx` 1 行后已复跑 `npm run build` + `review-fixes-frontend-resources.test.ts` 11/11 与全量 30/30 Edge E2E，其余后端单测与全量集成测试代码未再改动。)* |
| **本地协议模拟器全量集成测试** | `npm run test:integration` | **15 文件 86 项全通过**（`331.79s`，0 失败、0 跳过）。 |
| **Playwright 系统 Edge 全量 E2E（本地协议模拟器）** | `$env:PW_CHANNEL='msedge'; npx playwright test` | **30/30 全通过**（`4.1m`，0 失败、0 跳过；报告写入 `test-results/e2e-report-msedge.json`；覆盖强化后的二进制区块帧解码、1.20.1 负 Y 3D 几何顶点/索引与增量更新、文本+二进制 WS 帧凭证扫描、控制权接管/切实例释放、MCP 协同、背包 2×2 合成与多语言资源导入）。 |
| **未本机实测项** | 隔离真服（Forge 1.12.2 / Vanilla 1.20.1 / Forge 1.7.10）本轮后实机复测、`npm run package:public` 新版 Windows ZIP 打包验收 | 本轮以离线单元测试、本地协议模拟器集成测试与系统 Edge 全量 E2E 验证为主，尚未在本轮改动后重连真服或重建公开 ZIP。 |

## 2026-12-06：声明式 Mod 适配层、性能优化与 MCP 工程建造体验升级

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **构建 + 单元测试** | `npm run build` + `npm run test:unit` + `npx vitest run tests/unit/mcp-ux-polish.test.ts` | TypeScript 0 错误、Vite 构建通过；原有 **73 文件 535 项**（含 3 个未提交性能回归文件 `perf-core-binary.test.ts`、`perf-resources-forge.test.ts`、`perf-web-mesher.test.ts`）全部通过（零回归），新增 `tests/unit/mcp-ux-polish.test.ts` **6 组专项测试**（总计 **74 文件 541 项**），覆盖：`abortReasonError` 原因透传、流体桶 `use_block` 射线倒液/空桶舀水/炼药锅防误泼与 `lookAt`、铁砧/楼梯等朝向方块幂等跳过与非完整方块叠放、快捷栏工具/扳手/食物保护与生存自动切最快挖掘工具（含模组木质块选斧头排除镐子）、边缘悬空 A* 脱困与 `move_to(land)`、`operate_window(open)` 内联槽位快照、`inspect_window`/`inspect_world` 精简输出以及植物魔法普通/浮空花译名解析。 |
| **独立代码交叉审查** | 针对 8 个改动文件执行 1.12.2 / 1.20.1 协议与边界审查 | 定位并修复 5 处边界缺陷（铁砧物品 meta `1/2`  tier 判定、流体桶对炼药锅/创造储罐及含水方块的发包时序、`move_to(land)` 半砖上方 `py+1` 检测、`autoPillarScaffoldToReach` 中止时跳跃输入清理、木质模组块工具正则排除 `pickaxe`），并全部补入单测闭环通过。 |
| **本地 Forge 1.12.2 真服综合工程实战（127.0.0.1:25565）** | 纯 MCP 零作弊指令建造与多 Mod 联动验证（含 `Mekanism` / `AE2` / `Forestry` / `Botania`） | 1) 完成 Mekanism 聚变反应堆重新点火（`burning: true`, `>300 MK`）与 AE2 量子无线网络接入；2) 通过升级后的 `batch_blocks`（1024 上限 + 3D 手长球面协调 + 创造 3D 飞行 `flyGoto`）逐格实造 1,965 格「灰太狼的狼堡」；3) 在纯生存模式（`gameMode: 0`、`allowFlying: false`、零 `/` 指令）实建 Forestry 3×4×3 多方块树场 + Botania 永续魔力池与 4 朵浮空田园康乃馨 + 无限水电动泵 + 高级太阳能 + AE2 ME 接口全自动入库产线（实测橡木原木稳定入库 `0 → 210+`）；4) 热重载新版后端后经 `/api/mcp` 实服抽检 `inspect_world(scan, radius:24)` 正确返回 4 朵「浮空田园康乃馨」。 |

## 2026-11-24（四续）：MCP v5（第二批 4 大 Forge 1.12.2 热门 Mod 实机专项测试与通用化升级）

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **构建 + 全量单元测试（最终提交 `ce22b68`）** | `npm run build` + `npm run test:unit` | 构建 0 错误（Vite `1.40s`）；**62 文件 425 项通过**（`24.96s`；新增 `drop-ballistics.test.ts` 原版 `EntityItem` 移动前重力 + 盆口/屋顶净空求解、`inventory.test.ts` 乱序玩家区防污染与 `unknown` 窗口 Mod 频道告警、`names.test.ts` `forestry:leaves`/`ic2:leaves` 防原版树叶错译）。 |
| **MCP 核心定向集成回归（最终提交 `ce22b68`）** | `npx vitest run tests/integration/mcp-e2e.test.ts tests/integration/mcp-1201.test.ts tests/integration/mcp-adversarial.test.ts` | **3 文件 15 项通过**（`88.30s`；覆盖玩家前置容器线序 `containerNonEmpty`、`transfer_items` 拆分容器试探与整堆 `useShiftClick`、16 格扩展工作台 `preview_craft`、未开窗 Mod TE `knownTeBlockRegs` 保护、`receipt.teUpdates` 3 层列表与实体升级及架构红线零命中）。 |
| **全量集成 + Playwright Edge 定向 E2E（上一提交 `92e68de`）** | `npm run test:integration` + `$env:PW_CHANNEL='msedge'; npx playwright test tests/e2e/mcp-collab.spec.ts tests/e2e/mc1201.spec.ts` | 全量集成 **15 文件 86 项通过**（`342.79s`）；系统 Edge 定向 E2E **2/2 通过**（`22.02s`）。*(注：最终提交 `ce22b68` 仅修正了 `drop_items` / `SimServer` 抛投时序及 `drop-ballistics.test.ts`，在 `ce22b68` 上已重跑全量构建、全量单测与 3 个 MCP 集成文件，其余 12 个非 MCP 集成测试与 Edge E2E 最后一次全通过于 `92e68de`。)* |
| **本地 Forge 1.12.2 真服第二批 4 大 Mod 实机验证（23 FML Mod 条目）** | `Thermal Expansion 5`（+ `CoFHCore`/`CoFHWorld`/`RedstoneFlux`/`CodeChickenLib`/`ThermalFoundation`）、`Thaumcraft 6`、`Forestry`、`IndustrialCraft 2` 生存态实机测试及真服二次复测 | 验证热力粉碎/红石炉/储备箱（`playerSlotRange:[4,39]`、`transfer_items` 自动绕过升级槽落入 `slot 40`）、神秘坩埚转变/整数坐标抛投溶质（`Aspects:[{key,amount}]` 内联回显）、16 格奥术工作台批量合成、研究台 0 背包乱序、林业蜂箱/木匠机/工作台前置背包线序（`[0,35]` + `slot 36+`）、IC2 `unknown` 窗口频道告警与未开窗 `ic2:te` 防误挖拦截，并回归验证植物魔法魔力池整数抛投转化正常。 |

## 2026-11-24（三续）：MCP v4（7 大 Forge 1.12.2 热门 Mod 实机专项测试与通用化升级）

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **构建 + 离线单元测试** | `npm run build` + `npm run test:unit` | 构建 0 错误（1.83s）；**61 文件 421 项通过**（新增 `inventory.test.ts` AE2 类非末尾玩家槽位动态定位、`names.test.ts` 模组名防原版短键误译、`fml-entities.test.ts` FML 自定义物品实体元数据识别）。 |
| **本地隔离全量集成测试** | `npm run test:integration` | **15 文件 85 项通过**（含 `tests/integration/mcp-e2e.test.ts` 新增 15 工具数、 `manage_target` CRUD、`tap_block`、TE 挖掘先检后寻路、`transfer_items` 服务端真实核对 + `useShiftClick`、通用 10 格工作台 `preview_craft` 与满热键栏 `autoCreative` 复用，以及零硬编码红线扫描）。 |
| **Playwright 系统 Edge 定向 E2E** | `$env:PW_CHANNEL='msedge'; npx playwright test tests/e2e/mcp-collab.spec.ts tests/e2e/mc1201.spec.ts` | **2/2 通过**（22.9s，覆盖 MCP 网页协同与 1.20.1 负 Y / FML3 界面）。 |
| **本地 Forge 1.12.2 真服 7 大 Mod 实机验证（`mod_tester` 子代理）** | 14 Mod 条目真服（`Botania` + `Baubles`、`Mekanism`、`BetterFurnacesReforged`、`Iron Chests`、`Storage Drawers` + `Chameleon`、`AE2-UEL`、`Tinkers' Construct` + `Mantle`）生存态全覆盖测试 | 验证魔力池/花药台仪式合成、`Mekanism` 富集/粉碎/电炉/冶金灌注、`diamond_furnace`、108 格钻石箱、储物抽屉无 GUI 存入、`AE2` 压印/接口/充能与匠魂工匠站/工具；据此定位并通用化修复 AE2 非末尾槽撕裂背包、`transfer_items` 假成功、10 格工匠站合成拒批、`drop_items` 整数方块偏差、补齐 `tap_block` / `manage_target` 与自定义物品实体归类。 |

## 2026-11-24（再续）：MCP v3（生存/建房实机试用驱动的协议修复与高阶原语）

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **构建 + 离线单元测试** | `npm run build` + `npm run test:unit` | 构建 0 错误（1.94s）；**61 文件 419 项通过**（新增 `mode1-click.test.ts` 服务端 rejected+`window_items` 重同步确认与关窗防幽灵游标、`physics.test.ts` 1.12.2/1.20.1 开门几何穿行与阻塞诊断、`phase0-safety.test.ts` 原版放置方块占位 TE）。 |
| **本地隔离全量集成测试** | `npm run test:integration` | **15 文件 84 项通过**（含 `tests/integration/mcp-e2e.test.ts` 新增 `open(autoMove)`、`preview_craft(times, take)` 批量合成、`transfer_items` 批量存取、`inspect_world(surface/positions)` 与生存模式 `collectDrops` 自动拾取验证，以及零硬编码红线扫描）。 |
| **Playwright 系统 Edge 定向 E2E** | `$env:PW_CHANNEL='msedge'; npx playwright test tests/e2e/mcp-collab.spec.ts tests/e2e/mc1201.spec.ts` | **2/2 通过**（22.7s，覆盖 MCP 网页协同与 1.20.1 负 Y / FML3 界面）。 |
| **本地 Forge 1.12.2 真服纯生存建房实测（`survival_player` 子代理）** | 地面 `(239.5, 72, 258.5)` 清包切 `gamemode 0` 零作弊完整生存：砍树、木/石工具升级、挖矿挖沙、熔炉烧玻璃、建 5×5×5 小屋（含木门/玻璃/火把/工作台/熔炉/箱子与 9 组物资入箱） | 小屋落成于 `x=236..240, y=71..75, z=254..258`（HP 20 / Food 20）；据此反馈定位并修复 `mode=1` 假拒绝、关窗幽灵游标与开门寻路等 3 个 P0 缺陷，并补齐批量合成/批量存取/`collectDrops`/`surface` 地表扫描等能力。 |

## 2026-11-24（续）：MCP v2（`batch_blocks` / `creative_set` / AI 实机试用迭代）与回归

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **构建 + 离线单元测试** | `npm run build` + `npm run test:unit` | 构建 0 错误；**61 文件 416 项通过**（新增 `ItemRegistry.all()` 变体去重与 `receipt` 回执去重/前缀规范化单测）。 |
| **本地隔离全量集成测试** | `npm run test:integration` | **15 文件 83 项通过**（含 `tests/integration/mcp-e2e.test.ts` 5 项、`mcp-1201.test.ts` 2 项、`mcp-adversarial.test.ts` 5 项，覆盖 `batch_blocks`、`creative_set`、`:meta` 拆分提示、meta 敏感幂等跳过、`center` 别名、HTTP 会话 16 上限 LRU 回收与架构红线零命中扫描）。 |
| **Playwright 系统 Edge 定向 E2E** | `$env:PW_CHANNEL='msedge'; npx playwright test tests/e2e/mcp-collab.spec.ts tests/e2e/mc1201.spec.ts` | **2/2 通过**（21.4s，覆盖 MCP 网页协同锁存与 1.20.1 负 Y / FML3 界面）。 |
| **本地 Forge 1.12.2 真服实机试用（MCP v2 第一轮）** | `mcp_dogfooder` 子代理通过 Streamable HTTP `/api/mcp` 连接实例 `inst_b4fad8791b`（`127.0.0.1:25565`，创造模式，`OP`）执行实机建造与清理，并用 `inspect_world` 核对复原 | `batch_blocks` 16 格混合建筑 **1811ms** 完成（15 成功 / 1 跳过 / 0 失败，回执 190 B；含 `autoMove`、`stepAsideIfOverlapping` 防卡脚下、`autoHold` 与跨热键栏 `autoCreative` 补货），随后 16 格 `dig` **2481ms** 清空并核验既有木屋与箱子零受损；依据实机发现完成第二轮 6 项修复并再次通过上述全部测试。 |

## 2026-11-24：Minecraft 1.20.1（协议 763）支持与全量回归

| 证据层级 | 覆盖内容与命令 | 实测结果 |
|---|---|---|
| **离线单元测试（纯代码/协议模拟）** | `npm run build`（`tsc --noEmit && vite build`）+ `npm run test:unit` | 构建 0 错误；**61 文件 413 项通过**（含 1.20.1 专项 5 文件 21 项：`tests/unit/world-1201.test.ts` 7 项、`proto1201.test.ts` 4 项、`fml3.test.ts` 3 项、`inventory-1201.test.ts` 5 项、`resources-1201.test.ts` 2 项；既有 1.12.2/1.7.10 测试零回归）。 |
| **本地隔离集成测试（含 763 协议模拟器）** | `npm run test:integration` | **15 文件 82 项通过**（含 `tests/integration/compat-1201.test.ts` 3 项覆盖原版 `-59` 负 Y 寻路/挖掘/放置/箱子/聊天 + Forge FML3 握手 + 763/340 错版本拦截，以及 `tests/integration/mcp-1201.test.ts` 2 项覆盖 1.20.1 负 Y MCP 全工作流与架构红线检查）。 |
| **Playwright 系统 Edge E2E（本地协议模拟器）** | `$env:PW_CHANNEL='msedge'; npx playwright test` | **30/30 通过**（3.9 分钟，`0` 失败、`0` 跳过；含 `tests/e2e/mc1201.spec.ts`：原版 1.20.1 负 Y `-59.00` HUD、斜杠命令 `/ping`、快捷栏同步、WebGL 3D 区块网格，以及 Forge 1.20.1 FML3 登录显示 `3 mods`）。 |
| **隔离 JDK 17 官方 Vanilla 1.20.1 真服冒烟** | 独立 `os.tmpdir()` 目录运行 Mojang 官方 `1.20.1` `server.jar`（SHA-1 `84194a2f286ef7c14ed7ce0090dba59902951553`，本地 JDK 17 `java`，`online-mode=false`，临时测试脚本运行完即 `stop` 并清理世界目录） | 登录就绪（109 区块、`minY=-64 / worldHeight=384`）、`y=-64` 基岩校验、传送到 `y=-60` 挖掘 `deepslate_iron_ore` 与放置 `cobblestone`（`sequence` 确认）、`y=-60` 打开真实箱子并以 `stateId` + `changedSlots` 执行 `mode=1` Shift-Click 取回 4 个铁锭（`waitInvReady` 核对一致）、`/list`（`system_chat`）与普通聊天往返通过、无掉线/无踢出。 |
| **未本机实测项** | Forge 1.20.1 / Paper / Spigot / Purpur / Fabric 真实服务端 JAR、1.20.1 正版微软登录与签名聊天、新版 Windows 发布 ZIP | 上述社区/Forge 1.20.1 加载器端当前以标准 763 协议与 `src/sim/server1201.ts`（FML3 握手模拟器）自动化验证为主，尚未在本机启动对应真实 Java 服务端；新版 `package:public` ZIP 待后续发版流程统一验证。 |

## 2026-11-22 文档复核

对照当前源码、脚本、运行产物和原始验收数据，复核版本范围、按需 3D、背包与资源、任务语义、默认端口和独立验收入口。修订了过时的在线状态、循环上限说明和外部 Forge 覆盖范围，修复了归档时断开的相对链接。

复查 32 份 Markdown 和 89 个相对链接，修复 8 个失效链接后全部通过。独立验收环境的两个 PowerShell 启动示例通过语法解析，依赖的本机文件均在预期目录。

Windows 上再次执行 `npm run typecheck` 和 5 个相关 Vitest 单元文件，53 项通过。此次检查服务监听状态与磁盘内容，未启动服务或重新连接游戏服务器。

## 2026-11-19 至 2026-11-20 验收

| 环境 | 实际覆盖 | 证据 |
|---|---|---|
| 1.12.2 协议模拟器与 Edge | 默认控制台无世界数据流，进入 3D 才加载。切换视图不打断聊天、任务或背包，3D 加载失败可回到控制台。耐久版本有 432 项 Vitest 和 8 项 Edge 专项通过，后续布局修复单独通过 390px 窄屏用例。 | 耐久浏览器报告（本地归档 `durability-check/test-results/e2e-report-msedge.json`）、布局报告（本地归档 `task-list-wrap/test-results/e2e-report-msedge.json`） |
| 隔离 Forge 1.7.10 | GT New Horizons 2.8.1 和 FTB Infinity Evolved 3.1.0 均验证连接、聊天、开关 3D、背包取放及重连。GTNH 还验证了高位方块的增量和快照一致。 | GTNH（本地归档 `mod-server-qa-20261119/evidence/local-gtnh-retest.json`）、FTB（本地归档 `mod-server-qa-20261119/evidence/local-ftb-retest.json`） |
| 隔离 Forge 1.12.2 整合包 | RLCraft 2.9.3 和 The 1.12.2 Pack 1.6.6 均验证连接、聊天、3D、背包取放、存入任务和重连。存入任务核对角色留 1 颗钻石、箱内 2 颗。 | RLCraft（本地归档 `mod-server-qa-20261119/evidence/local-rlcraft-retest.json`）、The 1.12.2 Pack（本地归档 `mod-server-qa-20261119/evidence/local-pack1122-retest.json`）、服务端存量核对（本地归档 `mod-server-qa-20261119/evidence/deposit-server-stock-retest.txt`） |
| 用户指定外部 Forge 1.12.2 | JEID/REID 协议按握手启用。更新 PNG 导入后，实测 20 个非空背包格均能取得 PNG 图标，其中三条图标使用本机手工映射。耐久版本重连后读到了四件金甲的耐久。 | 当时的只读背包检查与 `logs/durability-ui-20261119.stdout.log`，日志留在本机 |
| 隔离 Forge 1.12.2 任务服 | Better Furnaces Reforged、Iron Chests。19 种步骤、当时的 13 种条件、断点、单步、任务复制、队列、单次和每日定时。Edge 实测关闭页面后任务继续。防护演示的失败状态符合预期。 | 任务记录（本地归档 `task-acceptance-20261119/run-results.json`）、Edge 记录（本地归档 `task-acceptance-20261119/browser-results.json`）、防护与定时（本地归档 `task-acceptance-20261119/guards-results.json`） |
| 同一任务服的刷石 | 任务 15 两轮各采集 6 个，箱内共 12 个。任务 16 验证新增容量条件、持续循环和全部入库：预填 63 个，堆到 64 个才入箱，随后又收取 1 个。 | 有限刷石（本地归档 `task-acceptance-20261119/cobblestone-results.json`）、持续刷石（本地归档 `task-acceptance-20261119/cobblestone-continuous-results.json`） |
| 独立 1.20.1 服务端 | Prominence II（Fabric）和 Soulrend（Forge）启动并回应状态查询，记录到协议 763。网页配置仍拒绝选用 1.20.1。 | Prominence II（本地归档 `mod-server-qa-20261119/evidence/prominence-server.json`）、Soulrend（本地归档 `mod-server-qa-20261119/evidence/soulrend-server.json`）、版本校验（本地归档 `mod-server-qa-20261119/evidence/web-supported-versions.json`） |

完整基线、专项回归、独立服务端启动和真实游戏连接分别记录，统计不相加。当前完整 E2E 和新版公开 ZIP 尚待重新验收。

## 历史：第三十轮续，1.7.10 高 ID 方块与多 Mod（2026-09-30）

详细报告：`docs/mcp-round29-30-verification.md` 第 10 节。

| 项目 | 结果 | 证据 |
|---|---|---|
| TypeScript | 0 错误 | `logs/r30-tsc-3.log` |
| Vitest 全量 | **45 文件 343/343**（新增 `tests/unit/vanilla1710-aliases.test.ts` 3 例） | `logs/r30-vitest-full-4.log` |
| E2E | 未跑（会重建 `dist/`） | — |
| 真服 1.7.10 高 ID 方块（165–537，含 17 个 id:meta） | **17/17**：实时 block_change 和重连区块都正确 | `logs/r30-real-1710-highid.log`、`logs/r30-real-1710-highid-after-import.log` |
| 真实页面导入 mod jar | Chisel 贴图 2200／语言 1487；StorageDrawers 贴图 120／语言 181 | `logs/r30-real-1710-mod-import.log` |
| 导入后名字／自动材质 | 中文名 14/17（缺 jackolantern14/15、controller）；自动材质 3/17（已知限制，手动面板可指定） | 同上；截图 `test-results/r30-ui-highid1710.jpg` |
| 真服＋真实页面：mod 窗口（成型台） | 通过：`fml:StorageDrawers:1`，通用 5 格＋背包 36 格，关容器后背包仍在，页面错误 0 | `logs/r30-real-1710-framing-web.log`、`test-results/r30-ui-framing-web.jpg` |
| 真服创造物品栏（1.7.10＋3 mod） | 827 种；无图标 231 → **229**（修熟鱼后：chisel 177、StorageDrawers 47、头颅 5） | `logs/r30-real-1710-creative-mods.log`、`logs/r30-real-1710-creative-mods-2.log` |
| 真服熟鱼名字／图标 | 1.7.10 与 1.12.2：350:0 熟鱼、350:1 熟鲑鱼，有图标 | `logs/r30-real-1710-creative-mods-2.log`、`logs/r30-real-1122-creative-fish.log` |
| Vitest 全量（修 use_item／挖掘后） | **46 文件 347/347**（新增 `tests/unit/proto1710-outbound.test.ts` 4 例） | `logs/r30-vitest-full-5.log` |
| 真服 1.7.10 手持物品右键空气 | 修复前**被服务器踢出**（发了 1.7 没有的 use_item）；修复后凿子开窗口、雪球 16→15 不掉线；1.12.2 雪球不变 | `logs/r30-real-1710-modplay.log`、`logs/r30-real-1710-modplay-2.log`、`logs/r30-real-1710-useitem.log`、`logs/r30-real-1122-useitem.log` |
| 真服 1.7.10 挖 mod 方块 | 创造 5201→127 毫秒；生存空手 chisel 金属块修复前失败→20.9 秒成功；抽屉 5.2 秒 | `logs/r30-real-1710-modplay-2.log` |
| 真服 1.7.10 mod 物品操作 | 12/12：高 ID 创造给予/放置、抽屉右键放入、凿子窗口（61 通用格，16 种变体） | 同上 |
| 网页截图两实例 | 页面错误 0、控制台错误 0 | `test-results/r30-ui-modcheck1710.jpg`、`r30-ui-modcheck1122.jpg` |
| `npm run build`（用户 2026-10-01 同意） | 成功：tsc 通过，vite 1.18 秒；新包含下界/末地天空色；构建后网页页面错误 0 | `logs/r30-build-sky.log`、`test-results/r30-ui-afterbuild1710.jpg` |
| 前端界面检查（2026-10-01，只读巡检，Edge 无头，4 种窗口） | dist 页面/控制台错误 0；修 6 处界面问题（源码）；tsc 0；`web-state.test.ts`＋`ui.test.ts` 16/16；全量 Vitest 与构建待用户同意 | `test-results/r31-ui/`、`test-results/r31-ui-src/`、`logs/r31-tsc-ui.log`、`logs/r31-vitest-ui.log` |
| 全量 Vitest＋构建（2026-10-02，主题上线） | tsc 0；**48 文件 354/354**；`npm run build` 成功；8788 构建页 Edge 无头 now/ide 两主题页面错误 0、主题切换→刷新保持 | `logs/r31-vitest-full.log`、`logs/r31-build-themes.log`、`test-results/r31-themes-dist/report.json` |
| 第 5 项单元/集成（2026-10-02，离线＋模拟器） | 新 `tests/unit/armor-equip.test.ts` 12 例（装备槽规则、盔甲贴图、点击预测、创造放盔甲、协议、F5/第三人称距离、头颅/旗帜/盾牌/潜影盒图标、手动物品图标、贴图建议）；`tests/integration/crafting.test.ts` 装备槽用例改为新规则（模拟器 5–8 号槽按原版只收对应盔甲） 4/4 | `logs/r31-vitest-ux5.log`、`logs/r31-vitest-crafting.log` |
| 第 5 项全量（2026-10-02） | tsc 0；**49 文件 366/366**；`npm run build` 成功（`index-*.js` 已更新） | `logs/r31-vitest-full-ux5.log`、`logs/r31-build-ux5.log` |
| 第 5 项真服（2026-10-02，8788 构建页＋真 Forge） | 1.12.2 创造列表：头颅 0–4、旗帜 16 色、盾牌、潜影盒都有图标，龙头无；1.7.10 头颅 0–4 有图标。1.7.10 真服：创造放铁头盔到胸甲槽→本地拒绝；放到头槽→**服务器已确认**，3D 模型显示头盔（正面/背后截图），选快捷栏第 4 格后模型有手持物品；清空头槽→服务器已确认，模型回到 0 件；页面错误 0；测试后状态复原（无控制者、装备槽空、快捷栏回第 9 格） | `test-results/r31-ux5/report.json`、`2-third.jpg`、`4-front-helmet.jpg`、`6-third-held-helmet.jpg`、`5-item-panel.jpg` |
| 界面风格 7 套（2026-10-01，源码，5199 预览＋Edge 无头） | tsc 0；`theme.test.ts` 4＋`ui`＋`web-state` 20/20；7 个主题截图页面错误 0，默认主题布局尺寸不变，切换/保存/刷新/切回正常；未构建 | `test-results/r31-themes/`（`report.json`） |

## 第廿九／三十轮，浅水上岸/末地/1.12.2 第二层机器真服验收（2026-09-30，用户 Windows 电脑）

详细报告：`docs/mcp-round29-30-verification.md`。

| 项目 | 结果 | 证据 |
|---|---|---|
| TypeScript | 0 错误 | `logs/r30-tsc-2.log` |
| Vitest 全量 | **44 文件 340/340** | `logs/r30-vitest-full-3.log` |
| E2E | 未跑（会重建 `dist/`） | — |
| 真服 1.12.2 铁砧/村民/信标 | 通过（连续 3 次） | `scripts/probe-forge1122-gui.mjs`、`logs/r30-real-1122-gui.log` |
| 真服 1.12.2 创造物品栏 | 716 种；无图标 133（mod 包未导入＋已知实体渲染物品） | `test-results/r30-creative.mjs` |
| 真服 1.12.2 红砂岩台阶 meta | 182:0 下半 / 182:8 上半，已加映射 | `logs/r30-real-1122-meta-stone_slab2.log` |
| 截图 1.12.2 生物模型 | 牛/猪/羊/狼正确；羊驼占位（已知） | `test-results/r30-ui-mobs1122.jpg` |
| 真服 1.7.10 浅水上岸（#9b） | 3/3 到达 | `logs/r30-real-1710-water-end.log` |
| 真服 1.7.10 末地进入、末地死亡重生 | 通过 | 同上；截图 `test-results/r30-ui-end1710.jpg` |

## 第廿八轮，创造模式物品栏／生物模型／准星方块名（2026-09-29 晚上，用户 Windows 电脑）

| 项目 | 结果 | 证据 |
|---|---|---|
| TypeScript | 0 错误 | `logs/r28-tsc-3.log` |
| Vitest 全量 | **42 文件 331/331** | `logs/r28-vitest-full.log`、`test-results/vitest-report-r28.json` |
| 新增单元测试 | `tests/unit/creative-mobs.test.ts` 8 例（原版分类/子类/版本差异/Forge 注册表、原版方块中文名、生物类型与元数据、生物贴图导入、原版盒子模型 UV）。本轮测试与实现同步写，不是先红后绿 | 同上 |
| E2E（系统 Edge，新 dist，1.12.2 模拟器，内置资源关闭） | **17/17**（创造模式用例按新界面改写） | `logs/r28-e2e.log`、`test-results/e2e-report-msedge-r28.json` |
| 实机：准星方块名 | 原版方块显示中文（石头、草方块、箱子、铁砧……） | `logs/r28-live-check.log`、`logs/r28-ui-smoke.log` |
| 实机：生物 | 类型正确（村民、羊、猪、鸡；不再有 Fishing Float），外观字段到达网页；自由相机截图里村民为原版模型 | `logs/r28-live-check.log`、`test-results/r28-ui-mobs.jpg` |
| 实机：创造物品栏 | 12 个标签页，建筑页 141/141 图标加载，搜索含 8 种铁箱子，Forge 下不再混入 1.8 条目 | `logs/r28-ui-smoke.log`、`test-results/r28-ui-creative.png`、`test-results/r28-ui-search.png` |
| 实机：重连后的物品图标 | 修复后重连，掉落鸡蛋和背包物品立即有图标 | `logs/r28-live-check.log` |
| 离线模型陈列（内置 1.12.2 贴图） | 24 个生物模型渲染正常，无页面错误 | `test-results/r28-gallery/gallery.png` |

- **不代表**：生物动画只有走路摆腿和头部转向（没有攻击/坐下/飞行等动作），马、兔子等仍是方块；1.12.2 生物只在离线陈列图里看过，没有 1.12.2 真服；E2E 之后的两处后端修改没有再跑 E2E（单元测试和实机核对覆盖）。

## 第廿七轮，mod 名字/材质自动匹配（2026-09-29 晚上，用户 Windows 电脑）

| 项目 | 结果 | 证据 |
|---|---|---|
| TypeScript | 0 错误 | `logs/r27-tsc.log` |
| Vitest 全量 | **41 文件 323/323** | `logs/r27-vitest-full.log`、`test-results/vitest-report-r27.json` |
| 新增单元测试 | `tests/unit/auto-match.test.ts` 13 例：先红（模块不存在）后绿 | 同上 |
| E2E（系统 Edge，新 dist，1.12.2 模拟器，内置资源关闭） | **17/17** | `logs/r27-e2e.log`、`test-results/e2e-report-msedge-r27.json` |
| 真实 jar＋世界注册表，离线 | 改前：11 个注册名都没有中文名，方块只有 meta 0 有材质；改后：名字 25/27（meta 8 本来就没有这个变体），方块 meta 0–7 有材质，方块物品 0–7 有图标，升级物品 9/9 有名字和图标 | `logs/r27-offline-real.log` |
| 真服 `/give` 回显 | 服务器给出的 meta 0–7 名字与按顺序推测的结果 8/8 一致 | `logs/r27-live-give.log` |
| 实机后端 | 重导入后为格式 5；背包 17/17 有图标和中文名，其中 7 个标推测；图标 17/17 返回 PNG；临时放的金箱子 3D 为自动材质（推测） | `logs/r27-live-prepare.log`、`logs/r27-live-check.log`、`logs/r27-live-check2.log` |
| looks 探针（真服） | PASS：自动→手动（名字随手动贴图变成铁箱子）→删除后回到自动→关闭后无材质→恢复；材质库不变 | `logs/r27-real-looks.log` |
| 网页只读冒烟（无头 Edge） | 27/27 图标加载；金箱子悬停提示含“推测”；面板列出自动匹配（推测徽标、修改/关闭）；无页面错误 | `logs/r27-ui-smoke.log`、`test-results/r27-ui-inventory.png`、`test-results/r27-ui-looks.png` |

- **不代表**：自动匹配没有浏览器 E2E（E2E 用 1.12.2 模拟器，不带 mod 资源）；铁箱子以外的 mod 只做了源码级离线分析，没有真服；1.12.2 mod 只有单元测试；“推测”在 Mekanism 这类 mod 上会错位（已知，已标推测）。

## 第廿六轮，物品栏真实图标＋原版资源内置（2026-09-29 凌晨，用户 Windows 电脑）

| 项目 | 结果 | 证据 |
|---|---|---|
| TypeScript | 0 错误 | `logs/r26-tsc-4.log` |
| Vitest 全量 | **40 文件 310/310** | `logs/r26-vitest-full.log`、`test-results/vitest-report-r26.json` |
| E2E（系统 Edge，新 dist，1.12.2 模拟器，内置资源关闭） | **17/17** | `logs/r26-e2e.log`、`test-results/e2e-report-msedge-r26.json` |
| 内置资源构建（Mojang 官方，SHA-1 校验） | 1.7.10：603 条目 753 KB；1.12.2：2886 条目 1.6 MB；导入错误 0 | `logs/r26-build-vanilla.log`、`builtin/vanilla/manifest.json` |
| 图标覆盖（离线，全部原版物品） | 1.12.2 674/770，1.7.10 369/391（缺的是技术方块与实体渲染物品） | `test-results/r26-icons-report.json`、`r26-icons-*.png` |
| 实机后端（8788＋1.7.10 真服） | 内置两包加载、中文生效；Iron Chests 重导入后物品贴图 352→361；背包 8/8 有图标；图标请求 6/6 返回 PNG | `logs/r26-live-check.log` |
| 网页只读冒烟（无头 Edge） | 背包 8/8 图标加载；设置页显示内置资源与物品贴图数；无页面错误 | `logs/r26-ui-smoke.log`、`test-results/r26-ui-inventory.png` |

- 先红后绿：`logs/r26-vitest-icons-{red,green}.log`、`r26-vitest-metas-*`、`r26-vitest-chest-*`。
- **不代表**：发布包本轮没有实际打包验证；物品图标没有浏览器 E2E（E2E 在关闭内置资源的条件下运行）；1.12.2 物品图标只有离线统计与单元测试（没有 1.12.2 真服）。

## 第廿五轮，区域采集修复＋第二层原版机器真服验收＋mod 方块手动材质（2026-09-29 凌晨，用户 Windows 电脑）

| 项目 | 结果 | 证据 |
|---|---|---|
| TypeScript | 0 错误 | `logs/r25-tsc-6.log` |
| Vitest 全量（离线/模拟器） | **39 文件 304/304** | `logs/r25-vitest-full.log`、`test-results/vitest-report-r25.json` |
| E2E（系统 Edge，重建 dist 后，1.12.2 模拟器） | **17/17**（第一次 16/17：右键实体被重叠机器人挡住，已修复后全过） | `logs/r25-e2e.log`、`test-results/e2e-report-msedge-r25.json` |
| 真服 1.7.10：铁砧/村民/信标 | **PASS**（第 7 次运行；前 6 次暴露 2 个后端缺陷＋2 个探针问题，均已修复） | `scripts/probe-forge1710-gui.mjs`、`logs/r25-real-gui.log` |
| 真后端：mod 方块手动材质 | **PASS**（Iron Chests 8 组、24 预览；保存后方块信息立即有外观，删除后恢复，材质库不变） | `scripts/probe-forge1710-looks.mjs`、`logs/r25-real-looks.log` |
| 网页只读冒烟（无头 Edge → 8788） | 通过：面板列出 `IronChest:BlockIronChest`、8 条建议、27 张预览、取消不保存、无页面错误 | `test-results/r25-ui-smoke.mjs`、`logs/r25-ui-smoke.log`、`test-results/r25-ui-looks.png` |
| 区域采集任务（用户真实任务） | 用户 00:14 重跑，80 秒后完成（修复前 40–70 ms 假完成） | 后端日志 `web-logs/backend-2026-09-28.log` |

- 先红后绿记录：`logs/r25-vitest-mine-{red,green}.log`、`r25-vitest-tier2-{red,green}.log`、`r25-vitest-anvilnote-*`、`r25-vitest-early-*`、`r25-vitest-judge-*`、`r25-vitest-looks-*`。
- 真服铁砧：属性 0（花费）始终为 0（服务器只在打开时发）；改名实际扣 7 级（可损坏物品首次改名）。村民：`ProbeTrader` 固定两笔交易；只放 1 个泥土时，选中交易 2 后结果格为空，证明服务器收到 `MC|TrSel`。信标：1 层、确认后付款被扣、重开后主效果 3（急迫）。
- **不代表**：1.12.2 的铁砧/村民/信标只有单元测试；新界面没有浏览器 E2E（模拟器没有村民/信标/无模型 mod 方块）。

## 第廿四轮，1.7 原版机器真服验收＋多方块更新解析修复（2026-09-28 深夜，用户 Windows 电脑）

- **范围**：用户要求先做原版机器。按用户同意开启仅本机 RCON（`127.0.0.1:25575`），用 ProbeCraft17 在本项目隔离 Forge 1.7.10 真服上测试；详见 `HANDOFF.md` 第廿四轮。
- **单元测试（先红后绿）**：`tests/unit/machines-1710.test.ts` 4 项（1.7 酿造台/附魔台布局、熔炉 1.7 属性含义、只在槽位相同时共用 1.12 布局）；`tests/unit/proto1710-multiblock.test.ts` 1 项（从 1.7.10 线路字节解析 `multi_block_change`）。两者在改代码前都失败，改后通过。
- **真服（1.7.10）**：`node scripts/probe-forge1710-machines.mjs` → `REAL_FORGE_1710_MACHINES_PASS`（`logs/r24-real-machines.log`）。
  - 酿造台：1.7 布局，20 秒后产出 3 瓶粗制药水。
  - 附魔台：1.7 布局，等级 120→118，正好扣除所示的 2 级。
  - 熔炉：属性 0/1/2 = 烧炼进度/剩余燃烧/燃料总时长（54/1547/1600 → 180/1421/1600），产出铁锭。
  - 工作台：合成 4 根木棍。
  - 漏斗、发射器、投掷器、箱子：格子放入和取回都正确。
- **真服中发现的缺陷**：minecraft-data 1.7 的 `multi_block_change` 字段顺序有误，批量方块更新被解析成错误位置和 ID（`logs/r24-mbc-check.log` 实证）。已修复，修复后探针通过。
- **回归**：`tsc` 0（`logs/r24-tsc-2.log`）；完整 Vitest **35 文件 274/274、`VITEST_EXIT=0`**（`logs/r24-vitest-full.log`，JSON `test-results/vitest-report-r24.json`）；前端未改，复用现有 `dist/` 用 `npx playwright test` 跑系统 Edge **17/17、`E2E_EXIT=0`**（`logs/r24-e2e-full.log`，JSON `test-results/e2e-report-msedge-r24.json`）。
- **证据类别**：机器探针是真服加后端网关证据（WebSocket，未用浏览器截图）；Vitest/Playwright 是离线和 1.12.2 模拟器证据。铁砧、村民、信标只有通用格子，本轮未验收。

## 第廿三轮，全套回归通过＋接管/释放即时推送（2026-09-28 晚，用户 Windows 电脑）

- **范围**：用户说“d继续 E你来决定就好 继续”。本轮用用户当前 MCP 端点新建会话，在 PC 项目内完成：全套回归、实施“接管/释放后立即推送实例摘要”、清理过期 pid、恢复意外终止的验收服务。
- **前提**：21:53 核查时 8788/25566 验收服务都已被直接结束（后端日志 21:38:14 `ECONNRESET`，无正常停服记录；不是本助手的操作，详见 `HANDOFF.md` 第廿三轮），`dist/` 无人使用，因此可以运行会重建 `dist/` 的项目标准命令。
- **基线（测试修复后、产品改动前）**：`PW_CHANNEL=msedge PLAYWRIGHT_JSON_OUTPUT_NAME=test-results/e2e-report-msedge-r23-base.json npm run test:e2e -- --output test-results/playwright-artifacts-msedge-r23-base --reporter=list,json`：`vite build` 成功，系统 Edge **17/17、`E2E_EXIT=0`**（2.8 分钟，`logs/r23-e2e-full-base.log`）。`npx vitest run --outputFile.json=test-results/vitest-report-r23-base.json`：**33 文件、268/268、`VITEST_EXIT=0`**（224.6 秒，`logs/r23-vitest-full-base.log`；JSON 报告 failed 0、skipped 0）。
- **产品改动与新测试**：`src/server/gateway.ts` 在 `control.claim`／`control.release` 成功后立即广播该实例摘要（先于 ack）。新增 `tests/integration/security-gateway.test.ts` 用例 “manual control over the real WebSocket”：两个真实 WebSocket 页面，断言新控制者摘要先于 ack 到达、另一页面接管被拒且已得知控制者、释放摘要在两次 ack 之间到达。只加测试时该用例**失败**（`expected -1 to be greater than or equal to 0`，`logs/r23-vitest-control-red.log`）；加网关改动后**通过**（1 passed、7 skipped，`logs/r23-vitest-control-green.log`）。
- **改动后回归**：两个改动文件诊断 0；`npx tsc -p tsconfig.json --noEmit` 0（`logs/r23-tsc.log`）；完整 Vitest **33 文件、269/269、`VITEST_EXIT=0`**（220.5 秒，`logs/r23-vitest-full-after.log`，JSON `test-results/vitest-report-r23-after.json`）；`npm run test:e2e` 系统 Edge **17/17、`E2E_EXIT=0`**（2.7 分钟，`logs/r23-e2e-full-after.log`，JSON `test-results/e2e-report-msedge-r23-after.json`）。
- **证据类别**：以上全部是离线单元/集成测试和 1.12.2 模拟器＋系统 Edge 证据。改动在网关层、与 MC 版本无关，本轮**没有**新的 1.7 真服专项，1.7 真服证据仍以第廿一轮为准。第廿一轮的旧失败产物和 `test-results/e2e-report-msedge.json` 未被本轮覆盖。
- **运行环境**：22:17 先备份世界（`backups/forge1710-world-after-unexpected-stop-20260928.tar.gz`），再以独立窗口重启验收服务：Forge 1.7.10 真服 `127.0.0.1:25566`（`Done`、4 mods）、网页 `127.0.0.1:8788`（第廿三轮新代码，健康检查 HTTP 200）。这只是服务可用性核查，不是新的真服功能验收。

## 第廿二轮，1.12 模拟器 E2E 背包合成失败定位与测试同步修复（2026-09-28 晚，用户 Windows 电脑）

- **根因（测试同步问题，不是产品回归；高置信度推断）**：`tests/e2e/inventory-extras.spec.ts` 的 `connectAndClaim` 点击「接管」后没等后端确认控制权就开始点槽位。控制者 `controlOwner` 经实例摘要到达页面（`src/server/gateway.ts` 每 200ms 批量推送），而 `src/web/components/Inventory.tsx` 的 `click()` 在看到自己是控制者之前只弹提示、**不发请求也不记事务**。失败快照 `error-context.md` 与此吻合：2 个原木仍在背包槽 38、光标空、事务标签只有「手动#1:已完成」——拿起槽 38 的点击被网页丢弃，随后右键合成格 1 是空光标下被接受的无操作。失败后的 `trace.zip` 被截断（收尾挂起到 180 秒超时），后端日志也不记录点击，所以没有直接的点击证据。第廿轮 17/17（14:54）到第廿一轮失败（15:23）之间只改了 `fml1710.ts`、`messages.ts`（大写注册名、mcVersion、1.7 需 Forge）和对应单元测试，都不在这条 1.12 模拟器路径上；`chat`/`control`/`machines` 等 spec 早已在接管后等待「释放」按钮可见。
- **修复（只改测试 1 行，未改产品代码）**：`connectAndClaim` 点击 `claim` 后增加 `await expect(page.getByTestId('release')).toBeVisible();`，与其它 spec 做法一致；没有删除或放宽任何断言。改前代码备份 `backups/new-web-mc-code-20260928-r22-pre-e2e-sync.tar.gz`（与既有代码备份同范围，202 条目，SHA-256 `0c70f596d643fc554ce23b226a5ddc85cadc80b57ce29b7e268be637d4a77dc0`）。诊断 0 条；`npx tsc -p tsconfig.json --noEmit` 退出码 0（`logs/r22-tsc.log`）。
- **验证（本地 1.12.2 协议模拟器＋系统 Edge 无头；不是真服证据）**：8788 正在供用户验收、直接服务 `dist/`，而 `npm run build`／`npm run test:e2e` 会清空重建 `dist/`，所以本轮**没有**运行它们；现有 `dist/`（15:09:52）不比任何 `src/web`、`src/shared` 文件旧，直接复用。只跑该 spec：`PW_CHANNEL=msedge npx playwright test tests/e2e/inventory-extras.spec.ts --output test-results/playwright-artifacts-msedge-r22-<n> --reporter=list`，**独立运行 3 次**（不用 `--repeat-each`：模拟器按用户名保留背包，重复运行会假失败），3 次均 **4 passed、`E2E_EXIT=0`**（26.0s／26.5s／25.6s），原失败用例每次通过（6.2s／6.1s／6.5s）。日志 `logs/r22-e2e-inventory-extras.log`；三个产物目录只有 `.last-run.json`。独立 `--output` 和 list 报告保证旧失败证据（`test-results/playwright-artifacts-msedge/inventory-extras-*`）和 `test-results/e2e-report-msedge.json`（15:27:34）原样保留。运行前后 8788（PID 2628）、25566（PID 30424）不变，E2E 端口均已释放。
- **仍未完成**：修复后**全套 17 项尚未复跑**（须等用户验收结束并同意后运行 `npm run test:e2e`），Vitest 也未重跑（最新仍为第廿一轮 268/268），所以**不能宣称全绿**。可选的产品侧改进（接管/释放确认后立即推送实例摘要，消除 ≤200ms 的控制权显示延迟）未实施，待用户决定。 **第廿三轮已完成**：全套 17/17、Vitest 268/268（改动后 269/269），产品侧改进已实施，见上方。

## 用户验收前启动检查（2026-09-28 晚，PC）

隔离真服停止时先备份含新熔炉的世界为 `backups/forge1710-world-before-user-review-20260928.tar.gz`（SHA-256 `edaef120557f2f5ce29af1af95077f8956f290a19f6b0c0a7f69963fadf8ae07`）。用现有 JDK 8 在本项目启动真 Forge：日志 `test-env/forge-1.7.10/forge-server-review-20260928.log`，**4 mods successfully loaded**、`Done (0.518s)!`，端口 `127.0.0.1:25566` 监听；以项目原有构建 `dist/` 在**仅回环** `127.0.0.1:8788` 启动隔离网页，`/api/health` 与首页均 HTTP 200，日志 `test-env/forge-1.7.10/web-logs/backend-user-review-20260928.log`。用户已收到同一 PC 的 `http://127.0.0.1:8788` 与测试服 `127.0.0.1:25566`；**此为服务就绪检查，不等同于该用户实际登录、游戏验收或 1.12 E2E 全量成功**。Forge 旧版在线版本检查产生非致命 JSON 解析警告，但加载和端口正常。（第廿三轮：这两个进程于 21:38 被意外直接结束；22:17 已先备份世界，再以独立窗口重启，见上方第廿三轮。）

## 第廿一轮，Forge 1.7.10 第三方 mod／原版熔炉／创造模式（2026-09-28，用户 Windows 电脑）

- **真服来源与隔离**：在本项目 `test-env/forge-1.7.10/`，**原有且由用户本人接受 EULA 的** Forge 10.13.4.1614、回环 `127.0.0.1:25566` 和隔离世界上测试；没有新服或接受新 EULA。断开本项目网页实例后用 Java 服务正常停止路径保存玩家/世界/三维，再在 `backups/` 形成 `forge1710-world-pre-ironchest-saved-20260928.tar.gz`（SHA-256 `11b350aa2c4e63888c62501bbe4e9d2058c1cd4cc981dc2b4f08b4eee32dd7df`）。把官方 Iron Chests **1.7.10-6.0.62.742** jar（SHA-256 `a300fcf2c43ab26eb1eb380a13efdcc6c1c46f0a502da219a4b58337df52ef7b`）复制到**该隔离服** `mods/`，真服显示成功加载 **4 mods**（3 内置＋1 第三方）、FML 仍为 2 个注册表；未改系统环境、其他项目、`node_modules` 或正式账号。带 mod 的世界又正常保存并备份为 `backups/forge1710-world-with-ironchest-saved-20260928.tar.gz`（SHA-256 `7158fa9656c0dd1adeb2ec3917496d46bf961bf049c798fb36a26dbad65a6ec4`），实际**重启**后再次验收。
- **发现并修正的通用兼容问题**：真实 FML ModIdData 带有大小写保留的 `IronChest:BlockIronChest`，旧注册名校验误要求小写 namespace，握手到此报错；修复 `src/server/forge/fml1710.ts` 为允许 Forge 1.7 的大写 modid（不写 IronChest 专门协议适配）。`src/shared/messages.ts` 同步允许按完整大写注册名设置“可穿过”；真实方块 `(220,65,257)`、方块 ID 165 / state 2640 默认实心，标为可穿过后 `blockinfo` 报 user/none，恢复默认后 assumed/full，实例持久化无残留标记。高 ID mod 物品 `IronChest:ironGoldUpgrade=4096` 能被服务器注册表查询。
- **一个第三方 mod 的真实通用 GUI＋网页**：`scripts/probe-forge1710-mod-web.mjs` 在系统 Edge 加载真正的 1.7 世界/生命条/背包；Forge `OpenGui` 返回 `fml:IronChest:0`，54 个容器槽、36 个玩家槽，网页显示**通用槽位**（不是 mod 专用皮肤/按钮），背包同时可见。网页鼠标实际点击把原有 2 泥土分成容器 1＋背包 1，完整重同步 `done`；关闭/重开该 GUI 数量不变。`logs/forge1710-ironchest-real-web.log`：`MOD_WEB_EXIT=0`、`pageErrors=[]`，截图 `docs/screenshots/real-forge/forge1710-ironchest-generic.png`。**开窗仍是浏览器通过本项目网关发请求，不把这一步说成 3D 鼠标射线实测**；操作槽位是真实网页点击。真实服按正常路径保存/重启后 `scripts/probe-forge1710-mod-persistence.mjs` 核对相同方块/注册名和容器 1＋背包 1，日志 `logs/forge1710-ironchest-restart.log`、`RESTART_PROBE_EXIT=0`。
- **通用自动任务与创造模式**：在相同 mod 容器上用真实 `TaskRunner` 执行 `withdraw` 1→`deposit` 1→`close_container`，3 步完成（前两步 confirmed=1），最后容器仍 1、背包仍 1、光标空。`logs/forge1710-ironchest-real-task.log`、`MOD_TASK_EXIT=0`；不解析 mod 私有进度或写专门 GUI。1.7 真服将测试角色暂时置为创造模式，把真实物品 ID4096 放入最后合法槽44并删除，均重同步 `done`，槽45（1.12副手）被拒；之后通过真服状态确认**已恢复生存**。`logs/forge1710-real-creative.log`、`CREATIVE_EXIT=0`。
- **原版 1.7 熔炉**：独立测试方块 `(221,65,257)` 开 `minecraft:furnace`、3 个容器槽，专用**原版**熔炉布局；将 1 铁矿/1 煤通过真实物品点击放入，服务器推进度，实际产生 1 铁锭，收回背包，重同步 `done`、光标空。`logs/forge1710-real-furnace.log`、`FURNACE_EXIT=0`；系统 Edge 另连真服看到 3D 地形、原版熔炉布局＋背包并列，截图 `forge1710-furnace-web-day.png`，`logs/forge1710-real-furnace-web-day.log`、`pageErrors=[]`、`FURNACE_DAY_WEB_EXIT=0`。为避免夜晚截图全黑，真服测试世界设为白天；这**不是** FPS/目标硬件证据。
- **回归（区分证据）**：修复后 PC `npm run build`（含 TypeScript）成功，`logs/forge1710-ironchest-build.log`、`BUILD_EXIT=0`；完整 Vitest **33 文件、268/268、`VITEST_EXIT=0`**，`logs/forge1710-ironchest-vitest-full.log`。Vitest 中的大写注册名与碰撞 schema 仍是**合成防回退**，上面单独列出的 Forge/Edge 则是独立真服证据。系统 Edge 全套 1.12.2 **模拟器**回归在当前源码上复跑，`logs/forge1710-ironchest-e2e-full.log` 显示 **16/17、`E2E_EXIT=1`（1 项失败）**：`tests/e2e/inventory-extras.spec.ts:30` 背包 2×2 合成木板时等待结果槽 `pslot-0 .item` 可见，20 秒超时，最终测试超时。失败原因当时**尚未定位**（第廿二轮已定位为测试同步问题并修复测试，见上方），不得宣称当前源码 Edge 全绿；此前第廿轮日志的 17/17 是旧运行且只属模拟器证据。真服 1.7 原版背包合成已独立验收（上一轮），但不掩盖本轮 1.12 模拟器回归失败。
- **仍未验收**：其他 1.7 第三方 mod/多 mod 整合包、高 ID **方块**、非此 mod 容器的特殊 GUI、1.7 酿造/附魔/村民交易等、战斗/传送/死亡/跨维度、真实 Microsoft/LittleSkin、目标硬件。单一 Iron Chests 与原版熔炉/创造模式通过**不是**“1.7 全功能对齐”。旧 `public-release/` ZIP 没有 1.7 路径。

## 第廿轮（历史阶段，当时尚无第三方 mod），Forge 1.7.10 分阶段验收（2026-09-28，Windows 测试机）

- **真服，不是模拟器**：只在 PC 项目 `test-env/forge-1.7.10/`，真实 Forge 10.13.4.1614 + Minecraft 1.7.10，监听 `127.0.0.1:25566`。用户本人亲自修改新服的 `eula.txt`；本轮没有代为接受 EULA。此服**只有 Forge 自带 3 个 mod / 2 个注册表**，没有第三方 mod，不能称为任意 1.7.10 mod 服通过。
- **独立协议与真实动作**：FML 完整握手/方块区块读写，眼部 Y 与脚部 Y 线序实测修复；ProbeMove19 移动 4.2 格，服务器 playerdata 的最终位置一致、校正 0；ProbeDig18 聊天服务器日志确实收到、挖掘草方块变空气、掉落泥土被拾取，玩家背包窗口把泥土从槽 36 移到 9，重同步后光标空。ProbeCraft17 背包 2×2 合成工作台，在真服世界放置并打开工作台 GUI，合成木板与箱子；再放置箱子，收到 27 容器槽/63 总槽的 `minecraft:chest` 窗口。箱子存入泥土、重连后再取回、重同步、再存回；任务执行器在同一真服上完成 `withdraw` 1 与 `deposit` 1，最终箱子仍 1、玩家 0、光标空、错误 0。原先在工作台上方直接放置箱子的报错是右键工作台打开 GUI 的原版规则，不是方块随机丢失；已补充明确报错，并以真实服务器验证发送潜行动作后能在工作台顶面放泥土。以上日志在 `logs/forge1710-real-*.log`；旧 `logs/forge1710-real-chest-gui.log` 记录的是**失败过程**，不能当作箱子 GUI 成功证据。
- **网页真服验收（不是模拟器）**：`scripts/probe-forge1710-web.mjs` 使用系统 Edge 无头浏览器连接独立的本机网页后端 8788 → 真服 25566。用真正的新实例配置选 1.7.10 Forge，确认可操作、无模拟器徽标、36–80 个实际 3D 区块网格、3D 绘制调用、生命/饥饿、无副手的 1.7 背包；经同一个网页 WebSocket 请求打开真实箱子（**开窗用网关请求，不冒称鼠标射线点击**），页面同时显示箱子与背包，网页实际点击取出/放回泥土，服务端重新同步两次均为 `done`，浏览器脚本错误 0。证据 `logs/forge1710-real-web.log`、`docs/screenshots/real-forge/forge1710-web-world.png` 与 `forge1710-web-chest.png`。截图使用默认程序贴图，**未导入 1.7.10 客户端材质**；软件浏览器 FPS 不是目标硬件性能证据。
- **回归**：PC `npx tsc -p tsconfig.json --noEmit` 0（`logs/forge1710-typecheck-final.log`）；完整 Vitest **33 文件、268/268**、退出码 0（`logs/forge1710-vitest-full-final.log`），其中新增 1.7 协议/窗口标题/潜行与放置错误防回退测试为**合成测试，不等于真服证据**；`npm run build` 成功（`logs/forge1710-final-build.log`）。系统 Edge 原有 1.12.2 模拟器 E2E **17/17**、`E2E_EXIT=0`（`logs/forge1710-e2e-full.log`，独立端口），并未拿模拟器结果冒充 1.7 真服专项；真服网页专项证据另见上项。
- **尚未验收**：真正第三方 mod 的 1.7 FML 注册/通用 GUI、1.7 原版熔炉/酿造/村民等不同窗口、创造模式、战斗、维度/死亡重生、在线账号与服务端分支、大型整合包、目标硬件；完整对齐目标还需继续。`public-release/` 旧 ZIP 尚未重建，不含 1.7.10 适配。

## 结果汇总（按证据等级分开）

> 下表是早期轮次的历史汇总。现行覆盖范围和最近一次核对见文首。

| 证据等级 | 内容 | 结果 |
|---|---|---|
| **第廿四轮：1.7 原版机器真服＋多方块更新修复** | 1.7 布局/属性单元测试与线路字节测试（先红后绿）；RCON 搭测试台，`scripts/probe-forge1710-machines.mjs` 真服探针；完整 Vitest；复用 `dist/` 的 Playwright | 真服 8 台机器通过（酿造/附魔/熔炉/工作台/漏斗/发射器/投掷器/箱子）；修复 `multi_block_change` 解析；Vitest **274/274**、E2E **17/17**、tsc 0；铁砧/村民/信标未验收 |
| **第廿三轮：全套回归＋接管即时推送（系统 Edge，模拟器/离线）** | 基线 `npm run test:e2e`（含 `vite build`）与完整 Vitest；产品改动 `gateway.ts` 接管/释放即时推送，新增真实 WebSocket 集成测试（先红后绿）；改动后 tsc、完整 Vitest、`npm run test:e2e`；`logs/r23-*.log` | 基线 E2E **17/17**、Vitest **268/268**；改动后 tsc 0、Vitest **269/269**、E2E **17/17**，退出码均 0；无新的 1.7 真服专项 |
| **第廿二轮：1.12 模拟器 E2E 测试同步修复（系统 Edge）** | `inventory-extras.spec.ts` 的 `connectAndClaim` 接管后等待「释放」可见（仅测试 1 行，未改产品代码）；复用现有 `dist/`，只跑该 spec 独立 3 次，`logs/r22-e2e-inventory-extras.log`；`tsc --noEmit` 0 | 该 spec **3 次均 4/4、`E2E_EXIT=0`**；全套已在第廿三轮复跑 17/17 |
| **第廿一轮：项目隔离 Forge 1.7.10 真服 + 一个第三方 mod** | Iron Chests 4 mod FML/大写注册名、高 ID 物品、54 槽通用 GUI/系统 Edge 真正点击/重启持久化、自动任务取出再存回；原版熔炉炼铁与 Edge 布局、创造末槽高 ID；见上方独立日志/截图 | **上述单项通过**；绝非所有 mod/1.7 功能都通过 |
| **第廿一轮：PC 最新回归** | PC 源码 `logs/forge1710-ironchest-vitest-full.log`、`forge1710-ironchest-build.log`；真服专项与模拟器 E2E 分开 | Vitest **33 文件、268/268、退出码0**，构建成功；当前码 1.12 模拟器系统 Edge E2E **16/17、`E2E_EXIT=1`**，背包 2×2 合成结果槽未出现（第廿二轮已定位为测试未等接管确认并修复；第廿三轮全套复跑 17/17） |
| 纯离线（不联网、不依赖服务器） | 单元测试 82 项：槽位/NBT/截断和畸形包、背包事务（含真实服务器吞掉槽位变化后的同步校验）、区块状态、物理、FML 编解码、任务 schema、定时器（含按时区显示时间）、资源导入安全、界面纯逻辑（面板宽度限制、物品标签、24 小时制时间、替代贴图）、方块同族判定、窗口标题/踢出原因翻译 | **82/82 通过** |
| 本地协议模拟器（Node 实现的 1.12.2 服务端，同进程） | 集成测试 29 项：任务语义 21、连接/世界 8。模拟器已默认模拟真实服务器上观察到的两种原版行为（熔炉燃烧换方块 ID、点击被接受时吞掉其它槽位变化） | **29/29 通过** |
| 本机 1.7.10 **协议**模拟器（第十七轮，**不是**真实 Forge 服务器） | `compat-1710.test.ts`：状态伪造 FML modList，协议号 5；1.12.2 客户端协议号 340。项目 Forge 模式在登录前显示不兼容、不发送登录包、不自动重连。这里只能验证协议拒绝，不是 1.7.10 mod 服游戏实测 | **1/1 通过**；第十七轮当时尚无真服，**现已新增隔离真服与上方第廿轮证据** |
| 真实套接字（本机回环） | 网关访问控制 2 项 | **2/2 通过** |
| 本地协议模拟器 + 真实浏览器 | E2E 4 项：构建好的前端 → WS/API → 后端执行器 → 协议适配器 → 模拟器 → 服务器确认 → 前端显示；另 1 项布局检查（用真实元素位置判断 3D 画面宽度 ≥720px、HUD 与按钮不重叠、槽位标签与数量不重叠、日志为 24 小时制） | **4/4 通过** |
| 静态检查（历史阶段） | `tsc --noEmit`（含测试代码）；依赖许可证检查；`npm audit --omit=dev` | 当时检查通过；`uuid` 是一个已知根因。2026-09-27 PC 生产依赖审计记录为 **5 条 moderate 传递链、0 high/critical**（见 `docs/SECURITY.md`）；本轮仅核对旧记录，未重新联网审计 |
| 本地 Mod 服务器（最初无第三方 mod 的阶段） | 开发测试机上的 Forge 1.12.2-14.23.5.2860（**当时无第三方 mod**，只监听 127.0.0.1，EULA 由你本人接受）：FML 握手、加载阶段、下落、绝对/相对传送、走路、give、箱子手动点击（拿起/合并/分半/放下，NBT 保留）、完整自动任务（真实熔炉产出 4 铁锭并入库）、重连、末地传送门切维度、死亡重生、被踢、手动重连；每项都用服务器控制台数据核对 | **全部通过**（首次运行发现 2 个真实缺陷，已修复后复测通过，见下表 16、17）。本地 Forge 真服逐项控制台核对通过 |
| 本地 Mod 服务器 + 真实浏览器 + 真实 GPU | 开发测试机上的系统 Edge 驱动真实网页界面：新建实例（不自动连接）→ 连接 → 3D 显示真实地形 → 背包显示 give 的物品 → 诊断页 | **通过**；渲染与背包同步核对通过 |
| 外部真实服务器 | 无 | **未进行**（禁止连接外部服务器） |
| 目标硬件性能（RTX2060 / R5 3600 / 1080p / 60FPS） | 只有开发测试机上的参考数据：约 131 FPS、p95 8.2 ms | **待真机验收**（你的硬件明显强于目标，不能代替） |
| 本地 Mod 服务器 + 第三方 mod | 同一台 Forge 服，加 Better Furnaces Reforged 1.12.2-1.5.5（MIT）：5 mods 握手、mod 方块名、未知碰撞寻路、mod 熔炉 GUI 真实点击（服务器侧数量守恒）、网页 3D 显示 | **通过**；发现 1 个缺陷（下表 21）已修复；导入的 mod 材质用不上，记入 OPEN_ISSUES |
| 本地 Mod 服务器 + 第三方 mod（第九轮，2026-09-26 下午） | 离线测试号由 `scripts/probe-real-server.ts` 驱动（用项目自己的实例/背包/任务代码），每项用服务器命令核对：BFR 铁炉界面（mod 同步解码、燃料/进度、能量条、液体 lava 1000/4000 mB、升级互斥被服务器拒绝时物品无丢失、矿石数量守恒）；原版附魔台（费用 1/3/4，按钮结果：剑带附魔、青金石 8→5、等级 31→28）；事件任务（聊天、游戏时间、附近怪物、受到攻击×2 含冷却）；放置/挖掘（`testforblock`）、拾取、战斗（`testfor`）、重连、双实例隔离（`clear … 0` 统计）、死亡重生；特殊方块物理测试道（石头/浮冰/灵魂沙/蜘蛛网/梯子/史莱姆：walk 期间服务器纠正 0 次，停下后坐标与服务器一致到约 1e-5） | **通过**；发现 3 个缺陷（下表 27–29）已修复；水中上岸已验证（1 格深水槽 y=99 → 岸 y=100，停在 (220.94, 100, 260.5)，服务器纠正 0 次，坐标与服务器一致）；远距离 `/tp` 后服务器日志的「moved wrongly」见 OPEN_ISSUES |
| 本地 Mod 服务器：原版方块 meta 实测（第九轮，2026-09-26 傍晚） | 控制台 `/setblock` 按状态名放置 213 个状态（30 种原版方块：原木/木板/石头/羊毛等 16 色/树叶/台阶/楼梯/南瓜/柱类/发射器/投掷器/侦测器/箱子/熔炉等），探针读回服务器区块里的 id/meta；会自动转向的方块在四周全空气处单独放置，会下落/需支撑的放在石头上；结束后逐格恢复为空气（含落到地面的 5 个沙子/混凝土粉末） | **通过**：185 条有效记录存为 `tests/fixtures/forge-1.12.2-meta-evidence.json`，单元测试逐条核对解码器（0 不符）。读不到的：发射器 triggered 位（服务器立即复位）、会立即腐烂的橡树/白桦树叶 |
| 第十三轮（2026-09-27，Windows 测试机，经 MCP） | 手持物品光标（portal，E2E 检查无滚动条且跟随鼠标）；材质导入复查（PNG 炸弹、大小写、`_` 匹配与歧义、盘符根路径、总读取量停止、上传中断不留文件、非 zip 400）；聊天/命令（样式、翻译、本地拒绝会被踢的内容、限速、Tab 补全、动作栏；模拟器集成 + 浏览器 E2E）；真实 Forge 上 Probe 发送/命令/补全 | tsc 0；Vitest **232/232（27 个文件）**；构建成功；系统 Edge 无头 E2E **14/14**（`logs/r13-*.log`）；真实 Forge 聊天与补全核对通过 |
| 第十三轮补充（2026-09-27 下午） | 材质错乱：图集地址版本号重启后重复 + 永久缓存。修复后 `security-gateway` 重启用例无条件检查旧地址失效与内容哈希；实时后端核对图集地址哈希 | Windows 测试机：tsc 0；Vitest **232/232（27 个文件）**；构建成功；系统 Edge 无头 E2E **14/14**（`logs/r13b-*.log`） |
| 第十四轮（2026-09-27 下午） | 右键统一 use_block（服务器决定开界面/放置，网页自动弹出新窗口）；玩家人物模型 + 其他玩家朝向；客户端 jar 默认皮肤导入（子集格式 3）。新增 use-block 集成测试 3 个、player-model 单元测试 2 个、皮肤导入/格式升级测试 2 个、E2E 2 个（名字无关的 mod 机器右键直接弹窗；自由相机自己模型 + 另一玩家模型）。真实 Forge 探针：Mekanism 能量立方 `fml:mekanism:8`、机器 `fml:mekanism:6` 右键约 100 ms 打开 | Windows 测试机：tsc 0；构建成功；Vitest **239/239（29 个文件）**；系统 Edge 无头 E2E **16/16**（`logs/r14-*.log`） |
| 第十五轮（2026-09-27 晚，Windows 测试机）：正版 / 皮肤站登录 + 真实皮肤 | **纯离线/模拟器**：`tests/unit/auth.test.ts` 12 项（地址策略；ALI 发现站点；密码错误；单角色/多角色；令牌只在后端文件、不在网页视图；密码不落盘且只发给 authenticate；过期令牌自动 refresh、吊销 → 需重新登录；删除时 invalidate；微软假流程：显示代码→完成、过期→NeedLogin、无 Java 版、取消；皮肤：旧格式转换、域名白名单、缓存；**发现并修复**「被一个实例的策略拒绝后，同一皮肤地址对其他实例也永久失败」）；`player-model` 新增细手臂用例；集成 `online-login.test.ts` 3 项（模拟器 online-mode + 本地假皮肤站：离线实例被拒且不重连、账号登录 join/hasJoined 各一次、UUID/皮肤/对方细手臂皮肤、令牌过期刷新、吊销后明确报错不重连）；`security-gateway` 新增账号用例（真实 WebSocket：检测站点、http 外网地址被拒、多角色选择、所有发往网页的帧里没有令牌和密码、账号实例校验、皮肤接口需登录/404/路径穿越）；E2E `skin-site.spec.ts`（真实页面：添加两个皮肤站账号、选角色、两个账号实例连 online 模拟器、自己细手臂 + 对方经典皮肤、图片真正加载、截图；抓取页面收到的全部 WS 帧核对无令牌/密码）。**本地 Mod 服务器**：真实 Forge 1.12.2 + authlib-injector 1.2.8 临时 online-mode 指向本地假站：账号探针进服（服务器 UUID = 假站 UUID）、两个账号互相看到对方的签名皮肤、离线登录被拒（`Failed to verify username!`），之后已恢复离线 | tsc 0；Vitest **256/256**（31 个文件）；Edge E2E **17/17**（`logs/r15-vitest.log`、`logs/r15-e2e.log`） |
| 第十六轮（2026-09-27 晚，Windows 测试机）：Windows x64 对外 ZIP（**发布构建/独立解压 + 本地协议模拟器证据**） | `npm run package:public`：tsc + Vite 构建成功；自有后端 esbuild 单文件 + javascript-obfuscator 混淆，自有网页与网格 Worker 轻度混淆；带 Node.exe、90 个生产 npm 依赖、许可证。ZIP 72,044,646 字节（68.7 MiB）、4,631 个文件，manifest 无项目 `src/tests/scripts/docs/data/logs/test-env`、`.env`、账号令牌或自有源码映射；SHA-256 `1c7ffcf549bb7943921717cfd00d2a9d74114267ac5f734337a37d705674dfb0`。**从 ZIP 全新解压**，包内 Node 启动，连接本机 fake Yggdrasil + online-mode 协议模拟器（不是 Minecraft 服），系统 Edge 加载 3D/皮肤并无 JS/资源错误；再经混淆后端跑「生产 2 铁锭并入库」，模拟器输出箱恰 2、铁总量 128 守恒；测试数据与临时目录删除。未用真实账号/外部服务器。生产依赖 `npm audit` 5 个 moderate 传递链（一个 uuid 根因，详见 SECURITY） | **通过**：打包日志 `logs/r16-public-package.log`；追加真实任务冒烟 `logs/r16-zip-smoke2.log`；源码全套 Vitest **256/256**（31 文件，`logs/r16-vitest.log`）；系统 Edge E2E **17/17**（`logs/r16-e2e.log`，2.6 分钟）；ZIP 与 sha256 同在 `public-release/` |
| 第十七轮（2026-09-28，Windows 测试机）：项目启动、Forge 1.7.10 版本不兼容 | 已在本机只绑定 `127.0.0.1:8787` 的源码后端启动，`/api/health` 返回 ok。检查 `test-env/` 无 1.7.10 Forge；代码固定 1.12.2/协议 340；本机**协议模拟器**报 1.7.10/协议 5 且广告伪造的 FML modList。首次负例发现旧实现可能停留在握手中；现新增登录前版本预检，在协议不匹配时显示「版本不兼容」、未发登录包、不尝试重连或操作世界。没有真实 1.7.10 Forge/minecraft 存档服务器验收；没有替用户接受 EULA/连接外部服务器。旧对外 ZIP 未重打，不含预检。 | `logs/r17-compat-1710.log`：负例 **1/1**；`logs/r17-regression.log`：连接/账号/FML/负例 **16/16**；tsc 0、`npm run build` 成功（`logs/r17-tsc.log`、`logs/r17-build.log`）；完整 Vitest **257/257（32 文件，`VITEST_EXIT=0`）**，`logs/r17-vitest.log`。随后补充「手动断开时忽略迟到 ping」并强化自动重连断言，最终源码定向 **13/13**（`logs/r17-final-targeted.log`），重新构建通过（`logs/r17-final-build.log`）；这一处最后微调后未重新运行完整全集 |
| 第十八轮（2026-09-28，Windows 测试机，**暂停中的新需求**）：计划 Forge 1.7.10 全功能对齐 | 用户选了保留 1.12.2、让 1.7.10 的 3D 世界/移动/背包/机器/任务等全面对齐，并改选由助手在项目 `test-env/` 准备隔离测试服、EULA 文件由用户亲自设置。用户随后要求**暂停开发、先核对文档**。只读检查 PC Java 默认 Temurin 17.0.19、`test-env/` 没有 1.7.10 服，现有源码后端 `/api/health` 为 ok；未下载/安装/启动新服，未编辑 EULA 或适配代码。 | **无新测试、无 1.7.10 兼容性成果**；上方第十七轮 257/257 等仍是 1.12.2 + 本地 1.7.10 负例的旧证据，不得列为 1.7.10 已通过 |
| 第十九轮（2026-09-28，Windows 测试机，**仅文档交叉验证**） | 只读核对当前源码协议固定 1.12.2、Forge 1.7.10 仍被拒绝；本机网页后端回环 8787 健康，25565 没有监听；PC Node 24.16.0 / 默认 Java 17.0.19，项目内无 1.7.10 服，1.12.2 的 `mods/` 有 BFR + Mekanism，EULA 是用户既有的 true；查验 r17 源码测试、r16 Edge 与旧发行 ZIP 的日志/哈希。同步修正交接文档及旧的「当前」/mod GUI/测试计数表述，完成文档证据分级交叉核对。 | **无新运行的 Vitest、Edge E2E 或 MC 实服测试**；以前的 257/257（后续小改定向 13/13）和 17/17 仍按原轮次引用，不能升级为 1.7.10 兼容证据 |
| 用户验收 | 进行中 | 2026-09-25 晚检测到你的 Edge 已连上后端并接管了「本地Forge测试服」实例；反馈待收 |

历史基线（沙箱，第九轮收尾 2026-09-26）：Vitest **192/192（20 个文件）**、Playwright E2E **6/6**、tsc 0 错误；再往前有 180/180、113/113 等旧记录。Windows 电脑更早的 124/124、第十七轮的 257/257（随后小改定向 13/13）均为**历史结果**；截至本报告第廿一轮，最新完整 PC Vitest 是 **268/268（33 文件，退出码 0）**（第廿三轮更新为 **269/269**，新增接管即时推送集成测试）。第十八轮暂停期间确实没有运行新测试，但已在第廿/廿一轮恢复。

## 用户 Windows 电脑上的运行结果（2026-09-25，经 MCP）

在 Windows 本地项目目录内执行：

| 步骤 | 结果 |
|---|---|
| `npm ci`（Node v24.16.0，npm 11.13.0） | 成功，208 个包 |
| `npm run build`（tsc 类型检查 + vite 构建） | 成功 |
| `npx vitest run`（单元 + 集成，模拟器在 127.0.0.1 随机端口） | 首次 96/98：2 个 Windows 特有的**测试缺陷**（见下）；修复后 **98/98 通过** |
| 第二轮（界面修复后）`npm run build` + `npx vitest run` | 构建成功；105 项中 1 项间歇失败（生产任务），定位为物品状态缺陷（见下表第 14、15 项） |
| 第三轮（修复物品状态缺陷后）`npm run build` + `npx vitest run`，再单独重复 `tasks.test.ts` 3 次 | 构建成功；**13/13 个测试文件通过（108 项）**；重复 3 次均无失败（最后一次 11/11） |
| 第四轮（真实 Forge 服务器验证与修复后）`npm run build` + `npx vitest run` | 构建成功；**14/14 个测试文件通过（113 项）**，失败 0 |
| 第五轮（第三方 mod 验证，修复寻路报错坐标后）`npx tsc --noEmit` + `npx vitest run` | 类型检查 0 错误；**14/14 个测试文件通过（114 项）**，失败 0 |
| 第六轮（修复 mod 材质对应、Ctrl+W 后）`npx tsc --noEmit` + `npx vitest run` + `npm run build` | 类型检查 0 错误；**14/14 个测试文件通过（124 项）**，失败 0；构建成功 |
| 第七轮（真实贴图后，Windows 测试机）`npx tsc --noEmit` + `npx vitest run` + `npm run build` | 类型检查 0 错误；**15/15 个测试文件通过（134 项）**，失败 0，跳过 0（含读取真实 Better Furnaces jar 的测试）；构建成功 |
| 第八轮（材质库：持久化、累加、按实例共享/独立，2026-09-26，Windows 测试机）`npx tsc --noEmit` + `npx vitest run` + `npm run build` | 类型检查 0 错误；**16/16 个测试文件通过（149 项）**，失败 0；构建成功。新增 15 项：`library.test.ts` 13 项、网关集成 2 项（重启后无需重传；真实 WebSocket 按实例操作） |
| 第八轮真机检查（独立后端：端口 8791、独立数据目录，不动 `data/`；系统 Edge 无头） | 通过设置页上传真实 Better Furnaces jar → 共享库 1 个包（40 贴图、9 个真实分面方块、5 个已核对状态、图集 29 格；jar 204KB，保存 26KB）；实例「材质甲」切到独立材质（列表为空）→「从共享复制」→ 1 个包，图集地址 `p=inst:…`；**停止并重启后端**：日志「资源库：1 个已保存的资源包（重启后无需重新导入）」，材质甲仍为独立、材质乙仍为共享，两个图集都返回 200（大小与重启前相同），页面无报错。检查完删除了临时数据与脚本 |
| 第九轮（机器界面、事件触发、真实 Forge 补测、特殊方块物理，2026-09-26 下午，Windows 测试机） | 物理与聊天修复前：tsc 0 错误、构建成功、**18/18 个文件 172 项通过**。修复后的完整复测：见下一行 |
| 第九轮复测（物理/聊天修复之后） | tsc 0 错误、**19 个文件 180/180 通过**（`logs/r9b-vitest.log`） |
| 第九轮小修之后（事件内等待、打开空气、按键、代码分割等） | tsc 0 错误、构建成功（分成 index 122KB / three 476KB / react 187KB / zod 56KB）、**19 个文件 184/184 通过**（`logs/r9c-vitest.log`） |
| 第九轮收尾（原版 meta 映射、非完整方块形状） | tsc 0 错误、构建成功、**20 个文件 192/192 通过**，退出码 0（`logs/r9d-vitest.log`） |
| Playwright E2E，系统 Edge（`PW_CHANNEL=msedge`，无头、临时配置文件，不碰你的浏览器） | 第一次 5/6：同一文件里第二个测试的指针锁定被 Edge 拒绝（下表 40）；修复后全套 **6/6 通过**，退出码 0，用时 1.3 分钟（`logs/r9-edge-e2e2.log`） |
| 第十轮（删除 mod 专门适配、只做原版容器布局、容器与背包并排，2026-09-26 晚） | 沙箱：tsc 0 错误、**20 个文件 190/190 通过**（删掉 BFR 解码/布局测试 6 项，新增原版布局与 mod 消息只计数的测试）、Playwright E2E **7/7**（新增：1280×720 下箱子与背包并排且都完整可见、点击把 20 铁锭从背包放进箱子并由模拟器核对；mod 窗口同样并排）。Windows 测试机：见下一行 |
| 第十轮Windows 测试机 | tsc 0 错误（`logs/r10-tsc.log`）；vitest **20 个文件 190/190 通过**，跳过 0（含读取真实 Better Furnaces jar 的外观测试：只取贴图、不声称状态）（`logs/r10-vitest.log`）；构建成功（`logs/r10-build.log`）；系统 Edge 无头 E2E **7/7**（`logs/r10-edge-e2e.log`）。真实 Forge + Mekanism：测试号打开富集仓窗口 `fml:mekanism:3`，容器槽位与测试号背包内容都与服务器一致（后端数据；网页外观由用户验收） |
| 第十一轮（原版状态栏 + 准星提示移到顶部，2026-09-26 深夜） | 沙箱：tsc 0 错误、**21 个文件 202/202 通过**（新增 `stats.test.ts` 12 项）、构建成功、Playwright E2E **8/8**（新增 `hud.spec.ts`：状态栏随模拟器发来的真实格式数据包变化，几何位置与原版一致，水中气泡，创造模式隐藏，准星提示在顶部且不重叠）。Windows 测试机：见下一行 |
| 第十一轮Windows 测试机 | tsc 0 错误（`logs/r11-tsc.log`）；vitest **21 个文件 202/202 通过**，跳过 0（`logs/r11-vitest.log`）；构建成功（`logs/r11-build.log`）；系统 Edge 无头 E2E **8/8**（`logs/r11-edge-e2e.log`）。真实 Forge 服务器上的状态栏外观待你验收 |
| 第十二轮（中文名、背包 2×2 合成、创造模式物品栏、mod 方块默认实心，2026-09-26 深夜） | 沙箱：tsc 0 错误、**25 个文件 219/219 通过**（新增 names 7、collision 5、crafting 集成 4、modblocks 集成 1；world.test 旧断言「mod 方块=碰撞未知」按用户新规则改写）、构建成功、Playwright E2E **12/12**（新增 `inventory-extras.spec.ts` 4 项：合成、创造、碰撞设置+准星提示、上传 zh_cn.lang 后显示中文再移除）。一次全量运行中 `machines.spec.ts` 的「箱子 + 背包并排」用例瞄准打开箱子时窗口没打开（之后单独 2 次、全量 1 次都通过；开发测试机上也通过），记为偶发，未改测试 | 通过 |
| 第十二轮Windows 测试机 | tsc 0 错误（`logs/r12-tsc.log`）；vitest **25 个文件 219/219 通过**，跳过 0（`logs/r12-vitest.log`）；构建成功（`logs/r12-build.log`）；系统 Edge 无头 E2E **12/12**（`logs/r12-e2e.log`） | 通过 |
| 第十二轮真实 Forge（测试号 Probe，服务器命令核对） | ①在 11 个真实 BFR 铁熔炉（y=120 临时摆放，测完删除）上走 1.5 s 移动 6.60 格、疾跑 1.2 s 移动 7.15 格，高度一直 121，服务器纠正 0 次，服务器坐标与客户端一致（199.95048873515262 / 199.95）；②背包 2×2 合成：服务器发来结果 4 木板，取出后服务器计数 木板 4、原木 1，与客户端一致；③关背包放回合成格：放入后服务器背包里原木 0 个，close_window 0 后 1 个；④创造模式：`/gamemode 1` 后放 64 石头 → 服务器计数 64，删除 → 0，两次都「已完成」。网页界面上这几项只在模拟器 + 浏览器里测过 | 通过 |
| `npm start` / `npm run stop`（独立数据目录 `test-env/ui-data`、端口 8791） | 后端启动只监听 127.0.0.1；`npm run stop` 按 pid 文件停止，端口确认关闭 |
| 浏览器 E2E（Playwright 测试套件） | 未在 Windows 上运行（需要下载 Playwright 浏览器）；但已用系统 Edge 跑过真实界面对真实服务器的检查（见上表） |
| 性能（目标硬件 FPS） | 仍待真机验收 |

Windows 上发现的两个测试缺陷（不是产品缺陷，修复没有放宽断言）：
- 传送测试存在竞态：传送后 `onGround` 在下一次物理 tick 前仍保持旧值，Windows 计时粒度较粗时断言会在玩家仍在 y=9 时执行。改为先确认客户端确实处于 y=9（空中），再等待落地到 y=6——比原来更严格。
- 符号链接测试在 Windows 上创建目录符号链接需要管理员/开发者模式（EPERM）。改用目录联接（junction），仍然是指向授权根目录之外的真实链接；Linux/macOS 上行为不变。

## 覆盖的场景（全部是模拟器证据）

**物品正确性（最高优先级）**
- 生产任务精确数量 + 原料/产物总量守恒（128）。
- 服务器拒绝点击 → 回滚并等待完整同步；丢失确认 → 结果未知 → 暂停，只能「核对后继续」；延迟确认 1.2s；服务器发来坏槽位；窗口 ID 循环复用（周期 2 和 3）；Forge 模组机器 GUI。
- 断线时的未知结果、手动断开、接管、紧急停止之后：总量仍守恒，无重复投入。
- E2E：在浏览器里完成「生产 3 个铁锭并入库」，服务器端核对输出箱恰好 3 个、原料箱少 3 个、玩家身上 0 个。

**连接与世界**
- 进服等待地形后落在 y=6（不假地面、不掉穿）；绝对/相对传送与确认；区块在脚下被卸载 → 停止移动且不模拟下落；切换维度 → 世界重置并重新等待地形；被踢 → 有限次数自动重连并恢复同一份玩家数据；关闭自动重连时保持断开；手动断开永不被撤销；服务器消失时重连次数达到上限后停止。

**任务语义**
- 中途暂停后继续只补完剩余；后端重启后进度保留、不会自动继续、继续后补完剩余；事件处理器（暂停主流程→处理→恢复，无递归）；断点 + 单步；未授权采集/攻击/区域外放置被拒绝且不发包；授权区域内采集恰好 3 块且只在区域内；固定区域战斗只杀区域内的僵尸、区域外的不碰、站在区域里的玩家从未被攻击；目标方块被移除 → 停止并说明、没有点击；紧急停止暂停所有实例。

**多实例与手动控制**
- 两个实例互不影响；控制权归属；最多 3 个实例。
- E2E：手动行走中切到自由相机 → 角色停止；自由相机下按 WASD 角色不动；切换实例 → 旧实例停止并释放控制权，按键不会泄漏到新实例；运行中接管 → 任务「人工暂停」，2 秒内服务器没有收到任何自动点击；释放后「核对并继续」→ 完成且只补剩余；「结果未知」时只显示确认按钮；紧急停止后不再有点击，物品守恒。

**安全**
- 令牌模式下未登录全部拒绝、错误令牌拒绝、Cookie 为 HttpOnly + SameSite=Strict 且不含令牌；无令牌模式拒绝 DNS 重绑定 Host、拒绝跨站 Origin 的 WebSocket 与 POST；资源导入的路径穿越、zip 炸弹、超大文件、非法条目名。

## 测试发现并已修复的问题

| # | 问题 | 发现方式 | 修复 |
|---|---|---|---|
| 1 | 「到达」判定用眼睛高度计算距离，导致靠近目标时永远判定未到达 | 单元测试（物理） | 新增 `bodyDist`，到达用身体距离、交互用眼睛距离 |
| 2 | 生产任务按机器槽位计数「移入/取出了多少」，机器同时在消耗/产出时算错，误报「观察 4 > 预期 3」并暂停 | 集成测试 | 改为按玩家侧（背包 + 光标）数量变化计算 |
| 3 | 模拟器断线时删除玩家背包，导致误报「物品丢失」 | 集成测试 | 模拟器改为保存离线玩家数据（模拟器缺陷，非产品缺陷） |
| 4 | 模拟器发送的 `spawn_entity` 速度字段格式与 minecraft-data 3.117 不符，序列化异常被吞掉，导致该玩家的下行数据流中断（表现为挖掘后 30 秒 keepAlive 超时） | 集成测试（采集） | 修正字段；模拟器不再吞掉错误（模拟器缺陷） |
| 5 | 战斗步骤寻路失败时无延迟地立即重试，可能形成热循环 | 代码审查 | 不可达目标 10 秒内跳过 + 失败后等待 |
| 6 | 切到自由相机时按键未释放，角色继续行走 | E2E（已确认：撤销修复后该测试失败，报「Bot_C kept moving after release」） | 释放时显式向最后接收输入的实例发送空闲状态 |
| 7 | 无令牌模式下可被 DNS 重绑定攻击；上传接口无 CSRF 防护 | 安全审查 | 回环 Host 校验 + 非 GET 请求强制 Origin 校验，并加真实套接字测试 |
| 8 | 放置方块只检查「允许放置」，不检查授权区域 | 代码审查 | 放置位置必须在授权区域内，并加测试 |
| 9 | E2E 后端覆盖开发后端的 `logs/backend.pid`；Playwright 启动时清空 `test-results/` 删掉了 Vitest 报告 | 运行观察 | 新增 `MC_LOG_DIR`；Playwright 使用独立的产物目录 |
| 10 | 展开编辑器时右侧面板占 70vw，3D 画面被挤到约 670px；窄窗口下「断开」按钮盖住 HUD 的「折叠」 | 截图审查 | 面板可拖动调整宽度，并限制 3D 画面至少保留 720px（小窗口保留一半宽度）；HUD 与按钮放在同一行，窄时按钮换行。E2E 布局测试覆盖 |
| 11 | 槽位中物品缩写与数量文字重叠 | 截图审查 | 方块画成小立方体、物品画成物品形状；最多 2 个字符的标签和数量各占一个角；槽位 40px。E2E 布局测试逐个槽位检查 |
| 12 | 没有材质包时方块是纯色平面，难以分辨 | 截图审查 | 程序生成的灰度细节纹理（圆石、木板、矿石斑点、原木、树叶、噪点；不含 Minecraft 素材）乘以方块颜色 + 逐顶点环境光遮蔽；草方块顶部绿色、侧面泥土色 |
| 13 | 日志时间显示为英文 AM/PM；定时任务的「下次运行」显示 UTC ISO 字符串 | 截图审查 | 日志统一 24 小时制；定时相关时间按定时器时区显示为 `YYYY-MM-DD HH:MM` |
| 14 | **物品状态缺陷**：点击被服务器接受时，客户端把整个窗口和背包替换为「发出点击时」的预测快照，丢掉了点击在途期间服务器发来的 `set_slot`（熔炉消耗原料/产出、捡起物品）。表现为：客户端以为机器里还剩 1 个原料、等待 30 秒超时；或产物数量过期导致下一次点击被服务器拒绝 | 在用户 Windows 电脑上运行集成测试时间歇出现（沙箱 12 次重复未复现）；读代码定位后先写出能复现的单元测试（修复前失败） | 接受时只把预测应用到 PICKUP 点击真正改变的「被点槽位 + 光标」，其他槽位保留服务器的最新值。单元测试覆盖 |
| 16 | **真实服务器**：熔炉点燃时方块 ID 从 furnace(61) 变成 lit_furnace(62)，任务目标校验误判「目标已变化」而停止 | 真实 Forge 服务器首次运行自动任务 | 亮/灭成对方块视为同一目标（`blockFamily`）；模拟器同样换 ID。单元测试 + 集成测试（修复前失败） |
| 17 | **真实服务器（物品状态）**：点击被接受时原版服务器以 isChangingQuantityOnly 调用 detectAndSendChanges，吞掉了自上次同步以来其它槽位的变化（熔炉燃料 8→7 从未发来）；产出槽、捡起的物品同理会过期 | 真实服务器上对照 `blockdata` 发现 | 连续点击结束 100ms 后自动做一次安全的完整同步，期间任务不做决策；模拟器按原版行为吞更新。2 个单元测试（修复前失败），模拟器开启该行为后修复前 8 个集成测试失败 |
| 18 | 传送后 onGround 保留旧值（空中短暂报告着地） | 真实服务器探针日志 | 传送后置为 false，由下一 tick 的真实碰撞决定 |
| 19 | 窗口标题/踢出原因显示为翻译键（container.chest 等） | 真实服务器 | 常见原版键翻译，未知键原样显示；单元测试 |
| 20 | 任务完成后容器窗口仍打开，挡住背包窗口 0 的点击 | 真实服务器探针 | 完成/取消时关闭，暂停/失败时保留以便查看 |
| 21 | 寻路报「未知碰撞方块」时，坐标是候选站立格（如 y+1）而不是方块本身，同一方块重复出现 | 真实服务器 + 第三方 mod（Better Furnaces Reforged） | 改为报方块自己的注册名和坐标；新增单元测试 |
| 22 | 导入的 mod 材质对应不到方块；导入后已打开的页面不更新；碰撞未知方块忽略导入颜色 | 真实服务器 + 第三方 mod | 解析 blockstate/model（Forge 与原版格式）按方块名记颜色；导入后给页面重发方块信息并重绘；碰撞未知方块用自己的颜色加斜条纹。新增单元测试 4 项，真实页面验证 |
| 24 | mod 方块只有平均色，和官方贴图差别很大（用户报告） | 真实服务器 + 第三方 mod | 按 blockstate → 模型元素逐面取真实贴图，合成叠加层，按朝向旋转，打包图集（`/api/resources/atlas.png`，需要登录）；meta → 状态只对 javap 核对过的方块解码；准星显示方块名和「碰撞形状未知 / 状态映射未知」提示。新增单元测试 9 项（含真实 jar）、接口测试 1 项；真实 Edge 页面验证，截图 07/08 |
| 23 | 「浏览器闪退」：Ctrl 是疾跑/自由相机加速，Ctrl+W 直接关闭标签页（只有一个标签页时整个窗口消失） | 用户报告 → 系统日志排查 → 真实 Edge + 系统级按键复现 | 不再使用 Ctrl（R 或双击 W 疾跑）；按着修饰键时游戏按键不生效；游玩中关闭页面先确认。新增单元测试 6 项，真实 Edge 复测 |
| 15 | 生产步骤遇到一次服务器拒绝（机器在点击途中产出，属于真实网络竞争）就让整个任务失败 | 同上 | 拒绝后已完整同步、玩家侧数量已按服务器状态计入，因此按服务器状态重新核对（归因检查照常执行）并继续；无进展时最多 3 次，超过则暂停并说明。新增 2 个集成测试：收取时被拒绝仍精确完成、持续拒绝时有界暂停 |
| 25 | 服务器传送/纠正后，页面视角仍用本地视角（本地拖过鼠标后一直不跟随服务器）；E2E 里表现为准星对不准目标 | 机器 E2E | `PlayerView.lookSeq`：每个服务器位置包加 1，页面看到变化就采用服务器视角；页面发来的视角带 lookSeq，过期的由后端丢弃；松开按键的消息不改视角 |
| 26 | 机器 E2E 单独跑通过、全套跑超时（测试缺陷） | Playwright 全套 | 产品最多 3 个实例，前面的测试已占满；机器测试先通过界面断开并删除旧实例。全套 6/6 |
| 27 | 聊天显示为翻译键（`chat.type.announcement(Server, …)`），「<玩家> 内容」这类条件写法匹配不到 | 真实 Forge | 按原版 1.12.2 格式显示聊天、私聊、进入/离开、进度；单元测试 1 项 |
| 28 | 事件处理步骤执行完后，编辑器里仍显示「待运行」 | 真实 Forge 探针日志 | 处理步骤自身状态置为运行/完成；集成测试加断言（修复前失败） |
| 29 | 死亡重生被标成「维度变化」 | 真实 Forge | 区分「死亡后重生 / 维度变化 / 同维度重置」 |
| 30 | 没有特殊方块物理（冰、灵魂沙、蜘蛛网、梯子/藤蔓、史莱姆/床反弹、水中上岸） | 差距分析 | 按原版 travel/move/onLanded 实现；单元测试 7 项（修复前全部失败）；真实 Forge 测试道服务器纠正 0 次 |
| 31 | 模拟器缺少 `experience` 包和 Forge 注册表里的 `lit_furnace`（模拟器缺陷，产品正确显示「经验等级未知」） | 机器 E2E | 模拟器补齐；真实 Forge 本来就有 |
| 32 | 事件处理里的「等待」把等待提示写到主步骤上，并把任务状态从「事件处理中」改成「等待条件」 | 代码审查 | 等待写到处理步骤自己的状态上，任务保持「事件处理中」；集成测试（修复前失败：状态始终不是「事件处理中」） |
| 33 | 对空气/液体「打开容器」要等 5 秒超时才报错 | 代码审查 | 立即报「不是容器」（invalid）；集成测试（修复前 5.4 秒超时） |
| 34 | 输入法/虚拟键盘下 `KeyboardEvent.code` 为空时按键无效 | 代码审查 | 从 `key` 推出按键（字母/数字/空格/Shift/Esc/F 键）；单元测试 1 项 |
| 35 | 目标高亮每次重建都不释放材质（GPU 资源泄漏） | 代码审查 | 同时释放几何体和材质 |
| 36 | 图集/界面贴图地址是绝对路径 `/api/...`，放在路径前缀后面会失效（要求相对路径） | 代码审查 | 改为相对路径；接口测试改为要求相对路径 |
| 37 | 长距离「前往」途中不响应事件（例如走路时被打，要到达后才处理） | 差距分析 | 走路期间每 300ms 检查事件，触发时中止这段移动、按正常规则（优先级/冷却/上限/不递归）处理，再从当前位置重新规划；打断超过 10 次暂停。集成测试（修复前：到达后才处理，距离 1.17） |
| 38 | 台阶、地毯、箱子、附魔台等非完整方块画成整块（台阶看起来像一整格，误导能否走上去） | 差距分析 | 按该状态的碰撞箱（物理用的同一数据）绘制，有真实贴图时按原版默认 UV 贴图；单元测试 4 项；模拟器 + 浏览器截图确认 |
| 39 | 原版方块只对熔炉解码 meta；羊毛/原木等原版方块的 blockstate 文件名与注册名不同（`lime_wool.json`），导入客户端 jar 后也找不到外观 | 差距分析 | 30 种原版方块的 meta 解码（真实服务器实测，见上）；按属性命名的文件规则（待导入原版客户端 jar 后验收）；某个状态的文件缺失时不借用其它状态的外观；单元测试 4 项 |
| 40 | Edge（新无头模式）里新页面的第一次指针锁定请求会被拒绝；页面没有处理这个被拒绝的 Promise | Windows 测试机 Edge E2E | 页面捕获拒绝，下一次点击再请求（和游戏里一样）；E2E 先 `bringToFront`，没锁定就再点一次（最多 5 次），断言不变。修复前 Edge 上机器测试第二项稳定失败，修复后 6/6 |
| 41 | 打开机器/箱子后看不到背包：背包画在机器界面下面（同一个竖长窗口，笔记本屏幕上被截掉），「背包 (E)」只是开关同一个窗口，只有关掉容器才看得到背包，没法从背包拿东西放进机器 | 用户反馈（第十轮） | 容器部分和独立的「背包」面板并排显示，宽度不够时才换行；布局只画原版 GUI 的容器部分；E2E 在 1280×720 下断言两部分同时完整可见且左右并排，并用点击把物品从背包放进箱子 |
| 42 | 「最近操作」把内部重同步显示成「任务#-999」，看起来像任务把物品扔出窗口 | 截图审查（第十轮） | 重同步（结束拖拽的无害请求，服务器拒绝后发回完整内容，不会丢物品）显示为「同步」 |
| 43 | E2E 熔炉测试偶发失败：模拟器 400ms 炼一个，8 个矿石在检查进度条之前就炼完了 | 沙箱 E2E（第十轮） | 改放 64 个矿石，断言不变 |
| 44 | 服务器切换游戏模式（`/gamemode`）后客户端仍以为是原来的模式：`game_state_change` 的 reason 在当前 minecraft-data 里是字符串 `'change_game_mode'`，代码判断数字 3 | E2E（第十一轮，创造模式应隐藏状态栏却没有） | 两种形式都接受，并推送玩家状态；模拟器改为按字符串发送 |
| 45 | 站着不动时水流到头部，气泡不显示：玩家状态只在移动/转向时推送 | E2E（第十一轮） | 物理 tick 里检查眼睛是否在水中，变化时推送 |
| 46 | 站在 mod 方块（BFR 熔炉）上走得很慢（用户报告） | 用户报告 + 真实 Forge | 旧规则下有名字的 mod 方块碰撞「未知」，物理每一刻都拒绝移动并清零速度。按用户选择改为默认实心整块，可按种类标记可穿过；真实 Forge 上复测速度正常 |
| 47 | 创造模式放物品后立刻判定会误判：服务器拒绝时先回拒绝确认、后发完整背包，只看确认时槽位还是旧内容 | 集成测试（第十二轮） | 等完整背包内容到达后再判断（`whenPlayerResynced`） |
| 48 | E2E 合成用例断言模拟器全局「被拒绝次数」为 0，被前面用例的计数影响 | 沙箱 E2E（第十二轮） | 改为比较本用例前后的差值 |

## 性能

**开发测试机参考数据（非目标硬件）**：主流独显开发机，Edge（ANGLE D3D11，真实 GPU），1920×1080 视口，默认设置，单实例连接真实 Forge 服务器：约 131 FPS，帧时间 p95 8.2 ms，184 draw call，37.8 万三角形，169 个区块网格，平均网格构建 9.3 ms（Worker），JS 堆 75 MB；浏览器↔后端 8 ms。该硬件明显强于目标，只能说明没有明显的性能缺陷，**不能作为 RTX2060 上 60 FPS 的验收**。

沙箱中只有 SwiftShader 软件渲染和 2 个 CPU 核心，任何 FPS 数字都不能代表 RTX2060 上的表现，所以**不给出性能结论**。已实现的性能相关机制：Worker 网格化、同时最多 3 个网格请求、可调视距、「流畅优先」默认（像素比 1）与「锁定画质」、卸载时释放几何体/材质、诊断面板区分网络 / 服务器确认 / 主线程 / GPU（估计值）、位置更新不重渲染背包。E2E 只验证了代表性场景确实被渲染（>10 个区块网格、>1000 个三角形）。

**待真机验收**：在目标电脑上打开「诊断」页，单实例、1080p、默认视距下观察 FPS 与帧时间。

## 如何复现

```
npm ci
npx playwright install chromium   # 首次
npm test
```


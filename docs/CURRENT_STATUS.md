# 当前项目状态

核对日期为 2026-12-09。阅读顺序建议为[项目导航](README.md)、本页、[架构说明](ARCHITECTURE.md)、[MCP 接入指南](MCP_GUIDE.md)和[最新验收记录](TEST_REPORT.md)。

## 功能范围

- Minecraft Java **1.20.1（协议 763）**支持原版（含 Spigot / Paper / Purpur / Fabric 等标准 763 端）和 Forge（FML3 握手与注册表同步），覆盖负 Y（`-64..319`）世界与 3D 渲染、扁平化方块/物品注册表、`stateId` + `changedSlots` 窗口事务、1.13+ `.json` 语言与 `data/*/recipes/*.json` 配方解析及内置 MCP；已通过本地 763 协议模拟器全套及隔离 JDK 17 官方 Vanilla 1.20.1 真服冒烟验证（Forge 1.20.1 / Paper / Spigot 等真服 JAR 尚待实机验证）。**1.12.2（协议 340，默认）**支持原版和 Forge，**1.7.10（协议 5）**支持 Forge。具体覆盖见[兼容性表](COMPATIBILITY.md)。
- 本机 Node 后端负责连接、物品事务和自动任务，最多 3 个实例。网页默认显示轻量控制台，3D 按需加载。关闭网页或退出 3D 时，已连接后端中的任务继续执行。后端重启会保守暂停未完成任务，恢复前需检查现场。
- 服务器插件的私有菜单适配已在 2026-11-18 撤下。原版布局和服务器通过标准容器协议或 Forge OpenGui 打开的通用槽位窗口仍可使用。
- 任务支持固定次数、条件和持续循环。「背包还能放多少指定物品」计入空格和可合并堆叠的剩余空间。「放入槽位」支持指定数量或该次开始时背包中匹配的全部物品。列表会把连续槽位压缩显示，例如「槽 0–53」。
- 背包和快捷栏对原版及可识别匠魂格式显示耐久，悬停查看剩余与上限。其他模组取决于可解析的物品数据。准星只显示方块名和注册名。

## 近期修复

| 领域 | 当前实现与复查入口 |
|---|---|
| 1.20.1 全面支持（协议 763 / 负 Y / FML3） | `src/shared/versions.ts` `VersionSpec` 新增 `isFlattened`、`defaultMinY`、`-64..319` 动态世界、`hasClickStateId`、`hasBlockActionSequence`、`hasMergedSpawnEntity`、`forgeHandshake` 等能力位；协议边界收敛于 `src/server/instance/proto1201.ts` 与 `src/server/forge/fml3.ts`（支持 `META-INF/mods.toml`），`src/server/world/{world,blocks}.ts`、`src/web/three/mesher.worker.ts`、`src/server/inventory/{slots,machines,inventory}.ts`、`src/server/resources/{importer,library,names}.ts` 全链路适配；MCP 与 `TaskRunner` 保持零版本硬编码。测试基础设施新增 `src/sim/server1201.ts`。 |
| 连接和高位物品 ID | FML 握手识别 JEID/REID，以及特定 1.7.10 ModularUI 版本的槽位格式。实际注册表与槽位编码共同决定物品名称和数量。见 `src/server/instance/instance.ts`、`item-slot-codecs.ts`、`proto1710.ts`。 |
| 背包同步 | 完整快照优先。连接加载时若出生超过 6 秒、周围 9 区块就绪且收到背包槽位增量，可以采用增量基线。未收到的槽位按初始空值处理，覆盖范围取决于收到的数据。拒绝和结果未知时走重同步与人工核对流程。 |
| 图片与资源 | PNG 导入处理有效结束标记后的尾部数据，已有资源缓存可重解析。本机三条植物魔法物品图标映射保存在资源库，按注册名、元数据和可用贴图匹配。大量资源导入依然采用批次应用。 |
| 流程与界面 | 持续循环按轮保存断点和进度，并清理较早轮次的检查点。刷石任务 16 验证了余一格容量时继续、装满 64 个才入库、入库后再收取。已修复长任务标题和大量槽位导致的横向溢出。新增第 4 套内置皮肤 `src/web/skins/white-lace.ts`（「白丝瓷梦」浅色主题，已在 `src/web/main.tsx` 注册）。 |
| MCP 与声明式 Mod 协同框架 | 内置同进程 MCP Server（Streamable HTTP `/api/mcp` + `scripts/mcp-stdio.mjs`），随协议下发协同 `instructions`，提供 **4 类只读 Resources 与 17 个 L1–L4 工具**，严格遵循三态控制权仲裁（`Human > TaskRunner > MCP`）。已构建声明式 Mod 适配层 `src/server/mods/`（覆盖 Mekanism / Thermal / IC2 / AE2 实时 ME 存储网格 / Botania / Thaumcraft 6 / Storage Drawers / Tinkers / 通用 NBT），新增 `mod_control` 与受控 `send_plugin_message`。2026-12-06 完成工程级实战升级：`batch_blocks` 上限扩至 **1024 格**（3D 手长球面协调、创造 3D 飞行 `flyGoto` 与 `move_to(land)` 自动着陆、生存自动垫脚手架与回收、铁栏杆等非完整方块免 `face` 叠放、铁砧/楼梯/熔炉等朝向方块幂等跳过、生存挖掘自动切快捷栏最快工具、快捷栏工具/扳手/食物保护）、流体桶 `use_block` 射线倒液/舀水与诚实回执、`use_item(lookAt)`、边缘悬空 A* 脱困、`operate_window(open)` 开窗即返槽位快照、`inspect_world` 大半径扫描（32 格）/批量检测（256 格）及植物魔法普通/浮空功能花双态译名解析。详见 [MCP 接入指南](MCP_GUIDE.md)。 |
| 性能、安全与持久化加固 | 落地异步原子 JSON 持久化（`src/server/store/atomic-json.ts` / `persist.ts`，异步写盘 + 同步代次 `renameSync` 防乱序覆盖）、`TaskRunner` 统一三态仲裁与发包前二次校验/原子记账、`Gateway` 服务端 `connId` 鉴权与 `hello.caps.binaryChunks` 协议协商及限流背压、PNG Adam7 解压字节上限、资源批次先落盘后删旧包与 `PackMeta` 冻结、Forge 多版本筛选与指纹缓存、3D 区块局部坐标与八邻 AO 标脏，新增 9 组性能与交叉审查专项回归测试。 |

## 默认运行入口

| 入口 | 说明 |
|---|---|
| 网页控制台 `127.0.0.1:25555` | 默认读取本地 `data/`（自动创建，`.gitignore` 已排除），同时在 `/api/mcp` 提供内置 Streamable HTTP MCP 端点。修改前端源码后请重新执行 `npm run build`。 |
| 无状态 MCP 桥接 `scripts/mcp-stdio.mjs` | 供仅支持 `stdio` 的 MCP 客户端接入，自动读取 `logs/backend.pid` 发现后端真实监听端口并支持空闲重连自愈。 |

## 后续关注

当前限制与排查要点见[未完成事项](OPEN_ISSUES.md)。2026-12-09 已完成跨模型交叉审查（43 项安全/正确性/性能优化修复）并通过全仓构建、80 文件 650 项单测、15 文件 86 项集成测试及 30/30 系统 Edge E2E；工程变更优先在模拟器或隔离真服验证，并分别记录构建、浏览器和真服的结果。

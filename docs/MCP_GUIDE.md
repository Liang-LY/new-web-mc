# Built-in MCP Server 接入与 Mod 协同指南

`new-web-mc` 内置与网页控制台同进程的 **Model Context Protocol (MCP)** 服务，让任意支持 MCP 的外部 AI 客户端（Claude Desktop、Cursor、Gemini CLI、Codex、Cherry Studio 等）都可以直接、可控地观察并与多版本原版或 Mod 服务器（Mekanism、AE2、Botania、Forestry、Thermal、IC2、Thaumcraft 6、Storage Drawers、Tinkers' Construct 等）协同游玩，同时人类始终在网页端拥有实时 3D/日志旁观、一键接管与紧急停止的最高控制权。

---

## 1. 架构与安全设计原则

### 1.1 三态抢占式控制权仲裁

系统严格遵守以下控制权优先级（高优先级随时打断低优先级）：

`Human (网页 control.claim / estop) > TaskRunner (小脑自动化) > MCP Direct Action (大脑直操)`

- **人类接管 / 全局急停**：触发 `control.claim` 或顶部「紧急停止 (`estop`)」时，后端立刻中止所有在飞 MCP 动作与自动任务，清空移动/输入状态（`autoInput = null`），并置位 MCP 写操作锁定。
- **锁定态行为**：锁定期间，所有 **L2/L3 写工具** 均被拒绝；**L1 只读感知**、`manage_task(action="status")`、`manage_target(action="list")`、`mod_control(action="list")` 与 `mc://*` Resources 仍可正常读取现场。
- **恢复控制**：普通「接管」在人类点击释放手动控制权后自动恢复 AI 写操作；若因触发顶部「紧急停止 (`estop`)」或在「AI / MCP」面板主动锁定，则需在释放手动控制权后点击「**解除锁定 (`mcp-unlock`)**」方可恢复 AI 写操作。
- **小脑占线互斥**：`TaskRunner` 正在执行任务（`isBusy()`）时，底层 L2 微操工具自动拒绝执行，AI 应通过 `manage_task`（暂停/取消/状态查询）进行协调，避免双头争抢输入。

### 1.2 三条核心工程原则

1. **版本能力位驱动（零版本硬编码）**：MCP 工具层不写 `mcVersion === ...` 分支，统一由 `src/shared/versions.ts` 的 `VersionSpec` 能力位（`isFlattened`、`defaultMinY`、`hasClickStateId`、`hasBlockActionSequence`、`hasOffhand`、`teInChunk` 等）驱动，透明适配 **1.20.1**（`-64..319` 负 Y、扁平化与 `stateId` 窗口）、**1.12.2** 与 **1.7.10**。
2. **声明式 Mod 适配层 + 通用回退**：核心动作引擎保持 Mod 无关；针对主流 Mod 的子碰撞箱、TileEntity 解码、私有频道 GUI/ME 存储网格与控制动作，统一收口在 `src/server/mods/` 可插拔适配器注册表，未适配 Mod 自动退回通用槽位 + 四级知识库。
3. **协议安全门控**：`send_plugin_message` 严格拦截所有系统保留频道（`MC|*`、`FML|*`、`REGISTER`、`UNREGISTER`、`FORGE`、`minecraft:*` 等），且全链路严禁输出任何登录密码、Cookie 或访问令牌。

---

## 2. 接入方式与客户端配置

先构建并启动 `new-web-mc` 后端（默认监听 `http://127.0.0.1:25555`）：

```powershell
npm run build
npm start
```

> **网页一键配置与实时观测**：打开左侧导航（或 3D 模式「更多」）中的「**AI / MCP**」面板，即可一键复制本机真实的 Streamable HTTP JSON、`stdio` 桥接 JSON、端点 URL 与实例开场指令，支持一键暂停/恢复 AI 写操作、切换 `allowResyncClick` 兼容开关、断开活跃会话，并实时查看每次工具调用的参数与结果。

### 方式 A：Streamable HTTP（推荐，支持原生 HTTP 的 MCP 客户端）

- 端点 URL：`http://127.0.0.1:25555/api/mcp`（自定义 `MC_PORT` 时替换为实际端口）
- 本机回环访问默认免令牌，复用 `src/server/gateway/security.ts` 的 `Host` / `Origin` DNS-rebinding 防护。
- 若开启远程访问（`MC_BIND=0.0.0.0` + ≥16 位 `MC_ACCESS_TOKEN`），客户端请求头须附带：
  ```http
  Authorization: Bearer <MC_ACCESS_TOKEN>
  ```

通用 JSON 配置示例：
```json
{
  "mcpServers": {
    "new-web-mc": {
      "type": "http",
      "url": "http://127.0.0.1:25555/api/mcp"
    }
  }
}
```

### 方式 B：极薄无状态 `stdio` 桥接（Claude Desktop / Cursor / CLI 客户端）

仓库内置无状态转发脚本 `scripts/mcp-stdio.mjs`：
- 自动按脚本所在仓库 `../logs/backend.pid`（支持 `MC_LOG_DIR` 覆盖，非仓库工作目录启动也可命中）发现当前真实监听端口；
- 支持通过 `MC_MCP_URL` 显式覆盖端点 URL；
- 若配置 `MC_ACCESS_TOKEN`，自动作为 `Authorization: Bearer` 转发；
- 遇到 5 分钟空闲会话回收（HTTP 404）或后端重启换端口时，自动重读 `backend.pid` 并静默重放握手自愈会话；
- 断开标准输入时自动发送 `DELETE` 关闭远程 MCP 会话。

配置示例（将路径替换为本机仓库绝对路径）：
```json
{
  "mcpServers": {
    "new-web-mc": {
      "command": "node",
      "args": ["/path/to/new-web-mc/scripts/mcp-stdio.mjs"],
      "env": {
        "MC_LOG_DIR": "/path/to/new-web-mc/logs"
      }
    }
  }
}
```

---

## 3. MCP 协议面一览（4 类 Resources + 17 个 Tools）

> 说明：内置 MCP Server 随 `InitializeResult.instructions` 自动向客户端下发协同指南；`McpHttpHandler` 默认清理超过 **5 分钟**空闲且上限为 **16 个**的旧会话。

### 3.1 只读 Resources

| URI | 说明 |
|---|---|
| `mc://instances` | 列出所有实例摘要、连接状态、`VersionSpec` 能力位与 MCP 控制权状态 |
| `mc://instance/{instanceId}/targets` | 实例绑定的容器/机器/坐标/区域 `Target`、槽位说明及保护标志 |
| `mc://instance/{instanceId}/knowledge` | 知识库条目（含 `effectiveProvenance`、`modListHash` 过期判定）与静态配方线索 |
| `mc://instance/{instanceId}/tasks` | 已保存自动化任务列表与当前 `TaskRunner` 运行状态 |

### 3.2 MCP Tools（L1 – L4，共 17 个）

| 层级 | 工具名 | 权限 | 用途与关键机制 |
|---|---|---|---|
| L1 | `observe_snapshot` | 只读 | 可省略 `instanceId` 自动发现并定位唯一就绪实例（多实例时返回实例清单）；返回坐标/血量/饥饿度、控制权锁、任务运行态、四维背包（含物品 NBT 与植物魔法花名解析）、附近实体及聊天/ActionBar |
| L1 | `inspect_world` | 只读 | `scan`（支持 `pos`/`center`、最大 `radius=32`；传 `blocks:["mod:block"]` 或 `hasTileEntity:true` 时直接返回匹配坐标列表 `matches[]`）、`surface`（地表 `groundY`/`standY` 与平坦地基 `flatSpots`）、`raycast`（视线命中）、`block`（单点或最多 **256 格** `positions[]`；`>4` 格默认折叠 `subBoxes` 仅留 `hasSubBoxes` 标记，可传 `includeSubBoxes:true` 展开，返回 `modState` / TileEntity NBT / 知识库匹配） |
| L1 | `inspect_window` | 只读 | 查看当前容器或玩家背包、GUI 布局、动态定位的 `playerSlotRange`、`modUi` / `meGrid`（AE2 实时存储网格）、`learnedSlotRoles` 与 `modChannelWarning`；容器打开时自动省略重复的顶层 `playerInventoryNonEmpty`，超长私有频道 `hex` 默认截断（传 `includeRawHex:true` 展开完整原始报文），支持 `expandSlot` 展开单槽深层 NBT |
| L1 | `search_catalog` | 只读 | 跨 Forge 注册表（含旧版 meta 变体）、已观测物品、导入的 `.lang`/`.json` 本地化词典、实例知识库与静态配方线索统一检索 |
| L2 | `move_to` | 写入 | 物理引擎 + A* 寻路（自动避开未加载区块、未知碰撞块、岩浆、炼药锅/漏斗空腔陷阱；边缘悬空 AABB 自动退步脱困；创造/可飞行模式遇高空目标自动切换 3D 飞行 `flyGoto`；默认 `land:true` 到达地面或半砖上方后自动着陆，传 `land:false` 保持悬停） |
| L2 | `interact_world` | 写入 | 支持 `use_block`、`tap_block`、`place_block`、`dig_block`、`use_item`、`eat`、`swap_offhand`、`use_entity`、`attack_entity`。核心增强：`subPart` 多臂管道自动无遮挡瞄准与绕位；`lookAt` 自动换算视角；流体桶 `use_block` 自动对齐面中心补发原版射线倒液/直接舀水、排除炼药锅与含水方块防误泼并返回 `adjacentBlockNow` 与诚实 `ok:false` 提示；生存 `dig_block` 未指定工具时自动切换快捷栏最快工具 |
| L2 | `batch_blocks` | 写入 | 单次互斥动作内执行最多 **1024 格** `place`/`dig`：内置全立体手长球面动态协调（站在原地放完多层可达方块再就近移动，消除左右折返与逐层绕圈）、铁栏杆/墙柱等非完整方块免 `face` 自动叠放、铁砧/楼梯/熔炉/漏斗/箱子/原木/半砖等朝向方块幂等跳过（另支持 `ignoreMeta`）、顶层默认 `hotbarSlot` 与去重 `overwrittenHotbarSlots`、快捷栏工具/扳手/食物防挤占保护、生存挖掘自动切最快工具、创造自动 3D 飞行、生存高处自动垫脚手架并自上而下回收，以及 `collectDrops` 自动捡掉落物 |
| L2 | `drop_items` | 写入 | 面向植物魔法（魔力池/花药台/符文祭坛）与神秘坩埚等非 GUI 仪式：自动居中整数坐标 `aimAt`、数值求解原版重力抛物线俯仰角（兼容盆壁跨越与屋顶净空）、强制水平距离 ≥ 1.6 格防自吸回、护甲与 NBT 防误丢护栏，返回两阶段命运回执 |
| L2 | `operate_window` | 写入 | `open`（支持 `autoMove`，**开窗直接返回** `playerSlotRange`、`containerNonEmpty` 与 `playerNonEmpty` 省去二次查询）、`close`、`close_backpack`、`click`（`mode=0/1` 及精确 `splitCount`）、`transfer_items`（真实差值核对、`role` 筛选与 `useShiftClick`）、`button`、`rename`、`hold_hotbar`、`creative_set` 与 `preview_craft(times, take)` |
| L2 | `send_chat` | 写入 | 复用反刷屏限流发送聊天消息或游戏指令 |
| L2 | `send_plugin_message` | 写入 | 向服务端非系统插件/Mod 频道发送真实 `custom_payload` 数据包（支持 `dataHex`、`dataBase64` 或结构化大端 `fields`）并捕获回包回执；严格禁止系统保留频道 |
| L2 | `mod_control` | 控制/只读 | 基于 `src/server/mods/` 声明式 Mod 适配框架查询可用控制项（`action:"list"`，只读）或执行结构化控制（`action:"exec"`），覆盖 Mekanism（红石/侧边配置/能量/气体/储罐）、Thermal、IC2、AE2（`me_click` 实时存取 ME 网格）、Botania、Thaumcraft 6、Storage Drawers 与 Tinkers' Construct |
| L3 | `run_task_plan` | 写入 | 提交已保存 `taskId` 或结构化 `Task` 树给 `TaskRunner` 小脑执行，支持 `te_nbt`/`ground_item` 条件与同步等待 |
| L3 | `manage_task` | 控制/只读 | 暂停 (`pause`)、继续 (`resume`)、单步 (`step`)、取消 (`cancel`)、队列管理与只读查询 (`status`) |
| L3 | `manage_target` | 控制/只读 | 读取 (`list`)、创建/更新 (`upsert`) 或删除 (`delete`) 作业目标 `Target`，将新发现的 Mod 容器/机器交由 `TaskRunner` 长期自动化 |
| L4 | `annotate_knowledge` | 写入 | 写入目标备注（`target_note`）、方块碰撞覆盖（`collision`）或假设笔记（`hypothesis`）；不可覆盖 `user`/`verified`，严禁写入数字 ID |
| L4 | `request_human_help` | 协同 | 在 Web 控制台弹出协助请求卡片（`private_gui`/`confirm_action`/`blocked`/`question`），支持 `waitMs` 同步等待人类回应 |

---

## 4. 防污染知识库与 Mod 服实战要点

### 4.1 四级来源隔离与自动签发

知识库持久化于 `${dataDir}/knowledge.json`，主键固定使用注册名组合 `(reg, meta, teId, windowType, containerSlots)`，并记录 `modListHash`：

`user（人类最高权威，MCP 只读） > verified（仅内核/引擎签发） > static_hint（静态配方线索） > ai_hypothesis（AI 假设，MCP 可写） > invalidated（连续失败作废）`

- **静态配方线索来源**：导入资源包/Mod JAR 中的 1.12 配方 JSON（`assets/<domain>/recipes/*.json`）、1.13+ 配方 JSON（`data/<ns>/recipes/*.json`）以及 `${dataDir}/knowledge-imports/` 下的 JSON / `.zs` 导出文件（纯只读文本提取，不执行脚本）。
- **引擎自动验证**：`preview_craft` 命中结果槽或 `TaskRunner.produce()` 连续 2 次干净完成时自动晋升为 `verified`。

### 4.2 常见问题处理

- **拒绝 `-999` 重同步点击的 Mod 服**：在网页「**AI / MCP**」面板关闭该实例的「允许 `-999` 容器点击重同步」（`allowResyncClick: false`），`operate_window` 会自动降级为安全的关窗重开同步。
- **AE2 无线/有线存储网络**：优先通过 `inspect_window` 查看 `open.meGrid` 并调用 `mod_control(control:"me_click")` 存取；若需长期挂机自动入库，在网络上挂一个 **ME 接口（ME Interface）**或 **输入总线（Import Bus）**并交给 `TaskRunner` 或自动化产线直连。
- **非 GUI 仪式（植物魔法魔力池/花药台、神秘坩埚）**：保持水平距离 ≥ 1.6 格，用 `drop_items(..., aimAt, watchCoords:[目标坐标])` 投掷并观察回执。

---

## 5. 外部 AI 直连 MCP 的实战效果与推荐提示词

### 5.1 外部 AI 直连能达到什么效果？

所有底层硬能力（3D 球面批量建造、飞行与自动着陆、生存脚手架、快捷栏工具保护、水桶射线倒舀水、生存自动切最快挖掘工具、容器开窗快照、8 大常用 Mod 声明式适配 + 通用 NBT 回退与安全护栏）**全部固化在 MCP 服务端内部**，且连接握手时会通过 `InitializeResult.instructions` 自动下发操作要领。因此，**任何支持标准 MCP 工具调用的外部 AI 都能直接获得相同的底层执行能力**。

但实际完成大型工程（如千格建筑或生存全自动多 Mod 产线）的效果差异，主要取决于以下 3 点：
1. **模型自身的规划与空间推理能力**：强推理模型（如 Claude Sonnet/Opus、Gemini Pro、GPT-5/o3 等）在 3D 坐标规划、多 Mod 联动排线、报错自恢复上表现明显优于轻量模型；
2. **宿主客户端的上下文容量与多轮自主执行能力**：能否连续自主执行 20–50 轮工具调用而不中途停顿，以及上下文窗口是否足够容纳建筑蓝图与背包/世界反馈；
3. **是否给外部 AI 附带一份简明角色约束（System Prompt）**：明确“禁止使用作弊指令 / 必须串行写操作 / 优先用 `batch_blocks` 与 `inspect_world` 核验现场”等纪律，可避免模型陷入逐格低效操作或编造坐标。

### 5.2 可直接复制给外部 AI 的推荐系统提示词

把下面这段提示词放到 Claude Desktop Project、Cursor Rules、Cherry Studio 或任意 MCP 客户端的系统指令中，即可让外部 AI 获得接近本仓库工程代理的表现：

```text
你正在通过 new-web-mc MCP 协同操控一台真实 Minecraft 客户端。请严格遵守以下工程规范：
1. 开局先调用 mc://instances 或 observe_snapshot 确认 instanceId、当前坐标、游戏模式（生存/创造）、背包物品与控制权锁状态。
2. 严禁并发调用任何写操作工具（move_to、interact_world、batch_blocks、drop_items、operate_window、mod_control(exec)、send_chat、run_task_plan）；每次必须等上一个写工具返回后再发起下一个。
3. 勘察与验收优先用只读工具：找大范围方块或机器用 inspect_world(mode:"scan", radius:24..32, blocks:[...]) 直接拿坐标 matches[]；查细节用 inspect_world(mode:"block", positions:[...])；查未知模组物品名与 meta 用 search_catalog。
4. 建造/拆除尽量合并为大批量 batch_blocks（单次最多 1024 格，键名必须是 actions[] 与 itemReg），让服务端自动完成 3D 手长球面排序、寻路、飞行/脚手架与工具切换；避免用 interact_world 一格一格堆砌。
5. 开箱/开机器直接用 operate_window(action:"open", pos, autoMove:true)，返回值已包含 playerSlotRange、containerNonEmpty 与 playerNonEmpty，按实际返回的槽位索引操作，切勿猜测槽位号。
6. 若用户要求纯生存施工，严禁通过 send_chat 发送 /give、/setblock、/fill、/tp 等作弊指令；每完成一个阶段用 inspect_world 或 observe_snapshot 核对真实世界状态，不凭空假设成功。
```

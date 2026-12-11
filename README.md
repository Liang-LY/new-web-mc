# new-web-mc

Minecraft Java **1.20.1 / 1.12.2 / Forge 1.7.10** 网页控制台：本机 Node 后端负责游戏连接与自动任务，网页负责聊天、背包和任务管理，3D 画面按需打开。
自动化优先，随时可以一键人工接管。

维护入口为[当前状态](docs/CURRENT_STATUS.md)、[文档导航](docs/README.md)和[架构说明](docs/ARCHITECTURE.md)。

目前网页可选 **1.20.1（原版 / Spigot / Paper / Purpur / Fabric 等标准 763 端，或 Forge FML3，协议 763）**、**1.12.2（原版或 Forge，协议 340，默认）** 和 **1.7.10（Forge，协议 5）**。隔离 Forge 1.12.2 环境已验收 19 种任务步骤，并验证持续刷石、满包入库和入库后续刷；1.20.1 已通过本地 763 协议模拟器全套（含 Forge FML3）及隔离 JDK 17 官方 Vanilla 1.20.1 真服冒烟验证。各版本与功能的已验收范围见[兼容性表](docs/COMPATIBILITY.md)和[测试报告](docs/TEST_REPORT.md)。

## 环境要求

- **源码运行/制作发布包需要 Node.js ≥ 22.12**。`minecraft-protocol@1.68` 要求 Node ≥ 22，Node 20 无法运行；**Windows x64 公开 ZIP 已自带 Node，不要求接收者安装**。
- 浏览器可使用近期版本的 Chrome、Edge 或 Firefox，3D 需要 WebGL2。
- 网页客户端只需要 Node.js 和浏览器。单独运行本机 Forge 测试服才需要兼容的 Java。

## 命令

| 目的 | 命令 |
|---|---|
| 安装依赖（按 lockfile 精确版本） | `npm ci` |
| 构建前端 + 类型检查 | `npm run build` |
| 启动后端（同时提供构建好的前端） | `npm start` → 打开 `http://127.0.0.1:25555` |
| 制作独立运行 ZIP（Windows x64） | `npm run package:public`（产物输出至 `public-release/`；首次若需内置原版贴图可先运行下方脚本或设 `PACKAGE_NO_VANILLA=1`） |
| 停止后端（只结束本项目记录在 `logs/backend.pid` 里的进程，先核对命令行） | `npm run stop` |
| 启动本地协议模拟器（测试用，可选） | `npm run sim -- --port 25599 --control 25598 --forge` |
| 开发模式（热更新） | `npm run dev:server` + `npm run dev:web`（Vite 代理 `/api` `/ws` 到 25555，可用 `MC_BACKEND` 覆盖） |
| 类型检查 | `npm run typecheck` |
| 全部测试（单元 + 集成 + 浏览器 E2E） | `npm test` |
| 仅单元 / 集成 / E2E | `npm run test:unit` / `npm run test:integration` / `npm run test:e2e` |

首次运行 E2E 需要安装 Playwright 浏览器：`npx playwright install chromium`。
使用系统 Edge 的 PowerShell 示例为 `$env:PW_CHANNEL='msedge'`，再执行测试命令。报告见 `test-results/vitest-report.json`、`test-results/e2e-report.json` 或 `test-results/e2e-report-msedge.json`。

在 Windows 上：在项目目录打开 PowerShell，执行上面的命令即可（Ctrl+C 也能停止前台运行的后端）。

## 配置

复制 `.env.example` 为 `.env`（不要提交）。要点：

- 默认只监听 `127.0.0.1`，无需令牌；默认端口 `25555`（`MC_PORT`），被占用时依次尝试后续端口（最多 10 次）。
- 局域网 / VPN 访问：`MC_BIND=0.0.0.0` **且**设置 ≥16 位 `MC_ACCESS_TOKEN`，否则后端拒绝启动。浏览器首次访问会显示登录页，令牌换成 HttpOnly + SameSite=Strict 会话 Cookie。HTTP 与 WebSocket 都受保护。
- 前端只用相对路径（`/api`、`/ws`），换机器/反向代理不需要改代码。
- 资源导入只允许读取 `MC_RESOURCE_ROOTS` 列出的目录，或通过浏览器上传的 zip/jar。
- Forge 默认根据服务器拒绝原因调整握手中上报的 mod 版本并自动重试（不修改 jar）；`MC_ADOPT_MOD_VERSIONS=off` 可关闭。版本字符串对齐不代表真实 mod 实现兼容。扫描缓存默认 900 秒，`MC_MOD_SCAN_CACHE_SEC=0` 可禁用。
- 详见 [docs/SECURITY.md](docs/SECURITY.md)。

## 快速上手（用模拟器）

1. `npm run sim -- --port 25599 --control 25598 --forge`（另一个终端）
2. 执行 `npm run build`，成功后执行 `npm start`，浏览器打开 [本机网页](http://127.0.0.1:25555/)。
3. 顶栏「＋ 实例」填写主机 `127.0.0.1`、端口 `25599`、测试用户名（例如 `LocalBot`），选择 `forge`、勾选「模拟器」后保存。
4. 点「连接」→ 状态依次为 连接中 / 握手中 / 加载世界 / 可操作。
5. 「更多 → 作业区」：给目标起名、选类型 →「在 3D 中选择」→ 点方块 →「保存目标」。需要换角度时可切到自由相机。（模拟器布局：原料箱 (3,6,0)、熔炉 (3,6,3)、输出箱 (3,6,-3)。）
6. 「任务」页：新建 → 添加「机器生产（配方）」和「放入槽位」步骤 → 保存 → 开始（先确认授权范围）。
7. 可以返回控制台或关闭网页，后端会继续运行。手动「接管」会暂停任务；释放后需由你点击继续，程序会先重新核对。

完整的操作路径和每个界面的说明见 [docs/USER_GUIDE.md](docs/USER_GUIDE.md)。

## MCP 协议接入（外部 AI 协同游玩）

后端内置同进程 **MCP (Model Context Protocol)** 服务，与网页控制台共享物理、寻路、库存状态机与三态控制权仲裁（`人类接管/急停 > TaskRunner > MCP 直操`）：
- **Streamable HTTP**：`http://127.0.0.1:25555/api/mcp`（复用 `Gateway` 安全认证，远程部署支持 `Bearer <MC_ACCESS_TOKEN>`）
- **`stdio` 无状态桥接**：`node scripts/mcp-stdio.mjs`（自动读取 `logs/backend.pid` 发现真实端口）
- **核心协同能力**：
  - **多版本能力位驱动**：统一由 `src/shared/versions.ts` `VersionSpec` 驱动，透明支持 **1.20.1**（负 Y `-64..319`、扁平化方块/物品/TE 与 `stateId` 窗口）、**1.12.2** 与 **1.7.10**；
  - **声明式 Mod 适配层（`src/server/mods/`）**：提供 `mod_control`（Mekanism / Thermal / IC2 / AE2 实时 ME 网格 / Botania / Thaumcraft 6 / Storage Drawers / Tinkers / 通用 NBT）与受控 `send_plugin_message`，配合 `subPart` 多臂管道精确瞄准与植物魔法普通/浮空功能花译名解析；
  - **工程级建造与生存体验**：`batch_blocks` 单次最高 **1024 格**（内置 3D 手长球面动态协调、创造 3D 飞行 `flyGoto` 与 `move_to(land)` 自动着陆、生存自动垫脚手架与回收、铁栏杆/墙柱等非完整方块免 `face` 叠放、铁砧/楼梯/熔炉等朝向方块幂等跳过、生存挖掘自动切快捷栏最快工具、工具/扳手/食物快捷栏防挤占保护）；
  - **高可靠性交互与精简观测**：流体桶 `use_block` 自动对齐面射线倒液/舀水与诚实回执、`use_item(lookAt)` 自动视角、`operate_window(open)` 开窗即返槽位快照、`inspect_world`（`scan` 最大半径 32、`block` 最多 256 坐标）、四级防污染知识库（`user > verified > static_hint > ai_hypothesis`）与网页「AI / MCP」一键复制配置和实时动作流面板。

配置示例、4 类 Resources / 17 个 Tools 完整说明及外部 AI 接入提示词模板见 [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md)。


## 文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 分层、单一权威、消息协议、实例隔离
- [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md) — MCP 服务接入、Mod 协同工作流与安全仲裁
- [docs/USER_GUIDE.md](docs/USER_GUIDE.md) — 操作路径、状态含义、任务语义
- [docs/SECURITY.md](docs/SECURITY.md) — 部署与访问控制
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — 兼容性表（按证据等级）
- [docs/TEST_REPORT.md](docs/TEST_REPORT.md) — 测试报告（模拟器 / 静态 / 待验收 分开列）
- [docs/OPEN_ISSUES.md](docs/OPEN_ISSUES.md) — 未完成事项（按优先级）
- [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) — 依赖与许可证

## 可选：本地生成原版材质与中文语言包

为遵守 Mojang Studios 游戏资源版权约定，公开源码仓库**不直接分发**原版材质与语言提取包（`builtin/vanilla/*.json.gz`）。
- 无材质包时，3D 视图默认使用程序化几何细节纹理与回退配色，所有协议、自动化任务与 MCP 功能均可直接运行；
- 如需在本地启用 1.7.10 / 1.12.2 原版方块贴图与中文译名，可在安装依赖后执行以下命令从 Mojang 官方服务器自动下载并生成到本机 `builtin/vanilla/`（已被 `.gitignore` 忽略，不会误提交）：

```powershell
npx tsx scripts/build-vanilla-builtin.ts
```

也可以在网页控制台「**更多 → 设置与资源**」中随时上传自己本地的客户端 JAR、Mod JAR 或材质包 ZIP。

## 许可证与免责声明

- 本项目原创源码采用 **GNU Affero General Public License v3.0**（[`LICENSE`](LICENSE) / `AGPL-3.0-only`）开源：任何修改版本在分发或通过网络对外提供 Web / MCP 服务时，均须按 AGPL-3.0 公开对应完整源码。第三方开源依赖许可证详见 [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md)。
- **NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.**（本项目非 Minecraft 官方产品，未获 Mojang 或 Microsoft 批准或关联。）

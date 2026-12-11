# 文档与项目导航

## 核心文档（推荐入口）

| 目的 | 文档 |
|---|---|
| 项目介绍、安装与常用命令 | [根目录 README](../README.md) |
| 当前进展、功能范围与运行入口 | [CURRENT_STATUS](CURRENT_STATUS.md) |
| MCP 服务接入、17 个工具与外部 AI 协同指南 | [MCP_GUIDE](MCP_GUIDE.md) |
| 网页控制台操作路径与任务使用 | [USER_GUIDE](USER_GUIDE.md) |
| 系统分层、协议边界与单一权威模型 | [ARCHITECTURE](ARCHITECTURE.md) |
| 代码目录拆分与维护约定 | [CODE_ORGANIZATION](CODE_ORGANIZATION.md) |
| 部署、访问令牌与安全边界 | [SECURITY](SECURITY.md) |
| 多版本与 Mod 兼容范围（按证据等级） | [COMPATIBILITY](COMPATIBILITY.md) |
| 单元/集成/E2E/真服测试与验收记录 | [TEST_REPORT](TEST_REPORT.md) |
| 未完成事项与已知边界 | [OPEN_ISSUES](OPEN_ISSUES.md) |
| 开源许可证与第三方依赖 | [THIRD_PARTY](THIRD_PARTY.md) |

## 目录职责

| 路径 | 内容与维护方式 |
|---|---|
| `src/server/` | 网关、游戏连接（`instance/`）、Forge 握手（`forge/`）、世界与物理（`world/`、`physics/`）、库存（`inventory/`）、资源（`resources/`）、任务（`tasks/`）与持久化（`store/`） |
| `src/server/mcp/` | 内置 MCP Server（Streamable HTTP 端点、17 个工具、4 类只读资源、回执捕获与四级知识库） |
| `src/server/mods/` | 声明式 Mod 适配框架（Mekanism / Thermal / IC2 / AE2 / Botania / Thaumcraft 6 / Storage Drawers / Tinkers / 通用 NBT） |
| `src/web/` | React 界面、Three.js 世界渲染（按需加载、4 套内置主题皮肤）与浏览器状态 |
| `src/shared/` | 前后端共用 zod schema、版本能力位表 `versions.ts`、消息协议与任务模型 |
| `src/sim/` | 仅供测试的 1.12.2（`server.ts`）与 1.20.1（`server1201.ts`）协议模拟器 |
| `tests/unit/`、`tests/integration/`、`tests/e2e/` | 单元测试、本机集成测试、Playwright 浏览器回归 |
| `scripts/` | `mcp-stdio.mjs` 无状态桥接、本地原版资源生成脚本（`build-vanilla-builtin.ts`）与 Windows 发布打包工具 |
| `builtin/vanilla/` | 本地生成的原版资源子集存放目录（公开仓库不含 `.json.gz` 素材文件，详见 [builtin/vanilla/README.md](../builtin/vanilla/README.md)） |
| `data/`、`.env` | 本地运行配置与持久化数据，可能含账号信息（`.gitignore` 已排除，切勿提交） |
| `logs/`、`test-results/` | 运行日志与测试产物（不提交） |
| `dist/`、`node_modules/` | 构建产物与依赖，可按命令重新生成 |

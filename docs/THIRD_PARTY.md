# 开源许可证与第三方依赖

## 项目源码许可证（AGPL-3.0-only）

`new-web-mc` 原创源码采用 **GNU Affero General Public License v3.0**（根目录 [`LICENSE`](../LICENSE)，SPDX: `AGPL-3.0-only`）发布。
任何人在分发本软件或其修改版本，或将修改后的版本部署于服务器并通过网络向他人提供 Web 控制台 / MCP 服务时，均须遵守 AGPL-3.0 条款公开完整对应源代码。

公开源码仓库不包含任何 Minecraft 官方客户端材质、模型或音频资源（`builtin/vanilla/*.json.gz` 已排除，用户可在本地自行运行 `npx tsx scripts/build-vanilla-builtin.ts` 从官方渠道生成或通过网页导入自有资源包）。

> NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.

---

所有依赖通过 `package-lock.json` 精确锁定（`npm ci` 安装）。没有复制 Minecraft-Console-Client（MCC）或其他第三方项目的代码；
FML 握手适配器、物品事务、物理、寻路、任务执行器、模拟器均为本项目自行实现。没有打包任何 Minecraft 材质或资源（无资源时使用回退颜色，资源只能由用户自行导入）。

## 直接依赖

| 包 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| minecraft-protocol | 1.68.0 | BSD-3-Clause | 1.12.2 协议编解码、连接（客户端；模拟器也用它的 createServer） |
| minecraft-data | 3.117.0 | MIT | 协议/方块/物品数据 |
| prismarine-chunk | 1.41.0 | MIT | 区块数据解析 |
| zod | 3.25.76 | MIT | 前后端消息与任务 schema 校验 |
| ws | 8.21.3 | MIT | WebSocket 服务端 |
| yauzl | 3.4.0 | MIT | 只读解析 zip/jar（资源导入） |
| pngjs | 7.0.0 | MIT | 材质图片取色 |
| tsx | 4.20.6 | MIT | 在源码目录直接运行 TypeScript 后端（发布包用打包后的 JS，仍随生产依赖安装） |
| prismarine-auth | 3.1.1 | MIT | 微软设备码认证与令牌缓存/刷新 |
| react / react-dom | 19.1.1 | MIT | 前端 |
| three | 0.180.0 | MIT | 3D 渲染 |
| zustand | 5.0.8 | MIT | 前端状态 |
| vite / @vitejs/plugin-react | 6.3.6 / 4.7.0 | MIT | 构建（开发依赖） |
| typescript | 5.9.3 | Apache-2.0 | 类型检查（开发依赖） |
| vitest | 3.2.4 | MIT | 单元/集成测试（开发依赖） |
| @playwright/test | 1.55.0 | Apache-2.0 | 浏览器 E2E（开发依赖） |
| esbuild | 0.25.12 | MIT | 构建对外包时将自有 TypeScript 后端打成单文件（开发依赖） |
| javascript-obfuscator | 4.1.1 | BSD-2-Clause | 构建对外包时混淆自有后端和网页 chunk（开发依赖，**不随发布包安装**） |

## 对外发布包与依赖许可证

`npm run package:public` 的 Windows x64 ZIP 包含用户电脑本机 Node 24.16.0 的 `node.exe`（其官方完整版 LICENSE 放在 ZIP 的 `licenses/Node-LICENSE`）、锁定的 90 个生产 npm 包、许可证清单 `licenses/DEPENDENCIES.txt` 和各依赖的原有 LICENSE 文件。部分 npm 包**未在 tarball 提供独立 LICENSE 文件**：MIT 包提供附作者清单的通用 MIT 许可文本；`railroad-diagrams@1.0.0` 的 npm 元数据/README 均声明 CC0-1.0；`vec3@0.1.10` 声明旧式 `BSD` 但未明确 2/3 条款，附保守的 BSD 3-Clause 文本及说明。需要更严格的法律审查时，请向上游确认其具体条款。开源依赖可查看源码，不属于本项目自有源码。发行包不含 Minecraft 游戏资源、mod 或 Forge 服。

## 传递依赖许可证统计（更新后的 package-lock.json，含仅构建时依赖）

MIT 304、Apache-2.0 11、ISC 10、BSD-3-Clause 10、BSD-2-Clause 10、BSD 1、CC0-1.0 1、CC-BY-4.0 1（caniuse-lite 数据，仅构建期）、0BSD 1、未注明 1。未见 GPL/AGPL 类许可证；用于发行的运行时清单以每次构建生成的 `licenses/DEPENDENCIES.txt` 为准。

## 已知告警

2026-09-27 的 `npm audit --omit=dev` 结果：**5 条 moderate，0 条 high/critical**，均指向同一个 `uuid` 缓冲区边界问题及传递链。现在已支持在线认证，不能再标成「只用离线认证」。详情见 `docs/SECURITY.md`；不强制降级 minecraft-protocol 来消除审计文字。

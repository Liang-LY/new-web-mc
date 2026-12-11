# 代码结构整理（2026-10-31）

本轮保留原有游戏协议与任务行为，按职责抽取独立模块，并让两个 JSON 存储共用原子写入。子代理使用 GPT-6 Luna。

| 模块 | 职责 | 兼容处理 |
|---|---|---|
| `src/server/gateway/security.ts` | 请求认证、Host 与 Origin 校验 | Gateway 原公开方法仍保留，策略不变 |
| `src/server/gateway/static.ts` | 登录页与构建后的 SPA 文件响应 | 路由顺序、响应头与缺少构建时的响应不变 |
| `src/server/tasks/conditions.ts` | 任务条件评估、比较、时间窗口 | runner 继续导出 wallMinutes / inWindow；开容器等动作由 runner 提供回调 |
| `src/server/instance/actions.ts` | ActionError 与可中止延时 | instance 继续导出同一错误类与 sleep，保持 instanceof 一致 |
| `src/server/instance/protocol-values.ts` | 协议角度和世界时间转换 | instance 继续导出 timeOfDay |
| `src/server/store/atomic-json.ts` | 写临时文件、flush、rename 替换、清理残留 | JsonStore 与 mod 版本覆盖共用，保留各自 JSON 格式 |

## 持久化改进

mod 版本覆盖文件原来直接覆盖目标 JSON，现改用原子替换。写入或重命名失败时保留原文件，错误仍抛给调用方。损坏文件读取后退回空表的既有行为没有改动；这部分仍与 JsonStore 的损坏隔离策略不同。

新增 `tests/unit/atomic-json.test.ts` 验证替换失败保留旧值、之后可重试、mod 覆盖文件不被截断，以及序列化失败不破坏原文件。

## 维护约定

新条件逻辑优先放进 conditions，外部动作由 runner 负责；协议值转换放在 protocol-values；通用 JSON 持久化使用统一写入函数。不要仅为缩短文件将状态机分散到依赖大范围内部状态的模块。

本轮没有移动前端、游戏资源、数据或真服目录。改前五个原文件的本地快照位于 `backups/code-organization-20261031/`。原有大文件仍承担连接、路由与任务编排职责，本轮没有尝试重写这些状态机。

## 验证结果

- `npm run typecheck`：通过。
- `npm run build`：通过，已更新 `dist/`，没有重启正在使用的后端。
- `npx vitest run`：54 文件、397 项全部通过，包含单元与本机隔离集成测试；其中新增 3 项原子写入失败场景测试。运行约 304 秒，报告为 `test-results/vitest-report.json`。
- 完成拆分后的只读复核，未发现导出断裂或运行时循环依赖。
- 未运行浏览器 E2E，也未连接真实游戏服务器。

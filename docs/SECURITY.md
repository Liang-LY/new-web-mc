# 部署与安全

## 默认：仅本机

`MC_BIND=127.0.0.1`（默认），不需要令牌。此模式下：
- 只接受来自回环地址的连接；
- **Host 头必须是本机名**（`127.0.0.1` / `localhost` / `[::1]`），否则返回 421 —— 防 DNS 重绑定（恶意网页把自己的域名解析到 127.0.0.1 的攻击）；
- WebSocket 与所有非 GET 的 HTTP 请求都要求 Origin 与本服务同源（或在 `MC_ALLOWED_ORIGINS` 中），否则 401/403 —— 防跨站请求。

## 局域网 / VPN 访问

```
MC_BIND=0.0.0.0            # 或具体网卡地址 / VPN 地址
MC_ACCESS_TOKEN=至少16位的随机字符串
MC_ALLOWED_ORIGINS=         # 若通过反向代理用别的域名/端口访问，在这里列出完整 Origin
```
- 没有设置足够长的令牌时后端**拒绝启动**。
- 浏览器首次访问看到登录页；令牌换成 `mcsess` 会话 Cookie（HttpOnly、SameSite=Strict、30 天），Cookie 中不包含令牌原文。
- HTTP API、静态页面和 WebSocket 全部需要登录；已登录时外站 Origin 依然无法打开 WebSocket。
- 本项目**不会**修改防火墙、不做端口映射、不暴露到公网。建议只在可信局域网或 VPN（如 WireGuard / Tailscale）内使用；如需经公网访问，请自行放在带 TLS 的反向代理之后。
- 端口被占用时后端会尝试下一个端口（最多 10 次），**不会结束占用者**。

## 后端能力边界

- 没有任意命令执行、没有任意文件读写接口。
- 资源导入只读：目录来源由 `MC_RESOURCE_ROOTS` 指定，或使用浏览器上传（每文件 ≤300 MiB）。导入器解析图片、模型、方块状态、语言（`.lang` / `.json`）和识别所需的清单。Forge 握手模块还可读取用户指定客户端目录的 Mod 清单、`META-INF/mods.toml`、`MANIFEST.MF` 与 JAR 注解元数据。两条路径均只读取数据，不运行导入的 JAR。上传临时文件结束后清理，压缩包有条目数量、单文件、总解压量与压缩比限制。
- 内置 MCP 服务（`/api/mcp` 与无状态 `stdio` 桥接 `scripts/mcp-stdio.mjs`）完全复用 `Gateway` 的 Host / Origin / Token 会话防线；工具集严禁暴露原始数据包或 `custom_payload` 写入接口，严禁返回账号密码、Cookie 或令牌；同时受网页「人类接管 / 急停」优先级最高锁存控制。
- WebSocket 单条消息 ≤256KB，全部经 zod 校验；未知/非法消息返回错误并记录，不会执行。
- 服务启动时只加载已保存实例。手动连接之后，可按实例设置自动重连。

## 凭据与对外发布包

- 已支持离线、微软设备码和通用 authlib-injector 皮肤站（LittleSkin 预设）。用户在页面输入皮肤站密码时，密码经本机 WebSocket **发到后端一次**，后端仅用于向皮肤站发起登录，不保存；微软设备码在微软网站上输入，不经本程序获取微软密码。
- 账号**令牌仅存在后端**：`data/accounts.json`（皮肤站）与 `data/auth/msa/`（微软缓存）；不下发到浏览器，不记录令牌/Cookie/密码到日志。**当前不对磁盘令牌做静态加密**，使用者应保护自己的 `data/` 目录和系统账号。网页的登录表单短时间内会接触用户刚输入的皮肤站密码，不要错误宣传「密码从未经过网页」。
- `npm run package:public` 生成的**全新**发布 ZIP 严格不含 `.env`、`data/`、`logs/`、源码、测试环境；使用过的解压目录会包含令牌，**绝不能**当作对外发布包再次压缩或公开。
- 发布包的自有后端和前端 JS 经打包/压缩/混淆，前端会被浏览器下载、本地代码始终可逆向；混淆不是加密，不把它当访问控制。默认只监听回环地址，打包不会开放公网。

## 已知依赖告警

2026-09-27 在用户电脑运行 `npm audit --omit=dev`：**5 条 moderate，0 条 high/critical**。5 条是同一 `uuid < 11.1.1` 缓冲区边界问题（GHSA-w5hq-g745-h8pq）及其传递依赖链（`minecraft-protocol` / `yggdrasil` / `prismarine-auth` / `@azure/msal-node`），不是 5 个独立漏洞。第十五轮已加入在线认证，**不能再写成「只用离线认证、未走该路径」**；该告警的触发条件是 uuid v3/v5/v6 调用方传入输出缓冲区。未用 `npm audit fix --force`（给出的修复会退回不兼容的 minecraft-protocol 0.15.0）；公开分发前仍需持续跟踪上游修复及补测在线认证。

## 测试证据

`tests/integration/security-gateway.test.ts`（真实 HTTP/WS 套接字）：DNS 重绑定 Host 被拒、跨站 Origin 的 WS 与 POST 被拒、令牌模式下未登录全部拒绝、错误令牌被拒、Cookie 属性正确。`tests/unit/security.test.ts`：路径穿越、zip 炸弹、超大文件、非法条目名、配置拒绝启动。

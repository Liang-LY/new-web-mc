# 内置原版资源目录（本地按需生成）

为遵守 Mojang Studios 资源版权条款，公开 Git 仓库不直接分发提取后的原版材质与语言包（`*.json.gz`）。

## 如何生成（可选）

在仓库根目录执行：

```powershell
npx tsx scripts/build-vanilla-builtin.ts
```

脚本会从 Mojang 官方服务器下载并校验 1.7.10 与 1.12.2 原版客户端材质、模型与中文语言文件，在本地生成 `10-vanilla-1.7.10.json.gz` 与 `20-vanilla-1.12.2.json.gz`（已在 `.gitignore` 中忽略）。

即使不执行此步骤，后端与 3D 视图也可直接使用程序化几何细节纹理与内置键名映射正常运行，或通过网页「**更多 → 设置与资源**」上传本地客户端 JAR / 材质包 ZIP。

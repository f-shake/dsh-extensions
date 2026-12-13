# 已过时，不要再启用

**2026-12-13 停用**，从 profile `aa` 的 `dependencies` 和 `dsh.profile.bundles` 里移除，目录改名为 `.deprecated.payload-diet`。

## 停用理由

它当初解决的是“Web 首屏内联 base64 图片撑大穿隧道载荷”（0.2.x 时代 3.4 MB 量级）。升级到 DSH 0.3.0-rc.1 后实测：

- 扫了 `node_modules/@deepseek-ai` 下 **110 个 `client.js`**，内联 base64 图片只剩 **4 条、合计 3764 字节**
  - `dsh-client-ui-settings-account` 3530 字节 → 唯一会被外置的
  - `dsh-experimental-liveshare` 3 条各 78 字节 → 低于 `minAssetBytes: 2048` 门槛，直接跳过
- 实际收益从 3.4 MB 量级降到 **3.5 KB**
- 另一半能力 `shellCache` 早在 2026-11-06 就关了——官方 `dsh-host-frontend-static` 自己带弱 ETag + `no-cache` + 304，接管 `/assets` 属于遮蔽官方逻辑

## 额外风险（也是不再启用的理由之一）

它依赖 `clientModules.bundleResource` 这个**私有**方法，并且在 `index.js:407` 硬检查、缺失就 `throw`——失败姿态是整行插件 FAILED 而不是降级。

目前 0.3.0-rc.1 的方法和返回形状都还在（`bundleResource(method, url, ifNoneMatch)` → `{status, headers, body}`），所以不是“已经坏了”，而是“收益已经不值得为它赌一个私有 API”。

## 如果要复活

1. `git mv plugins/.deprecated.payload-diet plugins/payload-diet`
2. profile `package.json` 加回依赖 `"@local/payload-diet": "link:.../plugins/payload-diet"`
3. 加回 `dsh.profile.bundles`
4. `pnpm install`，重启 dsh
5. 先把 `index.js:407` 的 throw 降级成 feature-detect

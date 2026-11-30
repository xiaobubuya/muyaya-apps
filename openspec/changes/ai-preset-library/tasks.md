# Tasks: AI 修图预设（原生命令组 + 强度）

## 一期：本地预设引擎（前端）

### 1. 数据与映射

- [x] 1.1 用 `photocraft-cli commands --json` 复核 8 条预设涉及的全部 id 与参数范围，结果贴进本文件备查。
- [x] 1.2 `PRESETS` 改成 `{id, name, tool, commands:[{id,params}], swatch, preview}` 结构，删除旧 `{key,value}` 数据。
- [x] 1.3 新增 `clampParams(commands, scale)`：数值/数组元素按 scale 缩放并夹范围，枚举不缩放。
- [x] 1.4 保留 `mapToPhotoCraftCommand` 一个版本作兼容，但不再被预设与滑块调用；加 `@deprecated` 注释写明删除计划。

### 2. 应用与撤销

- [x] 2.1 `executePhotoCraftCommands`：`cmd.id` 与兼容分支都在成功提交后 `photocraftUndo.__steps += 1`。
- [x] 2.2 新增 `lastApplied = { presetId, steps }`；`applyPreset` 先 `undoSteps(lastApplied.steps)` 再提交。
- [x] 2.3 「原片」卡片：仅撤回 `lastApplied.steps`，清空 `lastApplied`，不提交命令。
- [x] 2.4 再点已选中的预设卡 = 取消（撤回该组），卡片回到未选中。

### 3. 失败可见

- [x] 3.1 提交后做一次回执判定（`execute_command` 返回值 / 引擎状态 / 参数比对），失败时 `addMsg` 报错。
- [x] 3.2 失败卡加 `.failed` 样式（红边 + 小字「引擎没接受」），成功才出「已应用」。
- [x] 3.3 滑块同样走 3.1，不再无条件提示。

### 4. 强度 UI

- [x] 4.1 预设卡展开强度条（0–100，默认 60），同一时间只展开一张。
- [x] 4.2 强度变化防抖 120ms 后「撤回 → 重放」。
- [x] 4.3 强度 0 不提交命令，等价取消。

### 5. LightCraft

- [x] 5.1 `applyPreset` 按 `currentTool` 分流：photocraft 走原生命令，lightcraft 走 `PC_TO_LC` → `develop.set`。
- [x] 5.2 `tool:'photocraft'` 的预设（依赖 photoFilter 的）在 LightCraft 下灰显并注明原因。
- [x] 5.3 翻译不了的命令进 `lightcraftUnsupported` 并提示，不静默丢弃。

### 6. 近似预览

- [x] 6.1 取当前画布缩略图（`toDataURL`，跨域污染时返回 null）做卡片底图。
- [x] 6.2 叠 `preview` CSS filter，角标「近似」；无图时退回 `swatch` 渐变。

### 7. 滑块修正

- [x] 7.1 `SLIDERS` 范围改成引擎范围：exposure -20..20（步进 0.1）、contrast -50..100、saturation ±100、vibrance ±100；`色温` 删除（引擎无 colorTemperature），改「色温偏向」用 `photoFilter{warming85/cooling80, density}` 表达。
- [x] 7.2 每个滑块应用前先撤回自己的上一步，避免拖动累积成叠加。

### 8. 校验与发布

- [x] 8.1 `node --check ai-widget.js`；同步 `photocraft/ai-widget.js`。
- [x] 8.2 更新 `photocraft-build.lock` 的 `widget_sha256`，跑 `scripts/verify-photocraft-build.sh` 通过。
- [x] 8.3 升 `sw.js` 的 `SHELL`（当前 `shell-v70`），按铁律必须升。
- [x] 8.4 部署到 `/var/www/photocraft/ai-widget.js` 并重做 `.gz`，线上 curl 校验内容。
- [x] 8.5 按 design.md §7 逐条验收，记录结果（含截图 diff）。

## 二期：服务端预设库（另立 change）

- [x] 9.1 验证 `photocraft-cli` 能否无头执行命令并导出 PNG（决定真预览可行性）。
- [x] 9.2 `GET/POST/DELETE /api/presets` + JSON 存储（内置只读 + 用户可写）。
- [x] 9.3 前端从服务端拉预设，失败时退回本地内置清单。
- [x] 9.4 「把这次调整存为预设」：从 `activeCommands` 生成自定义预设。
- [ ] 9.5 卡片改用 `/api/presets/preview` 的真渲染图（接口已通，UI 仍走 CSS 近似）。

# Proposal: AI 修图预设改成「原生命令组 + 强度」

## Why

AI 修图抽屉里的「预设」现在是一个假功能。核对引擎与代码后的四条硬证据：

1. **命令 id 全部不存在。** `ai-widget.js:1179` 的 6 条预设写成旧 Studio 形状
   `{key:'contrast', value:15}`，由 `mapToPhotoCraftCommand`（`ai-widget.js:96`）
   映射成 `adjust.exposure` / `adjust.contrast` / `adjust.saturation` / `adjust.colorTemperature`。
   `photocraft-cli commands --json` 的 920 条真实命令里，这四个 id 一个都没有；
   真实命令是 `image.adjustments.exposure` / `image.adjustments.brightnessContrast` /
   `image.adjustments.vibrance` / `image.adjustments.photoFilter` 这一套。
   `image.adjustments.colorTemperature` 同样不存在——色温没有独立命令。
2. **失败被包装成成功。** `executePhotoCraftCommands` 里 `submit()` 拿到的是永不完结的
   bridge promise，只挂了 `catch`；未知命令由引擎记状态栏 `unknown command`，前端看不到。
   点击后无论引擎是否执行，界面一律 `addMsg('🎨 已应用预设「…」')`。
3. **撤销步数错位。** `photocraftUndo.__steps` 只在 `cmd.id` 分支累加（`ai-widget.js:177`），
   旧 `{key,value}` 分支不累加。于是预设应用后按「撤回」，要么撤不干净、要么把用户
   之前的真实编辑也一起撤掉。
4. **LightCraft 用不了。** 预设直接调 `executePhotoCraftCommands`，只在 PhotoCraft
   bridge 存在时才成立；LightCraft 有另一套 `develop.set` 翻译器，预设完全没接。

另外两条观感问题：预设卡片的 `.thumb` 只是 CSS 渐变，和当前照片无关；5 个调整滑块
（`SLIDERS`，-100..100）走同一张失效映射表，且范围与引擎不符
（引擎 `exposure` 是 -20..20、`contrast` 是 -50..100）。

后端 `/api/parse` 已经走在正确路上：返回经 920 命令目录校验过的原生 `{id, params}`
（`ai-agent-server/src/api/parse.ts`），预设是一条没跟上这条链路的遗留支线。

## What Changes

一期（纯前端，不改后端）：

- `PRESETS` 数据改成原生命令组 `{id, params}`，全部使用 920 目录里存在的 id。
- 新增「强度」：0–100%，对数值参数按比例缩放，枚举参数（如 `filter`）不缩放。
- 预设改成**替换式**应用：先撤回上一次预设写入的命令步数，再应用新的，不叠加。
- 修正 `__steps`：每条成功提交的命令都计入撤销步数，预设按整组记步。
- 失败显式提示：未知/被拒命令不再报「已应用」。
- LightCraft：预设经既有 `PC_TO_LC` 翻译成 `develop.set`，翻译不了的命令明确说出来。
- 缩略图改用「当前画布缩略图 + CSS 近似滤镜」，并标为近似。

二期（后端预设库，另立 change 或本 change 追加）：

- `GET/POST/DELETE /api/presets`：内置预设下发 + 用户自定义预设持久化。
- `POST /api/presets/preview`：用当前照片 + 预设渲染真实缩略图（需验证
  `photocraft-cli` headless 导出能力，未验证前不承诺）。

## Capabilities

- `ai-widget`：预设/滑块从旧 `{key,value}` 支线迁到原生命令链路，新增强度与替换式语义。

## Impact

- 代码：`ai-widget.js`（预设与滑块、`executePhotoCraftCommands`、撤销计数器），
  同步副本 `photocraft/ai-widget.js`，更新 `photocraft-build.lock` 的 `widget_sha256`。
- 数据：一期无；二期新增预设存储（ai-agent-server 侧）。
- 用户：现有点击无反应的预设会开始真正生效；旧 `{key,value}` 分支保留一个版本作兼容。

## Out of Scope

- 不做预设市场、不做跨用户分享预设、不做预设版本管理。
- 不改 `/api/parse` 的自然语言链路。
- 不在本 change 内改 PhotoCraft 引擎或 wasm 构建。

## ADDED Requirements

### Requirement: 预设使用引擎原生命令

AI 修图抽屉的预设 SHALL 以引擎真实存在的原生命令 `{id, params}` 表达（命令 id 必须来自
`photocraft-cli commands --json` 的 920 条目录，如 `image.adjustments.brightnessContrast`、
`image.adjustments.vibrance`、`image.adjustments.photoFilter`），SHALL NOT 使用
`adjust.*` 这类不存在的旧 id。预设与滑块在提交前 SHALL NOT 依赖旧 `{key, value}` 映射表。

#### Scenario: 点击预设真的改变画面

WHEN 用户点击「暖调胶片」
THEN 悬浮球提交 `image.adjustments.brightnessContrast`、`image.adjustments.vibrance`、
`image.adjustments.photoFilter` 三条原生命令并各触发一次重绘，画面随之变化。

#### Scenario: 命令不被接受时不得报成功

WHEN 引擎拒绝或忽略某条命令
THEN 悬浮球 SHALL 显示失败提示并标记该预设卡，SHALL NOT 输出「已应用预设」。

### Requirement: 预设可调强度、可整组撤回

预设 SHALL 支持 0–100% 强度，数值参数按强度缩放并夹在引擎范围内；预设 SHALL 以替换式应用
（应用新预设前先撤回上一次预设写入的命令步数），SHALL NOT 叠加。每条成功提交的命令
SHALL 计入撤销步数，使一次「撤回」能整组回到应用前。

#### Scenario: 强度改变效果

WHEN 用户把强度从 60% 拖到 100%
THEN 预设按新强度重放，效果比 60% 更强，且不叠加前一次的结果。

#### Scenario: 一次撤回回到应用前

WHEN 应用预设后点击「撤回」一次
THEN 引擎回到应用该预设之前的状态。

### Requirement: 不然在未支持的编辑器里假装生效

预设 SHALL 按当前编辑器分流：PhotoCraft 走原生命令，LightCraft 走 `develop.set` 翻译；
在当前编辑器无法表达某条命令时，SHALL 明确提示该命令不支持，而不是静默跳过。

#### Scenario: LightCraft 里用不了要说出来

WHEN 用户在 LightCraft 页面点击依赖 `photoFilter` 的预设
THEN 悬浮球提示该预设不在 LightCraft 生效，且不显示「已应用」。

# Design: AI 修图预设（原生命令组 + 强度）

## 1. 现状链路

```
点击预设卡（ai-widget.js:1215）
  → PRESETS[i].commands  [{key:'contrast', value:15}, …]        ← 旧 Studio 形状
  → executePhotoCraftCommands（ai-widget.js:169）
      → mapToPhotoCraftCommand（ai-widget.js:96）
          → {commandId:'adjust.contrast', params:{amount:15}}   ← 引擎没有这个 id
      → window.execute_command(id, params) + request_repaint()
  → addMsg('🎨 已应用预设「…」')                                   ← 无条件成功提示
```

滑块的链路完全相同（`SLIDERS` → 同一次映射）。

## 2. 缺陷清单（按影响排序）

| # | 缺陷 | 证据 | 后果 |
|---|---|---|---|
| 1 | 命令 id 不存在 | `photocraft-cli commands --json` 920 条，`adjust.*` 0 命中；真实为 `image.adjustments.*` | 点击无效果 |
| 2 | 失败静默 | `submit()` 只 `catch` 永不完结的 promise；引擎把 `unknown command` 写状态栏 | 用户以为已应用 |
| 3 | 撤销步数不对 | `__steps` 只在 `cmd.id` 分支 +1（`ai-widget.js:177`） | 撤销多撤/少撤 |
| 4 | LightCraft 不支持 | 预设只调 `executePhotoCraftCommands`，要求 PhotoCraft bridge | LightCraft 下必失败 |
| 5 | 缩略图是假图 | `.ai-preset .thumb` 纯 CSS 渐变 | 选不准 |
| 6 | 参数范围与引擎不符 | 滑块 exposure ±100，引擎 -20..20；contrast ±100，引擎 -50..100 | 即使 id 修好也会被裁剪/报错 |
| 7 | 预设不可叠加/不可回退 | 每次点击直接追加命令 | 连点两次等于双重加强 |

## 3. 方案对比

| 方案 | 做法 | 成本 | 结果 | 风险 |
|---|---|---|---|---|
| A 最小修 | 只把 6 条预设换成 `image.adjustments.*` | 0.5 人日 | 能生效，但仍是假图、无强度、撤销不对、LightCraft 不可用 | 低 |
| **B 本地预设引擎（推荐一期）** | 原生命令组 + 强度 + 替换式 + 撤销记步 + LightCraft 翻译 + 近似预览 | 1.5–2 人日 | 功能完整，可验收 | 中（LightCraft 映射覆盖） |
| C 服务端预设库（二期） | `/api/presets` CRUD + 真图预览 | 3–5 人日 | 可自定义、可分享、预览准 | 中高（CLI 渲染能力未验证） |

结论：先做 B，把「假功能」变成真功能；C 单独走一个 change，且先用 CLI 验证 headless 渲染再承诺。

## 4. 一期设计（B）

### 4.1 数据结构

```js
// ai-widget.js
const PRESETS = [
  {
    id: 'film.warm',
    name: '暖调胶片',
    tool: 'both',                       // photocraft | lightcraft | both
    commands: [
      { id: 'image.adjustments.brightnessContrast', params: { brightness: 4, contrast: 8 } },
      { id: 'image.adjustments.vibrance',           params: { vibrance: 10, saturation: -6 } },
      { id: 'image.adjustments.photoFilter',        params: { filter: 'warming85', density: 20 } }
    ],
    swatch: ['#e9e1cf', '#d9d0bb'],      // 无真预览时的色卡
    preview: 'sepia(0.15) saturate(1.05) brightness(1.03)'  // 近似预览用的 CSS filter
  }
];
```

规则：
- 只用 920 目录里的 id；写进代码前用 `photocraft-cli commands --json` 核对一次。
- 枚举参数（`filter`、`preserveLuminosity`）不参与强度缩放。
- 数值参数与数组元素按强度缩放，并夹在引擎范围内。

### 4.2 强度（0–100%）

- 卡片默认 60%。
- 应用时 `scale` 每个数值参数：`clamp(v * scale, min, max)`；整数参数四舍五入。
- 拖动强度滑块 = 先撤回上一次写入的步数，再按新强度重放（同一组命令）。
- 强度 0 = 不提交任何命令（等价于取消该预设）。

### 4.3 替换式应用

```
lastApplied = { presetId, steps }
applyPreset(p):
  if (lastApplied) await undoSteps(lastApplied.steps)   // 只撤自己写的
  commit(p.commands, scale)
  lastApplied = { presetId: p.id, steps: committedCount }
```

这样连点两个预设不会叠成一锅；点「原片」= 撤回 `lastApplied.steps` 后清空。

### 4.4 撤销

- `executePhotoCraftCommands` 里，**两条分支**（`cmd.id` 与兼容的 `key/value`）都必须在
  成功提交后 `photocraftUndo.__steps += 1`。
- 预设按条数记步：3 条命令 = 3 步；`undoPhotoCraft()` 现有循环即可整组撤回。
- 兼容分支保留一个版本，下个版本删掉 `mapToPhotoCraftCommand` 与 `adjust.*` 映射。

### 4.5 失败必须说出来

- `submit()` 之外增加一层结果判定：命令提交后读一次引擎状态（或依赖 `execute_command`
  的返回值/错误字符串），拿不到成功信号就 `addMsg('system', '⚠️ 引擎没接受「…」')`，
  并把预设卡标为 `.failed`（红边），不得再出「已应用」。
- 若暂时拿不到可靠回执，退而求其次：在预设应用前 `has_session()` 判定 + 应用后
  比对一次引擎参数（`layer.getAdjustment` 之类），对不上就报失败。

### 4.6 LightCraft

- 预设应用前判断 `currentTool`：
  - `photocraft` → 原生命令；
  - `lightcraft` → 用既有 `PC_TO_LC` 把命令翻译成 `develop.set` 的绝对值
    （先 `develop.get` 读当前值，加增量，再夹范围），翻译不了的命令收集到
    `lightcraftUnsupported` 并明确提示「这条 LightCraft 表达不了」。
- `tool: 'photocraft'` 的预设（如依赖 `photoFilter` 暖调的）在 LightCraft 下灰显并说明原因。

### 4.7 预览（一期近似）

- 用当前画布截图（已有 `canvas.toDataURL` 能力，跨域污染时返回 null）做卡片底图，
  叠加每预设的 `preview` CSS filter：`filter: <preview>`。
- 卡片角标写「近似」，避免用户以为那是引擎渲染结果。
- 拿不到画布时退回 `swatch` 双色渐变。

### 4.8 预设清单（8 条，全部真实 id）

| id | 名称 | 命令（默认强度 60% 时提交的值由 scale 缩放） |
|---|---|---|
| `film.warm` | 暖调胶片 | `brightnessContrast{brightness:4,contrast:8}` + `vibrance{vibrance:10,saturation:-6}` + `photoFilter{filter:'warming85',density:20}` |
| `film.cool` | 冷调 | `photoFilter{filter:'cooling80',density:22}` + `brightnessContrast{brightness:3,contrast:5}` |
| `clean.airy` | 日系清透 | `exposure{exposure:0.35,gamma:1.05}` + `brightnessContrast{contrast:-8}` + `vibrance{vibrance:8,saturation:4}` |
| `cine.mood` | 电影感 | `colorBalance{shadows:[-8,0,6],midtones:[4,0,-4],highlights:[6,0,-8]}` + `brightnessContrast{contrast:12}` + `vibrance{saturation:-8}` |
| `mono.classic` | 黑白 | `blackWhite{reds:40,yellows:60,greens:40,cyans:60,blues:20,magentas:80}` |
| `retro.sepia` | 复古 | `photoFilter{filter:'sepia',density:35}` + `brightnessContrast{brightness:-4,contrast:-6}` + `vibrance{saturation:-12}` |
| `punch.high` | 高反差 | `brightnessContrast{brightness:-6,contrast:30}` |
| `reset.original` | 原片 | 特殊动作：撤回 `lastApplied.steps`，不提交命令 |

参数依据（来自 `photocraft-cli commands --json`）：

```
image.adjustments.brightnessContrast {"brightness":-150..150=0,"contrast":-50..100=0,"legacy":bool=false}
image.adjustments.exposure           {"exposure":-20..20=0,"offset":-0.5..0.5=0,"gamma":0.01..9.99=1}
image.adjustments.vibrance           {"vibrance":-100..100=0,"saturation":-100..100=0}
image.adjustments.photoFilter        {"filter":"warming85|warmingLBA|warming81|cooling80|coolingLBB|cooling82|red|orange|yellow|green|cyan|blue|violet|magenta|sepia|deepRed|deepBlue|deepEmerald|deepYellow|underwater","density":0..100=25,"preserveLuminosity":true}
image.adjustments.blackWhite         {"reds":-200..300=40,"yellows":..=60,"greens":..=40,"cyans":..=60,"blues":..=20,"magentas":..=80,"tint":false,"tintColor":"#rrggbb"}
image.adjustments.colorBalance       {"shadows":[cyan-red, magenta-green, yellow-blue],"midtones":[…],"highlights":[…],"preserveLuminosity":true}
```

### 4.9 交互

- 点卡片：应用并展开该卡的强度条（0–100），同一时间只有一张卡处于 `.on`。
- 拖动强度：防抖 120ms，撤回上一次 → 重放。
- 再点已选中的卡：取消（撤回该卡步数），回到「无预设」态。
- 任何预设生效后，顶部分类标签仍可切换，但切换不自动撤回（与编辑器行为一致）。

## 5. 二期设计（C，另立 change）

```
GET    /api/presets?tool=photocraft      → [{id,name,tool,commands,swatch,preview}]
POST   /api/presets                      → 新建自定义预设（name + tool + commands）
DELETE /api/presets/{id}                 → 删除（仅自定义）
POST   /api/presets/preview              → {imageBase64, presetId, scale} → PNG base64
```

- 存储：`/opt/ai-agent-server/data/presets.json`（内置只读 + 用户可写，简单够用）。
- 自定义入口：抽屉里「把这次调整存为预设」——从 `activeCommands`（已经存在）取命令组。
- 真预览依赖 `photocraft-cli` 能否无头执行命令并导出 PNG；**先验证再承诺**，
  验证不通过就退回一期近似预览。

## 6. 风险与待决

1. 引擎撤销粒度是「一条命令一步」，不是事务组；替换式应用靠前端记步，失败时可能留下半组命令（需要补偿重试）。
2. `photoFilter` 的 `density` 观感与 Lightroom 不同，预设参数要实拍微调。
3. `colorBalance` 的数组顺序（青-红、洋红-绿、黄-蓝）必须按引擎文档，写反会偏色。
4. LightCraft 控件覆盖度不足时，预设只能部分生效，必须明确告知而不是静默降级。
5. 改 `ai-widget.js` 要同步 `photocraft/ai-widget.js`、更新 `photocraft-build.lock` 的
   `widget_sha256`，否则 `Protect PhotoCraft Build` 变红。
6. 按仓库铁律，改 js 后要升 `sw.js` 的 `SHELL` 版本号。

## 7. 验收标准

1. 8 条预设逐条点击：引擎命令执行成功，像素有变化（前后截图 diff 非零）。
2. 强度 0 / 60 / 100 三档结果单调增强；强度 0 与未应用一致。
3. 应用任一预设后点「撤回」一次，回到应用前（像素级或参数级一致）。
4. 连点两条不同预设，结果等于后一条单独应用（不叠加）。
5. LightCraft 页面点击支持 `tool:'both'` 的预设能生效；不支持的明确提示。
6. 命令失败时页面出现失败提示，且预设卡标红，不出现「已应用」。
7. `node --check ai-widget.js` 通过；`scripts/verify-photocraft-build.sh` 通过。

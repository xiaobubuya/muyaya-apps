# Design: 预设 = prompt + 模块滑块（人像 / 风景）

## 1. 形态

一个预设 = 一段 prompt + 一组滑块。点预设，先把 prompt 交给 AI；AI 返回原生命令，
前端应用。滑块调的是这段 prompt 里某个部件的程度，改了以后重拼 prompt，再交给 AI。

```
[预设卡] 清透少女
   ↓ 点击
prompt: 「把这张人像修成清透少女感：…」
  + 滑块① 磨皮 35%   → 「磨皮 35%（保留毛孔）」
  + 滑块② 脸红润 +25 → 「脸颊透出一点血色」
  + 滑块③ 眼睛大小 0 → （0 不写进 prompt）
   ↓ 拼成一句
POST /api/parse {message: 拼好的句子, imageBase64, tool}
   ↓
{commands:[{id,params},…]} → 提交引擎 → 撤销按组记步
```

滑块分两类：

- **local（本地可算）**：命令模板写死在预设里，拖动直接改参数，不请求 AI。
- **ai（需要定位/编排）**：形变、眼神光这类依赖人脸坐标，前端拿不到
  `image.detectFaces` 的结果（bridge 无回执），必须让服务端解析一次。

## 2. 数据结构

```js
{
  id: 'portrait.airy-girl',
  name: '清透少女',
  category: 'portrait',        // portrait | landscape
  tool: 'photocraft',
  prompt: '把这张人像修成清透少女感：肤色干净通透、保留一点毛孔，脸颊透出自然血色，'
        + '眼睛提亮有神，眼睛稍微大一点点、鼻子收一点点，整体高调低对比、偏暖白，'
        + '不要把皮肤磨成塑料。',
  sliders: [
    { id: 'smooth', label: '磨皮', min: 0, max: 100, def: 35, kind: 'local',
      say: v => `磨皮 ${v}%（保留毛孔）`,
      build: v => [{ id: 'filter.blur.surfaceBlur', params: { radius: 1 + v * 0.29, threshold: 8 + v * 0.4 } }] },
    { id: 'blush', label: '脸红润', min: -100, max: 100, def: 25, kind: 'local',
      say: v => v > 0 ? `脸颊加 ${v}% 血色` : `脸颊减 ${-v}% 血色`,
      build: v => [
        { id: 'image.adjustments.selectiveColor', params: { colors: 'reds', magenta: v * 0.3, black: -v * 0.1 } },
        { id: 'image.adjustments.colorBalance', params: { highlights: [v * 0.15, 0, -v * 0.1] } },
      ] },
    { id: 'eyes-size', label: '眼睛大小', min: -30, max: 30, def: 0, kind: 'ai' },
    { id: 'nose-size', label: '鼻子大小', min: -30, max: 30, def: 0, kind: 'ai' },
    { id: 'eyes-light', label: '眼神光', min: 0, max: 100, def: 30, kind: 'ai' },
    { id: 'bright', label: '高调', min: -100, max: 100, def: 20, kind: 'local',
      say: v => `整体提亮 ${v}%`,
      build: v => [{ id: 'image.adjustments.exposure', params: { exposure: v * 0.01 } }] },
    { id: 'contrast', label: '对比', min: -50, max: 100, def: -10, kind: 'local',
      build: v => [{ id: 'image.adjustments.brightnessContrast', params: { contrast: v } }] },
  ],
}
```

规则：

- `def` 值不写进 prompt（AI 拿到的是整段正文 + 改动过的滑块措辞），避免同一句里重复描述。
- 滑块值 0 默认不出现在 prompt 里；只有用户动过才追加。
- `build(v)` 返回的是**模板命令**，参数按 v 现算；AI 返回的命令优先，模板只用于本地拖动。

## 3. 数据流与节流

1. 点预设：拼 prompt（正文）→ `/api/parse` → 应用；记录本次命令模板 + 滑块基线。
2. 拖 local 滑块：`input` 期间只更新数值和预览，`change` 时先撤回该预设上一组步数，
   再用模板重放（不请求 AI）。
3. 拖 ai 滑块：`change` 时防抖 400ms，重拼 prompt 请求一次 `/api/parse`；
   返回后替换该预设的命令组，撤销步数重记。
4. 缓存：key = `预设 id + 各 ai 滑块值`，命中直接用上次命令，不发请求；
   存 localStorage，上限 40 条。
5. 切换预设：先撤回上一组，再应用新的（不叠加）。
6. 失败：AI 超时/无命令时提示，并回退到该预设的 local 模板（至少色彩/磨皮生效）。

## 4. 预设清单

两类：人像（portrait）与风景（landscape）。界面按 `category` 分两个标签。

### 4.A 人像（6 条）

### 4.1 清透少女 `portrait.airy-girl`

> 把这张人像修成清透少女感：肤色干净通透、保留一点毛孔，脸颊透出自然血色，眼睛提亮有神，
> 眼睛稍微大一点点、鼻子收一点点，整体高调低对比、偏暖白，不要把皮肤磨成塑料。

| 滑块 | 范围 | 默认 | 类型 | 落到哪 |
|---|---|---|---|---|
| 磨皮 | 0–100 | 35 | local | `filter.blur.surfaceBlur` radius 1+0.29v，threshold 8+0.4v |
| 脸红润 | −100–100 | 25 | local | `image.adjustments.selectiveColor` reds + `colorBalance` highlights 偏红 |
| 眼睛大小 | −30–30 | 0 | ai | `image.detectFaces` 取眼睛框 → `edit.transform.warp` inflate/squeeze |
| 鼻子大小 | −30–30 | 0 | ai | 鼻梁矩形 → warp squeeze |
| 眼神光 | 0–100 | 30 | ai | 眼睛 landmarks → `paint.dodge` 小半径 |
| 高调 | −100–100 | 20 | local | `image.adjustments.exposure` |
| 对比 | −50–100 | −10 | local | `brightnessContrast.contrast` |

### 4.2 奶油肌 `portrait.cream-skin`

> 把皮肤修成奶油肌：细腻均匀、几乎看不到斑点，光从正面来、阴影很浅，整体偏暖、低对比，
> 像棚拍柔光，保留一点皮肤纹理。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 磨皮 | 0–100 | 55 | local（surfaceBlur，radius 更大、threshold 更高） |
| 斑点淡化 | 0–100 | 40 | ai（detectFaces 皮肤区 → `paint.spotHealing`） |
| 暖度 | −50–50 | 15 | local（`photoFilter warming85` density） |
| 对比 | −50–50 | −15 | local |
| 亮度 | −50–50 | 10 | local |

### 4.3 港风胶片 `portrait.hk-film`

> 修成 90 年代港风胶片：阴影偏青绿、肤色偏橙、整体低饱和但通透，加一点颗粒和暗角，对比稍高。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 青绿阴影 | −30–30 | 12 | local（`colorBalance` shadows 偏青绿） |
| 肤色暖度 | −30–30 | 15 | local（`selectiveColor` reds/yellows 偏橙） |
| 饱和度 | −60–60 | −15 | local（`vibrance.saturation`） |
| 颗粒 | 0–100 | 25 | local（`filter.other.grain` 类命令） |
| 暗角 | 0–100 | 30 | local（`filter.vignette`） |
| 对比 | −50–50 | 12 | local |

### 4.4 日系清凉 `portrait.jp-cool`

> 日系清凉感：高调、低饱和、阴影发青，天空更蓝，肤色白净不发黄。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 高调 | −100–100 | 25 | local（exposure + curves 提中间调） |
| 饱和度 | −60–60 | −12 | local |
| 冷调 | −30–30 | 10 | local（`photoFilter cooling80`） |
| 蓝 | −30–30 | 8 | local（`colorBalance` highlights 蓝） |

### 4.5 黑白肖像 `portrait.bw`

> 面部黑白肖像：高反差，皮肤干净，眼睛和嘴唇提亮，背景压暗。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 反差 | −50–100 | 30 | local（`blackWhite` + `brightnessContrast`） |
| 磨皮 | 0–100 | 30 | local |
| 眼睛提亮 | 0–100 | 45 | ai（landmarks → dodge） |
| 暗角 | 0–100 | 40 | local |

### 4.6 证件照 `portrait.id-photo`

> 证件照处理：正面均匀光、背景提白、去油光、肤色均匀，轻微磨皮，不要风格化。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 背景提白 | 0–100 | 60 | ai（选区/背景分离后提亮；引擎无自动抠图，先按四边采样近似） |
| 磨皮 | 0–100 | 25 | local |
| 油光压制 | 0–100 | 35 | local（`selectiveColor` whites −黄 −洋红） |
| 亮度 | −30–30 | 0 | local |

### 4.B 风景（6 条）

### 4.7 通透风光 `landscape.clear`

> 把这张风光修得通透：阴影提亮但别发灰，高光收回来，黑场压实，颜色饱和但自然，细节锐一点。

| 滑块 | 范围 | 默认 | 类型 | 落到哪 |
|---|---|---|---|---|
| 阴影提亮 | 0–100 | 35 | local | `image.adjustments.shadowsHighlights` shadowAmount |
| 高光回收 | 0–100 | 30 | local | `shadowsHighlights` highlightAmount |
| 黑场 | 0–40 | 10 | local | `image.adjustments.levels` inBlack |
| 通透 | −100–100 | 18 | local | `image.adjustments.vibrance` vibrance |
| 锐度 | 0–100 | 30 | local | `filter.sharpen.unsharpMask` amount |

### 4.8 日落金调 `landscape.golden`

> 修成日落金调：整体偏暖，高光带金橙，阴影压成偏冷的蓝紫，饱和稍高，对比中等。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 暖度 | 0–100 | 30 | local（`photoFilter warming85` density） |
| 金光 | 0–100 | 25 | local（`colorBalance` highlights 加红减蓝） |
| 阴影蓝 | −50–50 | 15 | local（`colorBalance` shadows 蓝通道） |
| 饱和 | −50–50 | 10 | local（`vibrance.saturation`） |
| 对比 | −50–50 | 8 | local（`brightnessContrast.contrast`） |

### 4.9 雪山冷调 `landscape.alpine`

> 雪山冷调：整体偏冷偏蓝，雪面要白不能发灰，高光收住，对比拉开，细节锐利。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 冷度 | 0–100 | 25 | local（`photoFilter cooling80`） |
| 雪白 | 0–100 | 20 | local（`levels` inWhite/白场） |
| 对比 | −50–80 | 20 | local |
| 锐度 | 0–100 | 35 | local（`unsharpMask`） |
| 降噪 | 0–10 | 4 | local（`filter.noise.reduceNoise` strength） |

### 4.10 森林绿意 `landscape.forest`

> 森林绿意：绿色更浓更透，黄绿分开不脏，阴影提亮，整体通透。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 绿色饱和 | −100–100 | 20 | local（`hueSaturation` greens.saturation） |
| 绿色色相 | −30–30 | −6 | local（`hueSaturation` greens.hue） |
| 阴影提亮 | 0–100 | 25 | local（`shadowsHighlights` shadowAmount） |
| 通透 | −100–100 | 15 | local（`vibrance.vibrance`） |

### 4.11 海蓝清透 `landscape.coast`

> 海景清透：天空和海面偏青蓝，白云有层次，高光压住，整体明快。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 天空青蓝 | −50–50 | 18 | local（`colorBalance` highlights 蓝/青） |
| 海面饱和 | −50–50 | 12 | local（`vibrance`） |
| 高光 | 0–100 | 25 | local（`shadowsHighlights` highlightAmount） |
| 亮度 | −50–50 | 5 | local（`exposure`） |

### 4.12 黑白风光 `landscape.mono`

> 风光黑白：高反差，云层有层次，暗部不死黑，颗粒轻。

| 滑块 | 范围 | 默认 | 类型 |
|---|---|---|---|
| 反差 | −50–100 | 30 | local（`brightnessContrast.contrast`） |
| 红滤镜 | −50–50 | 20 | local（`blackWhite.reds`，压蓝天、亮云） |
| 颗粒 | 0–100 | 20 | local（`filter.gallery.grain.intensity`） |
| 黑场 | 0–40 | 8 | local（`levels.inBlack`） |

## 5. UI

一栏两段，不再有独立「调整」页：

```
[对话] [预设 · 调整]
┌ 清透少女 ─────────────┐   ← 卡片 2 列，点开的那张在下方展开
│ 磨皮        ───●── 35  │
│ 脸红润      ──●─── +25 │
│ 眼睛大小    ─●────  0  │
│ 鼻子大小    ─●────  0  │
│ 眼神光      ──●─── 30  │
│ 高调        ──●─── +20 │
│ 对比        ─●──── −10 │
└────────────────────────┘
▸ 基础调整（曝光 / 对比 / 饱和 / 色温）
```

- 顶部两个标签：人像 / 风景；每类各 6 条预设卡。
- 卡片仍用画布缩略图做底，叠各自的近似滤镜。
- 滑块右侧数值带符号；0 时显示 0（不写进 prompt）。
- 拖动中卡片显示「调整中…」，AI 请求失败转「已回退本地模板」。

## 6. 能力边界（诚实标注）

- **能做**：磨皮（`surfaceBlur`）、斑点（`spotHealing`）、红润（`selectiveColor`/`colorBalance`）、
  影调（`exposure`/`curves`/`brightnessContrast`）、黑白（`blackWhite`）、色温（`photoFilter`）、
  颗粒/暗角（`grain`/`vignette`）。
- **能做但要定位**：眼睛/鼻子大小、眼神光、斑点淡化 —— 靠 `image.detectFaces` 返回的
  rect 与 landmarks（rightEye/leftEye/nose/mouth），再落到 `edit.transform.warp`
  （inflate/squeeze）和 `paint.dodge`。形变会牵动周围像素，标「实验」。
- **做不了**：换脸、生成式补细节、发丝级抠图。
- **引擎没有的命令**：去雾、清晰度、暗角。风光预设不用这三个词，「通透」用
  `shadowsHighlights` + `levels` + `vibrance` 近似；暗角需要渐变层叠蒙版，暂不做。证件照的自动换背景只能按四边采样近似，
  做不到精确抠人。

## 7. 风险

1. `/api/parse` 延迟（harness 数秒）——只在切预设和拖 ai 滑块时请求，并有缓存。
2. warp 的 rect 是矩形区域，眼睛/鼻子形状不规则，参数保守（默认 0，范围 ±30）。
3. detectFaces 命中失败（侧脸/遮挡）时要报「没认出脸」，不能假装应用。
4. 预设命令组与基础调整叠加的关系：先预设、后基础调整；撤回按各自步数。

## 8. 验收

- 点「清透少女」= 一次 AI 请求，命令落在四类：磨皮、红润、影调、（可选）形变。
- 拖磨皮滑块不产生网络请求；松手后画面按新强度变化，且不叠加。
- 拖眼睛大小松手后触发一次请求；没识别到脸时明确提示。
- 切预设先撤回上一组；⟲ 能整组回到应用前。
- 同一预设+同一 AI 滑块值第二次点，命中缓存不发请求。

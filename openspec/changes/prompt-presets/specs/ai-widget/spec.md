## ADDED Requirements

### Requirement: 预设由 prompt 与模块滑块组成

预设 SHALL 以自然语言 prompt 表达修图意图，并附带一组可调模块滑块；点击预设时
SHALL 把 prompt 交给 `/api/parse` 解析成引擎原生命令后应用，SHALL NOT 只提交写死的命令组。

#### Scenario: 点预设走 AI 解析
WHEN 用户点「清透少女」
THEN 悬浮球把该预设的 prompt（含当前滑块措辞）发给 `/api/parse`，拿到命令后按组提交并记一步撤销。

#### Scenario: 滑块调的是程度
WHEN 用户把「磨皮」从 35 拖到 60
THEN 画面按新强度变化，且旧的一组命令先被撤回，不叠加。

### Requirement: 本地可算的模块不重复请求 AI

标记为 local 的模块 SHALL 用预设内置的命令模板直接重放，SHALL NOT 因拖动再次请求 `/api/parse`；
标记为 ai 的模块 SHALL 在松手后防抖请求一次，并 SHALL 在识别失败时明确提示。

#### Scenario: 拖磨皮不发请求
WHEN 用户拖动「磨皮」滑块并松手
THEN 只提交模板命令，网络面板无新增 `/api/parse` 请求。

#### Scenario: 没认出脸要说
WHEN 用户把「眼睛大小」从 0 调到 20 且引擎没检测到人脸
THEN 悬浮球提示没识别到脸，且不显示「已应用」。

## ADDED Requirements

### Requirement: 换姿势栏目保持背景不变

AI 面板 SHALL 提供「姿势」栏目，用户选定照片与姿势参考后提交服务端生成，
结果 SHALL 保留原图背景像素，仅人物区域发生变化。

#### Scenario: 单人全身换姿势
WHEN 用户在已打开单人全身照片时选了一个站姿并点生成
THEN 服务端按「拆主体 → 补背景板 → 生成姿势 → 合成」四步处理，返回结果图与阶段耗时。

#### Scenario: 背景不被重画
WHEN 结果返回
THEN 结果图在人物蒙版之外的区域与背景板一致，不出现重新生成的背景元素。

### Requirement: 姿势分级在服务端生效

普通用户的姿势目录 SHALL 只包含全身单人与半身单人；受限体系（性感系、双人）
SHALL 仅对携带管理员凭证的请求开放，越权请求 SHALL 返回 403。

#### Scenario: 普通用户看不到受限体系
WHEN 未携带管理员凭证请求 `/api/pose/catalog`
THEN 返回的体系列表不含性感系与双人。

#### Scenario: 越权提交被拒
WHEN 普通用户提交受限姿势的 `poseId`
THEN 服务端返回 403，且不产生生成任务。

### Requirement: 失败必须说明阶段与原因

换姿势流程 SHALL 在闸门、拆分、生成、合成任一阶段失败时返回该阶段与原因，
SHALL NOT 返回成功状态或静默降级。

#### Scenario: 多人照片被挡
WHEN 普通用户上传含 2 人的照片并选全身
THEN 第一步即返回 `multiple_people` 并给出可操作文案。

#### Scenario: 合成降级要标注
WHEN 背景补全走模糊兜底
THEN 结果元数据带 `degraded:"background"`，界面显示「背景补全为近似」。

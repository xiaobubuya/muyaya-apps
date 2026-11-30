# Tasks: 换姿势（背景不变）

## 1. 姿势库
- [ ] 1.1 `scripts/import-poses.mjs`：拉 `pose-zh.json`，按 tier 下载缩略图与原图到 `pose/`。
- [ ] 1.2 生成 `pose/manifest.json`（system/category/angle/tier + 检索字段）。
- [ ] 1.3 标准系上半身裁切图生成（普通用户半身参考）。
- [ ] 1.4 受限体系打 tier=admin，人工过一遍分类名。

## 2. 后端
- [x] 2.1 `GET /api/pose/catalog`，按 `X-Admin-Key` 过滤体系。
- [x] 2.2 闸门：body-seg 人数 + bbox 构图 + 分辨率 + detectFaces。
- [x] 2.3 背景板：CLI `select.subject` → `select.modify.expand` → `edit.contentAwareFill`。
- [x] 2.4 SenseNova 双图生成（绿幕 prompt + 竖版 size）。
- [x] 2.5 合成：抠图、几何对齐、Lab 颜色匹配、接触阴影（sharp）。
- [x] 2.6 异步任务 `POST /api/pose/swap` + `GET /api/pose/swap/:id`，串行队列。
- [x] 2.7 输出目录 `/var/www/muyaya/_gen/pose/` + 24h 清理。
- [ ] 2.8 降级与错误码（policy / timeout / degraded）。

## 3. 前端
- [x] 3.1 面板第三栏「姿势」，三步向导 + 步骤条。
- [x] 3.2 姿势网格：体系/分类/视角/搜索，懒加载，2–3 列。
- [x] 3.3 生成选项（背景锁定、服装、尺寸）+ 阶段进度 + 取消。
- [x] 3.4 结果对比滑块 + 下载 + 重生成 + 降级角标。
- [x] 3.5 管理员模式：设置入口、密钥存储、受限体系显隐、越权提示。
- [ ] 3.6 移动端布局与键盘操作。

## 4. 验收
- [ ] 4.1 全身照片换站姿，背景像素不变（蒙版外 SSIM 局部校验）。
- [ ] 4.2 半身照片换半身姿势，构图仍为半身。
- [x] 4.3 普通用户目录不含受限体系；越权 403。
- [x] 4.4 四阶段失败均有明确阶段与原因。
- [ ] 4.5 端到端 P90 ≤ 45s。

#!/usr/bin/env bash
# 部署 AI 姿势图库（ai-pose-gallery-zh）到 /var/www/pose
# 用法：bash scripts/deploy-pose-gallery.sh
# 前提：图片已拉全（thumbs 1439 + img 1439），nginx 已配置 pose.muyaya.world
set -euo pipefail

SRC=${SRC:-/root/repos/ai-pose-gallery-zh}
DST=${DST:-/var/www/pose}

[ -d "$SRC" ] || { echo "缺少源目录: $SRC" >&2; exit 1; }

# 完整性校验
thumbs=$(find "$SRC/thumbs" -name '*.jpg' 2>/dev/null | wc -l)
imgs=$(find "$SRC/img" -name '*.png' 2>/dev/null | wc -l)
echo "缩略图: $thumbs / 1439   原图: $imgs / 1439"
[ "$thumbs" -ge 1439 ] || echo "⚠️ 缩略图不全，先拉完再部署"
[ "$imgs" -ge 1439 ] || echo "⚠️ 原图不全，先拉完再部署"

mkdir -p "$DST"
rsync -a --delete \
  --exclude='.git' --exclude='scripts' --exclude='docs' \
  "$SRC"/ "$DST"/

chown -R www-data:www-data "$DST" 2>/dev/null || true
chmod -R a+r "$DST"
echo "✅ 已部署到 $DST（$(du -sh "$DST" | cut -f1)）"
echo "nginx 配置就绪后：certbot --nginx -d pose.muyaya.world"

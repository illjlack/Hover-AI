#!/usr/bin/env bash
# docs/ 快照。docs/ 整个目录在 git 里是 untracked（git ls-files docs/ 只有 VERIFIED-FACTS.md），
# 一次误编辑就可能永久丢失。本脚本是那份内容的手动兜底。
#
# 用法：
#   bash scripts/snapshot-docs.sh            # 做一次快照
#   bash scripts/snapshot-docs.sh --list     # 列出已有快照
#   bash scripts/snapshot-docs.sh --verify   # 把最新快照解到临时目录，逐个比对 md5
#
# 保留策略：最多保留最近 10 份，更旧的自动删除（防止 tmp/ 无限增长）。

set -euo pipefail
cd "$(dirname "$0")/.."

SNAP_DIR=tmp
PREFIX=docs-snapshot
KEEP=10

case "${1:-}" in
  --list)
    ls -lht "$SNAP_DIR/$PREFIX"*.tar.gz 2>/dev/null || echo "（还没有快照）"
    exit 0
    ;;
  --verify)
    latest=$(ls -t "$SNAP_DIR/$PREFIX"*.tar.gz 2>/dev/null | head -1)
    [ -n "$latest" ] || { echo "✗ 没有快照可校验"; exit 1; }
    tmpd=$(mktemp -d)
    trap 'rm -rf "$tmpd"' EXIT
    tar -xzf "$latest" -C "$tmpd"
    bad=0
    while IFS= read -r f; do
      if ! cmp -s "$f" "$tmpd/$f"; then
        echo "✗ 差异：$f"
        bad=$((bad + 1))
      fi
    done < <(tar -tzf "$latest" | grep -E '\.(md|json|ts|mjs)$' | grep -v '/$')
    if [ "$bad" -eq 0 ]; then
      echo "✓ 快照 $latest 与当前文件逐字节一致"
    else
      echo "✗ $bad 个文件与快照不同（可能是有意的改动，也可能是误改）"
      exit 1
    fi
    exit 0
    ;;
esac

ts=$(date +%Y%m%d-%H%M%S)
out="$SNAP_DIR/$PREFIX-$ts.tar.gz"
mkdir -p "$SNAP_DIR"

tar -czf "$out" docs/ package.json tsconfig.json tsconfig.scripts.json scripts/ src/ test/ 2>/dev/null

echo "✓ 快照：$out（$(du -h "$out" | cut -f1)）"
echo "  内容：$(tar -tzf "$out" | grep -cvE '/$') 个文件"

# 保留最近 KEEP 份
old=$(ls -t "$SNAP_DIR/$PREFIX"*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) || true)
if [ -n "$old" ]; then
  echo "$old" | while IFS= read -r f; do
    rm -f "$f"
    echo "  清理旧快照：$(basename "$f")"
  done
fi

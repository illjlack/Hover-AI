#!/usr/bin/env bash
# hover-ai 本地安装「提示」脚本（设计 05 §8.2 / §8.3）。
#
# ⚠ 设计取舍（有意为之，不是没写完）：
#   本脚本**只打印需要用户手动执行的安装命令，自己不执行安装**。理由三条：
#   1. 05 §8.2 的触发场景是「市场安装失败，必须手工 vsix」——这里需要人判断要不要装、装哪一个；
#   2. 「装到哪个扩展宿主」是环境相关的：客户端是 Windows、通过 Remote-SSH 连 development-host，
#      扩展必须装在**远程**。在哪个终端里、用哪个 code CLI 装，脚本猜不准；猜错会装到本地 Windows
#      侧或另一个 extensions-dir，事后很难察觉；
#   3. 实测 `code --install-extension <marketplace-id>` 在本环境不可靠（报 [object Object]），
#      `--extensions-dir` 也不被支持（Ignoring option），脚本没法做隔离安装来自证正确。
#   因此：脚本负责「选最新包 + 校验 sha256 + 给出可直接粘贴的命令」，执行留给用户。
#   退出码恒为 0（它是提示脚本，不是执行脚本）；唯一的非 0 是找不到 .vsix（先跑 npm run package）。
#
# 用法：
#   npm run install:local
#   bash scripts/install-local.sh
#   bash scripts/install-local.sh --check   # 额外提示安装后的验收步骤

set -euo pipefail
cd "$(dirname "$0")/.."

CHECK=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    -h|--help)
      # 只打文件头部的注释块（遇到第一行非注释即停）
      awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
      exit 0
      ;;
    *)
      echo "错误：未知参数 ${arg}。支持 --check / --help。" >&2
      exit 1
      ;;
  esac
done

# ---------- 1. 找最新的 .vsix ----------
# 优先 release/*.vsix（package.sh 的产物目录），其次仓库根的 *.vsix（手工放进去的情况）。
# 全程按修改时间倒序取第一个；不用 ls -v（版本号排序在带 +构建号时会错位）。
LATEST=""
for dir in release .; do
  if [ -d "$dir" ]; then
    # find -maxdepth 1 只看本层（. 不会进 release/）；%T@ 是秒级时间戳，sort -rn 取最新
    found="$(find "$dir" -maxdepth 1 -type f -name '*.vsix' -printf '%T@ %p\n' 2>/dev/null \
      | sort -rn | head -1 | cut -d' ' -f2- || true)"
    if [ -z "$LATEST" ]; then
      LATEST="$found"
    elif [ -n "$found" ]; then
      # 两个目录都有时，比较两者时间戳取较新者
      newest="$(printf '%s\n%s\n' "$LATEST" "$found" \
        | while IFS= read -r f; do printf '%s %s\n' "$(stat -c '%Y' "$f")" "$f"; done \
        | sort -rn | head -1 | cut -d' ' -f2-)"
      if [ -n "$newest" ]; then LATEST="$newest"; fi
    fi
  fi
done

if [ -z "$LATEST" ] || [ ! -f "$LATEST" ]; then
  echo "错误：没有找到任何 .vsix 包（看过 release/*.vsix 与当前目录 *.vsix）。" >&2
  echo "先跑 npm run package 生成安装包，再执行本脚本。" >&2
  exit 1
fi

ABS="$(cd "$(dirname "$LATEST")" && pwd)/$(basename "$LATEST")"

# ---------- 2. 打印文件名与 sha256 ----------
echo "将使用的安装包："
echo "  文件：${ABS}"
echo "  大小：$(stat -c '%s' "$ABS") 字节"
echo "  修改：$(date -r "$ABS" '+%Y-%m-%d %H:%M:%S')"
if command -v sha256sum >/dev/null 2>&1; then
  SUM="$(sha256sum "$ABS" | cut -d' ' -f1)"
  echo "  sha256：${SUM}"
  if [ -f release/SHA256SUMS.txt ]; then
    if grep -q "$SUM" release/SHA256SUMS.txt; then
      echo "  清单核对：release/SHA256SUMS.txt 中有这条记录（一致）"
    else
      echo "  清单核对：release/SHA256SUMS.txt 中**没有**这条（可能是手工放入的包，或清单被改过）"
    fi
  else
    echo "  清单核对：release/SHA256SUMS.txt 不存在（还没通过 npm run package 打包过？）"
  fi
else
  echo "  sha256：（本机没有 sha256sum，跳过）"
fi
echo

# ---------- 3. 检查 code / codium，打印手动命令 ----------
CODE_BIN="$(command -v code 2>/dev/null || true)"
CODIUM_BIN="$(command -v codium 2>/dev/null || true)"

echo "可用的编辑器 CLI："
if [ -n "$CODE_BIN" ]; then echo "  code   → ${CODE_BIN}"; fi
if [ -n "$CODIUM_BIN" ]; then echo "  codium → ${CODIUM_BIN}"; fi
if [ -z "$CODE_BIN" ] && [ -z "$CODIUM_BIN" ]; then
  echo "  （未找到 code / codium）"
fi
echo

echo "请**手动**执行下面之一（本脚本不会替你装）："
echo
if [ -n "$CODE_BIN" ]; then
  echo "  code --install-extension \"${ABS}\" --force"
else
  echo "  code --install-extension \"${ABS}\" --force      # 先确认 code 在 PATH 上"
fi
if [ -n "$CODIUM_BIN" ]; then
  echo "  codium --install-extension \"${ABS}\" --force"
fi
echo
echo "关键提醒（05 §8.2）：客户端是 Windows、经 Remote-SSH 连 development-host，扩展要装在**远程**，不是本地。"
echo "请在有 development-host 侧的 Remote 终端里执行上面的命令；--force 用于覆盖同版本或残留目录。"
echo "安装后需要执行命令面板的 Developer: Reload Window（不 reload 不会激活）。"
echo

if [ "$CHECK" -eq 1 ]; then
  echo "安装后的验收步骤（05 §8.2）："
  echo "  1. code --list-extensions --show-versions | grep hover-ai"
  echo "  2. 命令面板 → Hover AI: 设置网关令牌（扩展宿主不继承 shell 的 ANTHROPIC_AUTH_TOKEN）"
  echo "  3. 命令面板 → Hover AI: 诊断环境与网关（Node 版本 / 网关可达 / 令牌有效 / 缓存可写 四项全绿）"
  echo "  4. 打开任意 .cpp 文件，悬停函数名"
  echo
fi

echo "M1 阶段说明：CLI 不装扩展也能直接用，例如"
echo "  npm run cli -- explain /path/to/file.cpp:123"
echo "  npm run cli -- explain --symbol SomeFunc --file /path/to/file.cpp --dry-run"
echo "扩展侧（悬停）要等 M2 的 extension.ts 真正接上，M1 的可用路径是 CLI。"

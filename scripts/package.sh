#!/usr/bin/env bash
# hover-ai 打包（设计 05 §3.3 的七步 + §8.1）。
#
# 用法：
#   npm run package                 # 完整流程（含版本号自增）
#   npm run package -- --no-bump    # 不改 package.json 的版本与 CHANGELOG，仅用当前版本打包
#   bash scripts/package.sh         # 等价
#
# 步骤（顺序有意义，任一步失败即 exit 1）：
#   0. 前置检查：package.json / node_modules / 必需命令
#   1. npm run check        —— 类型检查（src 与 scripts 两套 tsconfig）
#   2. npm test             —— 单元测试（scripts/run-tests.mjs，零测试也算失败）
#   3. bump 版本            —— 05 §3.3 第 3 步：同版本 vsix 重复安装会静默成功并留旧目录，
#                              故每次打包必须换一个版本号；--no-bump 时跳过（自担风险）
#                              **必须在 build 之前**：esbuild 把版本号硬编码进 dist/
#                              （define:__HOVER_AI_VERSION__），顺序反了包内版本号会自相矛盾
#   4. npm run build        —— esbuild 产出 dist/ 与 media/（此时 package.json 已是新版）
#   5. npm run verify:dist  —— 断言产物齐备、无 D5 违规；并断言 dist 内版本号与 package.json 一致
#   6. vsce package         —— --no-dependencies（运行时副本走 dist/vendor，见 05 §2.2）
#   7. 解包冒烟             —— vendor 与四个 wasm 必须都在（05 §3.3 第 6 步：最容易漏的两件）
#   8. 凭据扫描             —— vsix 内不得含令牌/凭据文件（scripts/check-vsix-secrets.mjs）
#   9. 产物新鲜度自检        —— 包内关键产物与 README 必须与工作树逐字节一致
#                              （scripts/check-release-freshness.mjs；README 这类不经构建的
#                              文件最容易「源码改了包还是旧的」，且没有编译步骤会提醒）
#  10. sha256 记录          —— 写入 release/SHA256SUMS.txt（同名旧行替换，各版本历史保留）
#
# 注意：release/ 与 media/tree-sitter*.wasm 由 .gitignore 排除（*.vsix 单独排除），本脚本不改 .gitignore；
#       media/panel.svg / panel.css / panel.js 是手写源码，已入库，不在此列。
#       若某天这些规则被移出 .gitignore，打包产物会以 untracked 身份出现在 git status 里，需人工处理。

set -euo pipefail
cd "$(dirname "$0")/.."

NO_BUMP=0
for arg in "$@"; do
  case "$arg" in
    --no-bump) NO_BUMP=1 ;;
    -h|--help)
      # 只打文件头部的注释块（遇到第一行非注释即停）
      awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
      exit 0
      ;;
    *)
      echo "错误：未知参数 ${arg}。支持 --no-bump / --help。" >&2
      exit 1
      ;;
  esac
done

die() {
  echo "错误：$*" >&2
  exit 1
}

step() {
  echo
  echo "=== $* ==="
}

# ---------- 0. 前置检查 ----------
step "0/10 前置检查"
[ -f package.json ] || die "当前目录（$(pwd)）没有 package.json。本脚本必须在 hover-ai 仓库根执行（npm run package 会自动切到仓库根）。"
[ -d node_modules ] || die "node_modules 不存在。先在仓库根执行 npm ci（或 npm install）安装依赖，再重试。"

for cmd in node npm unzip sha256sum; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令 ${cmd}。node/npm 需要 Node >= 22；unzip 与 sha256sum 用于解包冒烟与校验和记录。"
done

# 05 §3.3：直接用本地 bin，不经 npx（实测 npx 会解析到旧版 vsce，且没有 --skip-license）
VSCE=./node_modules/.bin/vsce
[ -x "$VSCE" ] || die "找不到 ${VSCE}。确认已 npm ci，且 @vscode/vsce 在 devDependencies 里。"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node 版本过低（当前 $(node --version)），package.json 的 engines 要求 >=22。用 nvm/系统包升级 node。"

# ---------- 1. 类型检查 ----------
step "1/10 类型检查（npm run check）"
npm run check || die "类型检查失败。按上面的 tsc 报错修好 src/ 或 scripts/ 后再打包；esbuild 不做类型检查，这一步不能跳。"

# ---------- 2. 单元测试 ----------
step "2/10 测试资源与单元测试（npm test）"
# A clean checkout has no generated Tree-sitter runtime or grammar WASMs.
# Build them before the tests; step 4 rebuilds after any version bump.
npm run build || die "无法生成测试用的 Tree-sitter 资源。"
npm test || die "单元测试未通过（或一条测试都没跑到，run-tests.mjs 会把它判为失败）。修好测试再打包。"

# ---------- 3. 版本号 ----------
# **顺序很重要：bump 必须在 build 之前。**
#
# `esbuild.mjs` 用 `define: { __HOVER_AI_VERSION__: JSON.stringify(pkg.version) }`
# 把版本号**硬编码**进 `dist/`（运行期不读 package.json）。如果 build 先跑、bump 后跑，
# dist 里注入的就是**上一版**的版本号，而 vsix 的 package.json 是新版——包内自相矛盾，
# 启动日志会打错版本。
#
# 历史包 0.3.0–0.3.3 全都恰好一致，是因为它们的 dist 在**下一次** build 时被已 bump 的
# package.json 重编过——那是巧合，不是正确性。0.3.4 第一次暴露出来
# （dist 注入 0.3.3 / package.json 0.3.4），见 `docs/notes/commander-open-issues.md` §48。
#
# 另一个后果：bump 后再 build，`package.json` 不会比 dist 新，
# `npm run check:release` 的「dist 比构建输入旧」补充检查才不会**每次必红**（一个每次
# 必红的检查等于没有检查）。
step "3/10 版本号"
if [ "$NO_BUMP" -eq 1 ]; then
  echo "已跳过版本号自增（--no-bump）。注意：05 §3.5 要求每次分发版本唯一，同版本 vsix 重复安装会静默成功并留下旧目录。"
else
  # 05 §3.3 / §3.5：里程碑发布前用 --minor，同一里程碑内重打包用 --patch。
  # 这里默认 --patch；里程碑封版请先手工跑 node scripts/bump-version.mjs minor --build。
  node scripts/bump-version.mjs patch || die "版本号自增失败（package.json 未被改动）。按报错修好 package.json 的 version 字段后重试。"
fi
VER="$(node -p 'require("./package.json").version')"
[ -n "$VER" ] || die "读不到 package.json 的 version。"

# ---------- 4. 构建 ----------
step "4/10 构建（npm run build）"
npm run build || die "esbuild 构建失败。先单独跑 npm run build 看完整报错。"

# ---------- 5. 产物自检 ----------
step "5/10 产物自检（npm run verify:dist）"
npm run verify:dist || die "产物自检未通过（缺文件或 D5 违规）。按上面的提示修好后再打包，不要带着残缺产物发版。"

# 断言 dist 里的版本号与本版一致。上面改了顺序是对的，但「顺序对了」是**约定**，
# 这条断言把它变成**检查**：将来有人把 bump 挪回 build 之后，这里会立刻拦住。
# 用一个不可能出现在别处的探针字面量，避免把普通字符串里的 "0.3.x" 误当版本号。
DIST_VER="$(grep -oE '"'"${VER}"'"' dist/extension.js | head -1 | tr -d '"' || true)"
[ "$DIST_VER" = "$VER" ] \
  || die "dist/extension.js 里注入的版本号不是 ${VER}（实际 ${DIST_VER:-未找到}）。esbuild.mjs 的 define:__HOVER_AI_VERSION__ 必须在 bump 之后运行——检查本脚本的步骤顺序。"

# ---------- 6. 打包 ----------
step "6/10 vsce package（${VER}）"
mkdir -p release
OUT="release/hover-ai-${VER}.vsix"
if [ -e "$OUT" ]; then
  die "${OUT} 已存在。05 §3.5 规定版本号绝不复用；删掉旧包（或先把旧包移出 release/）并换新版本号后再打包。"
fi

# --no-dependencies：运行时副本走 dist/vendor/，不依赖 node_modules（05 §2.2 / §3.3）
# --allow-missing-repository：package.json 无 repository 字段，本地工具不建公开仓库
# --skip-license：license 写的是 SEE LICENSE IN LICENSE 而根目录暂无 LICENSE，
#                 不加会在交互式终端里停下来等 [y/N]（见 05 §3.3 实测注）
# --no-rewrite-relative-links：vsce 4.1 默认会把 README 里的相对链接改写成本仓库的
#                 GitHub/GitLab 地址；本仓库没有 remote（git remote -v 为空）、
#                 package.json 也无 repository，于是它直接抛错退出。README 里有
#                 `docs/install.md` / `CHANGELOG.md` 这类相对链接，改写成公网地址
#                 本来也没有意义（仓库不存在），保留相对链接即可。
#                 2026-11-29 首次触发：0.3.9 打包时 README 还没有这些链接。
"$VSCE" package \
  --no-dependencies \
  --allow-missing-repository \
  --skip-license \
  --no-rewrite-relative-links \
  --out "$OUT" \
  || die "vsce package 失败。常见原因：.vscodeignore/.gitignore 把 dist/ 或 media/ 排除了；先看上面 vsce 的 DONE/WARNING 行。"

[ -s "$OUT" ] || die "vsce 报告成功但 ${OUT} 不存在或为空。"

# ---------- 7. 解包冒烟 ----------
step "7/10 解包冒烟"
# 05 §3.3：用 grep -cE 计数断言；文件缺失时 grep 返回 1，触发 set -e，不会被空目录误判为通过
HITS="$(unzip -l "$OUT" | grep -cE 'vendor/tree-sitter\.cjs|media/.*\.wasm' || true)"
[ "${HITS:-0}" -ge 5 ] \
  || die "${OUT} 里 vendor/tree-sitter.cjs 与 media/*.wasm 不全（命中 ${HITS} 处，至少应有 5 处：1 个 vendor + 4 个 wasm）。检查 .vscodeignore 是否排除了 dist/vendor 或 media。"

# ---------- 8. 凭据扫描 ----------
step "8/10 凭据扫描"
# 为什么放在第 8 步（校验和之前）：**sha256 一旦写进 SHA256SUMS.txt，这个包就"登记在册"了**。
# 若先记录再发现包里有凭据，清单里就留下一行指向一个不可分发的产物，还得回头解释。
# 所以先扫、后记。
#
# 为什么必须在这里调、而不能只靠 `npm run check:secrets` 手工跑：
# 「靠人记得跑」的检查等于没有检查。`.gitignore` 管「进不进 git」，`.vscodeignore`
# 管「进不进 vsix」，两个独立泄露面；而 vsce 默认只排除无扩展名文件，令牌改名成
# `api-key.txt` 或 `.env` 就会被静默打进包。这一步是唯一能兜住的地方。
#
# 退出码三态（见 scripts/check-vsix-secrets.mjs）：0 干净 / 1 有命中 / 2 无法扫描。
# **2 也必须 die**：扫不了不等于干净，放过去就是假绿。
#
# **`|| SEC_CODE=$?` 这个写法不是风格问题，是必需的**：本脚本是 `set -euo pipefail`，
# 直接写 `node ...` 后在下一行取 `$?`，只要 node 返回非零（= 真检测到凭据的路径！）
# shell 就先退出了，`SEC_CODE=$?` 那行永远不执行——最需要正确报错的分支反而哑掉。
# 已实测：不加 `|| ...` 时脚本以 1 退出且无任何输出，用户完全不知道发生了什么。
# `|| SEC_CODE=$?` 把失败"接住"成一个普通赋值，`set -e` 就不会触发。
SEC_CODE=0
node scripts/check-vsix-secrets.mjs --vsix "$OUT" >/dev/null 2>&1 || SEC_CODE=$?
if [ "$SEC_CODE" -ne 0 ]; then
  # 重跑一次并放出完整输出，让用户看到具体命中了哪个文件、什么原因。
  node scripts/check-vsix-secrets.mjs --vsix "$OUT" || true
  if [ "$SEC_CODE" -eq 1 ]; then
    die "${OUT} 里发现疑似凭据（见上面的清单）。这个包不得分发：把它从 .vscodeignore 排除后重新打包。"
  fi
  die "凭据扫描无法执行（退出码 ${SEC_CODE}）。扫不了不等于干净，请先修好 scripts/check-vsix-secrets.mjs 的环境依赖（需要 unzip）。"
fi
echo "凭据扫描通过：包内未发现凭据。"

# ---------- 9. 产物新鲜度自检 ----------
step "9/10 产物新鲜度自检（check:release）"
# 为什么要在这里跑：vsce 打包时会把 README.md、data/glossary.json 等**不经构建**的文件
# 原样放进包。这类文件最容易出现「源码改了、包还是旧的」，而且没有任何编译步骤会提醒。
# check:release 逐字节比对包内副本与工作树，把这条防线从「靠人记得跑」变成「打包流程的一步」。
#
# 退出码语义（见 scripts/check-release-freshness.mjs）：0 一致 / 1 包过期 / 2 没有包。
# 正常走到这一步不可能没有包（上面 vsce 刚成功），所以只把非 0 一律当失败处理。
#
# 与第 8 步同样必须用 `|| CR_CODE=$?` 接住——`set -e` 下直接取 `$?` 会在赋值前退出。
CR_CODE=0
node scripts/check-release-freshness.mjs >/dev/null 2>&1 || CR_CODE=$?
if [ "$CR_CODE" -ne 0 ]; then
  node scripts/check-release-freshness.mjs || true
  die "刚打出的 ${OUT} 与工作树不一致（退出码 ${CR_CODE}）。这不应该发生——检查 .vscodeignore 是否漏了某个文件，或打包期间是否有进程改了工作树。"
fi
echo "新鲜度自检通过：包内关键产物与 README 均与工作树逐字节一致。"

# ---------- 10. 校验和 ----------
step "10/10 校验和"
HASH="$(sha256sum "$OUT" | cut -d' ' -f1)"
SIZE="$(stat -c '%s' "$OUT")"
SUMS=release/SHA256SUMS.txt
# 一个文件名只留一行：同版本重复打包（只在 --no-bump 下可能）会生成不同 sha256
# （vsix 内含打包时间），若按 sha 去重就会给同一文件名留下两行，清单自相矛盾。
# 这里先剔掉同名旧行再追加，其它版本的历史行原样保留。
if [ -f "$SUMS" ]; then
  TMP_SUMS="$(mktemp)"
  grep -v -F "  hover-ai-${VER}.vsix" "$SUMS" >"$TMP_SUMS" || true
  mv "$TMP_SUMS" "$SUMS"
fi
echo "${HASH}  hover-ai-${VER}.vsix" >>"$SUMS"
echo "已在 release/SHA256SUMS.txt 记录（同名旧行已替换）。"

echo
echo "打包完成："
echo "  vsix : $(pwd)/${OUT}（${SIZE} 字节）"
echo "  sha256: ${HASH}"
echo "  清单 : $(pwd)/release/SHA256SUMS.txt"
echo
echo "下一步：npm run install:local 查看安装命令（本仓库不会自动安装扩展）。"

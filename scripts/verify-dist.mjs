// 构建后自检（package.sh 第 2.5 步）：D5 + 随包资源齐备。
// 只扫构建产物，不扫源码——D5 的源码侧由 test/unit/architecture.test.ts 负责。
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

/** @type {string[]} */
const errors = [];

/**
 * 检查文件存在且非空。返回大小；失败时把错误收进 errors 并返回 null。
 * @param {string} file 相对仓库根的路径
 * @param {string} fix 修复建议（中文）
 */
async function requireNonEmptyFile(file, fix) {
  try {
    const st = await stat(file);
    if (!st.isFile()) {
      errors.push(`${file} 不是普通文件。${fix}`);
      return null;
    }
    if (st.size === 0) {
      errors.push(`${file} 是空文件（0 字节）。${fix}`);
      return null;
    }
    return st.size;
  } catch {
    errors.push(`${file} 不存在。${fix}`);
    return null;
  }
}

/** @param {string} file */
async function readText(file) {
  return readFile(file, 'utf8');
}

/**
 * 检查产物文本里是否出现某个模块名的 CJS value require（单双引号都算）。
 * @param {string} text
 * @param {string} name
 */
function hasCjsRequire(text, name) {
  return (
    text.includes(`require("${name}")`) ||
    text.includes(`require('${name}')`)
  );
}

async function main() {
  // 0. dist/ 必须存在：不存在时后面的逐条断言只会给出一堆「文件不存在」，先说清根因
  try {
    const st = await stat('dist');
    if (!st.isDirectory()) {
      throw new Error('not a directory');
    }
  } catch {
    console.error('错误：构建产物目录 dist/ 不存在。先跑 npm run build 再执行本脚本。');
    process.exit(1);
  }

  // 1. dist/extension.js
  await requireNonEmptyFile(
    'dist/extension.js',
    '先跑 npm run build（它会构建 src/extension.ts 到 dist/extension.js）。'
  );

  // 2. dist/cli.js 且首行 shebang
  const cliSize = await requireNonEmptyFile(
    'dist/cli.js',
    '先跑 npm run build（它会构建 src/cli.ts 到 dist/cli.js）。'
  );
  if (cliSize !== null) {
    const cli = await readText('dist/cli.js');
    const firstLine = (cli.split('\n', 1)[0] ?? '').replace(/\r$/, '');
    if (firstLine !== '#!/usr/bin/env node') {
      errors.push(
        `dist/cli.js 首行不是 "#!/usr/bin/env node"（实际：${JSON.stringify(firstLine)}）。` +
          '检查 esbuild.mjs 里 cli 入口的 banner.js 是否还在，然后重新 npm run build。'
      );
    }
  }

  // 3. dist/vendor/tree-sitter.cjs
  await requireNonEmptyFile(
    'dist/vendor/tree-sitter.cjs',
    '这是 web-tree-sitter 的运行时副本（D5：运行期从这里加载，不从 bundle 内联）。' +
      '检查 esbuild.mjs 的 copyAssets()，或确认已安装 web-tree-sitter@0.25.10（包内文件名是 tree-sitter.cjs）。'
  );

  // 4. media/ 四个 wasm
  const wasms = [
    'media/tree-sitter.wasm',
    'media/tree-sitter-c.wasm',
    'media/tree-sitter-cpp.wasm',
    'media/tree-sitter-typescript.wasm'
  ];
  for (const w of wasms) {
    await requireNonEmptyFile(
      w,
      '这是 esbuild.mjs 的 copyAssets() 从 node_modules/ 复制的产物；' +
        '确认对应 devDependency 已安装（web-tree-sitter / tree-sitter-c / tree-sitter-cpp / tree-sitter-typescript），然后重新 npm run build。'
    );
  }

  // 4.5 media/ 面板三件套（panel.css / panel.js 是手工源文件，不在 esbuild 产物里）
  const panelAssets = ['media/panel.svg', 'media/panel.css', 'media/panel.js'];
  const panelFix =
    '这是 src/vscode/panel.ts 的 localResourceRoots 与 viewsContainers.icon 依赖的随包资源；' +
    '缺失会导致面板白屏或图标消失；确认 media/ 未被误删，然后重新打包。';
  for (const asset of panelAssets) {
    await requireNonEmptyFile(asset, panelFix);
  }

  // 5 / 6. 扫 dist/*.js 的 value require
  const jsFiles = (await readdir('dist'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join('dist', f));

  for (const file of jsFiles) {
    const text = await readText(file);
    if (hasCjsRequire(text, 'web-tree-sitter')) {
      errors.push(
        `${file} 里出现了 require("web-tree-sitter")（D5 违规）。` +
          '说明源码把 web-tree-sitter 写成了 value import，或 esbuild.mjs 的 external 丢了它：' +
          '改成 import type，并确认 external: [\'vscode\', \'web-tree-sitter\']，运行期从 dist/vendor 加载。'
      );
    }
    // extension.js 允许 require("vscode")（由扩展宿主提供）；其余产物出现就是 CLI 混进了宿主依赖
    if (path.basename(file) !== 'extension.js' && hasCjsRequire(text, 'vscode')) {
      errors.push(
        `${file} 里出现了 require("vscode")——cli.js 等非扩展产物不能依赖 vscode 模块。` +
          '说明 CLI 的依赖链里引入了 src/vscode 或 extension 相关代码：把 vscode 依赖从 CLI 路径上拆掉，然后重新 npm run build。'
      );
    }
  }

  if (errors.length > 0) {
    console.error(`verify-dist 失败（${errors.length} 项）：`);
    for (const e of errors) {
      console.error(`- ${e}`);
    }
    process.exit(1);
  }

  console.log(
    `verify-dist 通过：dist/extension.js、dist/cli.js（shebang）、dist/vendor/tree-sitter.cjs、` +
      `media/ 四个 wasm 与 media/panel.{svg,css,js} 齐备；` +
      `${jsFiles.length} 个 dist/*.js 无 web-tree-sitter value require、非扩展产物无 vscode 依赖。`
  );
}

await main();

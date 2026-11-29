// hover-ai 构建脚本：扩展 + CLI 两个入口（CJS 产物）；web-tree-sitter 运行时与语法 wasm 走随包副本
import { build, context } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const require_ = createRequire(import.meta.url);
const pkg = require_('./package.json');

const watch = process.argv.includes('--watch');
const probe = process.argv.includes('--probe');
const outDir = 'dist';

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'linked',
  // web-tree-sitter 必须 external（实测内联会挂），运行期从 dist/vendor 加载副本
  external: ['vscode', 'web-tree-sitter'],
  // 版本号注入产物：启动日志要打印版本，不能在运行期去读 package.json
  define: { __HOVER_AI_VERSION__: JSON.stringify(pkg.version) },
  logLevel: 'info'
};

// --probe：构建探针扩展（§4.4 的验证路线），产物落在 test/probe/out/，不进 dist/ 与 release/
const entries = probe
  ? [{ in: 'test/probe/probe.ts', out: 'test/probe/out/probe.js' }]
  : [
      { in: 'src/extension.ts', out: `${outDir}/extension.js` },
      { in: 'src/cli.ts', out: `${outDir}/cli.js`, banner: { js: '#!/usr/bin/env node' } },
      { in: 'src/diff-notes-cli.ts', out: `${outDir}/diff-notes.js`, banner: { js: '#!/usr/bin/env node' } }
    ];

// 包名 → 包内 wasm 文件名。三个 grammar 包只在 npm 包根目录带一个 wasm（0.22.3 及更早不带，D3）
const GRAMMARS = [
  ['tree-sitter-cpp', 'tree-sitter-cpp.wasm'],
  ['tree-sitter-c', 'tree-sitter-c.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-typescript.wasm']
];

async function copyAssets() {
  await mkdir(`${outDir}/vendor`, { recursive: true });
  // 0.25.10 的包内文件是 tree-sitter.cjs；0.27.x 已改名 web-tree-sitter.cjs（D1/T9 锁 0.25.10，故用前者）
  await copyFile('node_modules/web-tree-sitter/tree-sitter.cjs', `${outDir}/vendor/tree-sitter.cjs`);
  await copyFile('node_modules/diff/LICENSE', `${outDir}/vendor/diff-LICENSE`);
  await mkdir('media', { recursive: true });
  await copyFile('node_modules/web-tree-sitter/tree-sitter.wasm', 'media/tree-sitter.wasm');
  for (const [p, f] of GRAMMARS) {
    await copyFile(path.join('node_modules', p, f), path.join('media', f));
  }
}

if (watch) {
  // esbuild 0.24.2 实测：context().watch() 正常进入长驻监听（输出 "[watch] build finished, watching for changes..."）
  const ctxs = await Promise.all(
    entries.map((e) =>
      context({
        ...common,
        entryPoints: [e.in],
        outfile: e.out,
        ...(e.banner ? { banner: e.banner } : {})
      })
    )
  );
  await Promise.all(ctxs.map((c) => c.watch()));
  await copyAssets();
  console.log('[watch] 已进入监听；修改包依赖或 media 资源时需要重启本进程。');
} else {
  for (const e of entries) {
    await build({
      ...common,
      entryPoints: [e.in],
      outfile: e.out,
      ...(e.banner ? { banner: e.banner } : {})
    });
  }
  await copyAssets();
  console.log(`built ${entries.map((e) => e.out).join(', ')} + ${outDir}/vendor + media/*.wasm`);
}

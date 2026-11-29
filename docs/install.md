# 使用与开发指南

## 安装与升级

用 `Ctrl+Shift+P` 打开命令面板，运行 **扩展: 从 VSIX 安装…**（**Extensions: Install from VSIX…**），选择 `.vsix`。同一个 Hover AI 可以直接安装新版包升级。如果编辑器提示重新加载窗口，按提示操作。通过 Remote-SSH 浏览远端代码时，在远程窗口安装到工作区扩展宿主。

安装后从活动栏打开 **Hover AI**。也可以从悬停卡片点击「讲解面板」或「问一个问题」打开侧栏。

## 连接 AI

- **OpenAI**。运行 **Hover AI: 配置 AI 连接**，选 **OpenAI 官方（GPT）**，粘贴 API Key。默认模型是 `gpt-4.1-mini`。运行 **Hover AI: 选择 OpenAI 模型** 可搜索账户可见的候选模型，验证通过后切换。
- **内网网关**。在 **Hover AI: 配置 AI 连接** 中选择 **内网网关**。需要重新录入令牌时，运行 **Hover AI: 设置网关令牌**。请在用户设置中填写 `hoverAi.baseUrl` 和 `hoverAi.model`。网关地址填写服务根地址，省略末尾的 `/v1`。

命令录入的凭据存放在编辑器的安全存储中。生成讲解时，扩展会把所需的代码上下文发送给当前配置的 AI 服务。需要排查连接时，运行 **Hover AI: 诊断环境与网关**。

## 查看 C++ 调用关系

在函数的悬停卡片点击「查看调用关系」，或者将光标放在函数上后运行 **Hover AI: 查看调用关系**。侧栏分别显示调用方和被调函数。点调用位置跳转到调用行，点「跳到定义」打开被调函数的项目内定义。

调用关系依赖提供 C/C++ 调用层级的语言扩展。用 clangd 时，请打开对应 C/C++ 项目，确认 clangd 已索引项目并能读取 `compile_commands.json`。

## 查看 Git 改动说明

1. 从「源代码管理」打开 Git 差异，在 Hover AI 侧栏查看当前文件的改动块。也可以运行 **Hover AI: 解释当前差异** 打开对应视图。
2. 希望让编程助手随改动产出说明时，在目标 Git 仓库运行一次 **Hover AI: 启用 AI 改动说明**。该命令会准备本地辅助脚本并将用法写入该仓库的 `AGENTS.md`。让所用助手读取并遵循这段说明。
3. Hover AI 根据比较基准和改动内容匹配已有说明。改动块前方插入行时，已有说明仍可匹配内容相同的块。基准或块内容变化时，侧栏会按当前差异重新匹配。
4. 对需要额外讲解的未匹配块，点击「解释此块」，由当前配置的 AI 服务生成。

## 本地开发与打包

建议使用 Node.js 24 LTS。Windows 可以在 PowerShell 安装依赖、做类型检查和构建。

```sh
npm ci
npm run check
npm run build
npm run verify:dist
```

开发时可运行 `npm run build:watch`，用编辑器的扩展开发宿主加载本仓库。

完整测试和发布脚本请在 Linux 环境运行，Windows 可使用已配置的 WSL。部分既有测试依赖 Linux 文件权限、符号链接，以及 `zip`、`unzip` 和 `cmp`；发布脚本还需要 Bash 和 `sha256sum`。

```sh
npm test
npm run package -- --no-bump
```

上述命令用当前版本生成 `release/hover-ai-<版本>.vsix`。正式分发新版本时，运行 `npm run package`，它会递增补丁版本，构建并检查安装包，然后更新 `release/SHA256SUMS.txt`。历史版本或已存在的同名包可以放在仓库外归档。

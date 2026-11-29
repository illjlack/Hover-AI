# Hover AI

面向 C/C++ 项目的 Cursor 和 VS Code 扩展。在阅读陌生代码时，可以看符号讲解、追问设计意图、查看调用关系，也可以按块阅读 Git 改动。

## 能做什么

- **符号讲解与追问**。悬停函数、类或变量查看讲解，点击「问一个问题」打开侧栏。也可以选中一段 C/C++ 代码，右键选择 **Hover AI: 解释选中代码**。
- **C++ 调用关系**。在函数的悬停卡片上点「查看调用关系」，查看谁调用了它、它调用了谁。可跳到实际调用行，也可打开被调函数的项目内定义。使用 clangd 时，请让它加载项目的 `compile_commands.json`。
- **Git Diff 讲解**。从源代码管理打开文件差异，在 Hover AI 侧栏按块查看已匹配的说明。任意编程助手都可以提前写入说明。对未匹配的块，可点击「解释此块」按需调用当前 AI 服务。Diff 按文本匹配，也支持其他语言的文本改动。

扩展默认使用通用 C/C++ 项目背景。OpenHarmony 项目可以将相应工作区或文件夹的 `hoverAi.projectProfile` 设为 `openharmony`。

## 安装与配置

1. 在 Cursor 或 VS Code 的命令面板运行 **扩展: 从 VSIX 安装…**（**Extensions: Install from VSIX…**），选择安装包。升级时直接选择新版包。
2. 运行 **Hover AI: 配置 AI 连接**，选择 **OpenAI 官方（GPT）** 并粘贴 API Key 即可。需要切换模型时运行 **Hover AI: 选择 OpenAI 模型**。使用已有内网服务时，同一配置命令可以切换到 **内网网关**。
3. 打开一个 C/C++ 文件，把鼠标停在函数名上。遇到离线提示时，可运行 **Hover AI: 诊断环境与网关**。

安装、Diff 说明接入和开发打包见[使用与开发指南](docs/install.md)。

## 从源码开发

建议使用 Node.js 24 LTS。Windows 可以直接安装依赖、做类型检查和构建。完整测试请在 Linux 环境运行，具体前提见[开发指南](docs/install.md#本地开发与打包)。

```sh
npm ci
npm run check
npm run build
npm run verify:dist
```

源代码在 `src/`，侧栏资源在 `media/`，测试放在 `test/`，评估工具放在 `eval/`。打包后的 `.vsix` 放在 `release/`，Git 跟踪校验清单。

- [版本变更](CHANGELOG.md)

评估工具支持自备样本，通过 `hover-ai eval --set <样本文件>` 运行。

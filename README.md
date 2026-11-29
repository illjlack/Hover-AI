# Hover AI

面向 C/C++ 项目的 Cursor 和 VS Code 扩展。在阅读陌生代码时，可以看选区和符号讲解、追问设计意图、查看调用关系，或从 Git 历史了解选中代码为什么变成现在这样。

## 能做什么

- **选区和符号讲解**。选中 C/C++ 代码后，Hover AI 面板自动给出一句话结论、可跳转的关键代码和可展开的变量速查。可在普通选区、历史改动或悬停符号的讲解下继续追问。可将 Hover AI 移到右侧辅助栏，设置 `hoverAi.autoExplainSelection` 控制自动触发。
- **C/C++ 调用关系**。在识别出所属函数的普通选区讲解中点「调用关系」，或在函数的悬停卡片上点「查看调用关系」。可跳到实际调用行，也可打开被调函数的项目内定义。使用 clangd 时，请让它加载项目的 `compile_commands.json`。
- **提交改动讲解**。从 Git 提交图或文件时间线打开某次提交，选择 C/C++ 的红色删除行或绿色新增行。侧栏用当前提交的代码和说明解释前后变化，也可以右键点「解释这次提交的改动」。

要同时在两侧看讲解，可把 **Hover AI** 移到辅助侧栏，再从左侧活动栏打开 **Hover AI 左栏**。两个视图同步显示同一份讲解。

扩展默认使用通用 C/C++ 项目背景。OpenHarmony 项目可以将相应工作区或文件夹的 `hoverAi.projectProfile` 设为 `openharmony`。

## 安装与配置

1. 在 Cursor 或 VS Code 的命令面板运行 **扩展: 从 VSIX 安装…**（**Extensions: Install from VSIX…**），选择安装包。升级时直接选择新版包。
2. 运行 **Hover AI: 配置 AI 连接**，选择 **OpenAI 官方（GPT）** 并粘贴 API Key。连接 OpenAI 后，可以在同一菜单中「选择 OpenAI 模型」。使用已有内网服务时，可切换到 **内网网关**。
3. 打开一个 C/C++ 文件，选中几行代码或将鼠标停在函数名上。遇到离线提示时，在 **Hover AI: 配置 AI 连接** 中选择「诊断 AI 连接」。

安装、历史选区和开发打包见[使用与开发指南](docs/install.md)。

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

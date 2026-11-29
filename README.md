# Hover AI

Hover AI 是一个辅助阅读大型 C/C++ 项目的 VS Code 插件。把光标放在函数、方法或类名上，可以先通过悬停看简短解释，也可以在侧边讲解面板展开行为、实现细节和调用关系，再围绕当前符号追问。

## 安装与使用

1. 安装 Node.js 22 或更高版本。运行 `npm ci`，再用 `npm run package -- --no-bump` 构建 VSIX（Linux 或 Git Bash）。
2. 在 VS Code 扩展视图里选择 **从 VSIX 安装**。用 Remote-SSH 阅读代码时，安装到远程窗口对应的主机。
3. 在 VS Code 用户设置里填好 `hoverAi.baseUrl` 和 `hoverAi.model`。地址填 OpenAI 兼容网关的根地址，省略末尾的 `/v1`。远程扩展需要从远程主机访问该地址。
4. 运行 **Hover AI: 设置网关令牌**。默认通过 VS Code 的 SecretStorage 保存。还可以运行 **Hover AI: 诊断环境与网关** 查看连接状态。
5. 悬停在代码符号上，或在命令面板运行 **Hover AI: 打开讲解面板**。

插件会把用于解释的源码片段和追问发送到配置的网关。请使用获准接收项目源码的网关。

## 开发

```sh
npm ci
npm run check
npm run build
npm run verify:dist
npm test
```

- `src/core/` 负责符号解析、提示词、模型调用及缓存。
- `src/vscode/` 负责 VS Code 适配与面板交互。
- `media/` 是讲解面板的界面资源。
- `eval/` 保留评估执行器。有本地样本时，可以通过 `hover-ai eval --set <样本文件>` 运行评估。

这个公开仓库以 0.3.15 为基线。依赖真实项目的测试会在没有本地语料时跳过。

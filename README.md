# AgentHub

AgentHub 是一个 macOS 桌面应用：在一个窗口里使用 Claude Code、Gemini 和 Codex，管理多个账号，所有会话历史集中在一个侧边栏里。

> 界面是中文的。这是个人业余项目，不是 Anthropic、Google 或 OpenAI 的官方产品，和它们没有任何关系。使用时请遵守各服务的使用条款。

## 功能

- **多个账号**：可以添加 Claude 订阅账号、`claude setup-token` 生成的长期令牌，以及 Anthropic 兼容接口（DeepSeek、智谱 GLM、OpenRouter、Kimi、MiniMax 等）。每个账号单独登录，会话历史共用 `~/.claude`。
- **换账号继续同一个会话**：一个账号额度用完时，可以在原会话里换成另一个账号接着聊（基于 `--resume`），也可以打开自动切换。
- **统一的会话历史**：侧边栏按项目列出全部会话，也包括官方 Claude 桌面端里的会话。
- **Gemini 和 Codex**：用本机的 Gemini CLI（`agy`）和 Codex CLI 登录，和 Claude 会话放在同一个侧边栏里。
- **工作区**：Git 改动对比、内置终端、Agent Teams 面板、划词引用、计划 / 询问 / 自动 / 跳过确认四种权限模式，以及按轮次回滚文件。

## 运行环境

- macOS
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 命令行 `claude`，至少登录过一次
- Node.js 18 或更新版本（自己构建时需要）
- 可选：Gemini 桌面版自带的 `agy`，ChatGPT 桌面版自带的 `codex`

## 构建和运行

```bash
npm install
npm run dev
```

打包成 App（Apple 芯片的 Mac 上生成 `release/mac-arm64/AgentHub.app`）：

```bash
npm run pack
```

打包出来的 App 没有苹果签名。如果 macOS 提示无法打开，在终端运行：

```bash
xattr -cr release/mac-arm64/AgentHub.app
```

## 数据存放位置

- 账号列表和设置：`~/Library/Application Support/AgentHub/`
- 每个 Claude 账号有自己的配置目录（`CLAUDE_CONFIG_DIR`），里面的会话历史等目录链接到 `~/.claude/`
- Gemini 和 Codex 账号的目录：`~/.agenthub/`
- 令牌通过 macOS 钥匙串（Electron safeStorage）加密保存

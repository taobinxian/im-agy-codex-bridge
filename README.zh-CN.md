# IM Antigravity × Codex Bridge

[English](./README.md) | [飞书应用配置指南](./skills/im-agy-codex-bridge/references/feishu-setup.md) | [Telegram 配置指南](./skills/im-agy-codex-bridge/references/telegram-setup.md) | [钉钉配置](./skills/im-agy-codex-bridge/references/dingtalk-setup.md) | [微信配置](./skills/im-agy-codex-bridge/references/weixin-setup.md) | [企业微信配置](./skills/im-agy-codex-bridge/references/wecom-setup.md) | [环境变量与安全参考](./skills/im-agy-codex-bridge/references/configuration.md)

**飞书/Lark、Telegram、钉钉、个人微信和企业微信**桥接服务，将本机 **Antigravity (`agy` CLI)** 与 **OpenAI Codex (`acpx codex`)** 接入群聊或单聊。可在同一进程启用任意组合，同时支持 Antigravity 插件与 Agent Skill 安装。

## 架构简图

```text
飞书 / Lark (WebSocket) · Telegram (Long Polling) · 钉钉 (Stream) · 微信 (iLink) · 企业微信（智能机器人长连接）
                                  │
                                  ▼
   Antigravity 机器人 ──▶ Orchestrator（去重、排队、流式进度刷新）──▶ agy --output-format stream-json
                              ▲   │
                @Antigravity  │   ▼  @Codex（群内接力，受 MAX_BOT_HOPS 限制）
   Codex 机器人 ────────▶ Orchestrator（去重、排队、流式进度刷新）──▶ acpx --format json codex
```

桥接层在本地派发群内接力任务，按消息 ID 去重，并用 `MAX_BOT_HOPS` 限制轮数。飞书和 Telegram 使用平台原生提及，钉钉和企业微信显示文本提及。企业微信需要配置两个机器人并设置 `WECOM_ENABLE_RELAY=true` 才启用群内接力。

## 核心能力

- **群内双机器人公开协作与接力**：在群里 `@Antigravity <任务>` 规划并在需要时公开 `@Codex <子任务>` 派发编码；Codex 完成后可 `@Antigravity` 回传验收。单聊（`p2p` / `private`）自动关闭跨机器人接力。
- **实时流式进度**：飞书采用 Card 2.0 节流刷新，Telegram 采用 HTML `editMessageText` 节流刷新，企业微信使用原生流式回复。钉钉可选流式 AI 卡片，个人微信使用原生输入状态并在任务结束时发送结果。
- **本地文件/图片直发与防泄漏拦截**：支持在回复中输出 `[SEND_FILE:/绝对路径]` 与 `[SEND_IMAGE:/绝对路径]`（代码段内自动忽略），自动上传到当前会话，默认拦截 `.env`、`.ssh`、`.gnupg`、`.aws`、`clientSecret` 等密钥文件，并支持通过 `BLOCKED_PATH_PATTERNS` 追加自定义拦截规则。
- **活跃度看门狗**：默认关闭总时长硬上限（`TASK_TIMEOUT_SEC=0`），仅在进程连续 `IDLE_TIMEOUT_SEC`（默认 `900s`）无任何输出时判定卡死并中断。
- **群内斜杠指令**：`/help`、`/status`、`/projects`（读取 `~/.codex/state_5.sqlite`）、`/cwd <编号或路径>`、`/reset`、`/stop`（兼容 Telegram `/cmd@bot_username`）。

## 安装方式

前置环境：**Node.js >= 22.13**、本地 `agy` 与 `acpx` CLI。

### 方式一：一行命令直接安装（推荐）

自动拉取预编译插件包到 `~/.gemini/config/plugins/im-agy-codex-bridge`，若本机已安装 `agy` 会自动执行插件校验与启用，并引导进入交互式配置向导：

```bash
curl -fsSL https://raw.githubusercontent.com/taobinxian/im-agy-codex-bridge/main/install.sh | bash
```

### 方式二：下载 Release 预编译插件包（免 `npm install` 与编译）

1. 前往 [GitHub Releases](https://github.com/taobinxian/im-agy-codex-bridge/releases/latest) 下载现成压缩包 `im-agy-codex-bridge-latest.zip`（已内置编译产物 `dist/` 与生产依赖）。
2. 解压后直接运行安装脚本或交互式配置向导：
   ```bash
   bash install.sh
   ```
   或直接原地配置并启动：
   ```bash
   npm run setup
   ```

### 方式三：作为通用 Agent Skill 安装

```bash
npx skills add taobinxian/im-agy-codex-bridge
```

### 方式四：源码克隆开发

```bash
git clone https://github.com/taobinxian/im-agy-codex-bridge.git
cd im-agy-codex-bridge
npm install && npm run build
npm run setup
```

## 快速上手

1. 准备机器人凭证：
   - **飞书 / Lark**：按 [飞书应用配置指南](./skills/im-agy-codex-bridge/references/feishu-setup.md) 创建两个企业自建应用并批量导入权限。
   - **Telegram**：按 [Telegram 配置指南](./skills/im-agy-codex-bridge/references/telegram-setup.md) 通过 `@BotFather` 创建两个机器人、关闭 Privacy Mode（`/setprivacy -> Disable`），需要走代理时配置 `TELEGRAM_PROXY_URL`。
   - **钉钉**：可用一个 Stream 机器人服务两个代理，也可用两个机器人启用群内接力。两种模式均可配置流式 AI 卡片。
   - **个人微信**：运行 `npm run weixin-login` 扫码配对，或在配置向导中配对。
   - **企业微信**：为一个或两个智能机器人启用 API 模式长连接，获取 BotID 与 Secret。[企业微信配置指南](./skills/im-agy-codex-bridge/references/wecom-setup.md)
2. 运行交互式配置向导，可选择一个或多个渠道，保存 `0600` 权限的 `.env` 并检查凭证。
   ```bash
   npm run setup
   ```
3. 启动桥接进程（`npm start`）：
   - **飞书**：保持运行后再到后台保存「使用长连接接收事件」、添加 `im.message.receive_v1` 并发布版本，然后执行 `npm run create-group` 建群。
   - **Telegram**：将两个机器人拉进同一个群（或直接私聊）即可立即对话。
   - **钉钉**：将已配置的机器人加入群聊，`@` 其中一个并发送 `/status`。单机器人模式下，普通消息由该机器人的默认代理处理，可在任务开头加 `/agy` 或 `/codex` 指定代理。另一个代理的回复带 `[Antigravity]` 或 `[Codex]` 前缀，群内自动接力关闭。
   - **个人微信**：单机器人下直接发送任务交给 Antigravity，通过 `/codex <任务>` 或 `@Codex <任务>` 调用 Codex。可选用 `npm run weixin-login -- --bot codex` 配对第二个机器人。
   - **企业微信**：私聊机器人，或添加到内部群后发送 `@<机器人名称> /help`。单机器人模式下用 `/agy <任务>` 或 `/codex <任务>` 选择代理。
4. 在 `.env` 中设置相应渠道的访问白名单。详见[环境变量与安全参考](./skills/im-agy-codex-bridge/references/configuration.md)。

## 后台常驻

- **macOS (`launchd`)**：
  ```bash
  bash scripts/install-launchd.sh
  # 卸载：bash scripts/install-launchd.sh --uninstall
  ```
- **Linux (`systemd --user`)**：参考 [scripts/im-agy-codex-bridge.service.example](./scripts/im-agy-codex-bridge.service.example)。

## 开发与打包

```bash
npm run build         # 编译 TypeScript
npm test              # 运行单元测试与编排测试
npm run pack:plugin   # 在 release/ 下生成免编译可分发 .zip 与 .tar.gz
```

## 开源协议

[MIT](./LICENSE)

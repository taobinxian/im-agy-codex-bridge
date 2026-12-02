# Feishu & Telegram Antigravity × Codex Bridge

[English](./README.md) | [飞书应用配置指南](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) | [Telegram 配置指南](./skills/feishu-agy-codex-bridge/references/telegram-setup.md) | [环境变量与安全参考](./skills/feishu-agy-codex-bridge/references/configuration.md)

**飞书/Lark + Telegram** 多渠道双机器人桥接服务（同时作为开箱即用的 Antigravity 插件与通用 Agent Skill 分发），将本机 **Antigravity (`agy` CLI)** 与 **OpenAI Codex (`acpx codex`)** 以两个独立机器人身份接入群聊或单聊窗口。支持仅开飞书、仅开 Telegram，或同一进程双渠道同时在线。

## 架构简图

```text
飞书 / Lark（WebSocket 长连接）    或 / 同时    Telegram（Long Polling + 可选 HTTP 代理）
         │                                                      │
         └──────────────┬───────────────────────────────────────┘
                        ▼
   Antigravity 机器人 ──▶ Orchestrator（去重、排队、流式进度刷新）──▶ agy --output-format stream-json
                              ▲   │
                @Antigravity  │   ▼  @Codex（群内接力，受 MAX_BOT_HOPS 限制）
   Codex 机器人 ────────▶ Orchestrator（去重、排队、流式进度刷新）──▶ acpx --format json codex
```

飞书和 Telegram 默认都不会因为一个机器人 `@` 另一个机器人而向机器人推送消息事件。桥接层在发出平台原生 `@`（飞书 Card 2.0 `<at id="..."></at>` 或 Telegram `@bot_username`）的同时，在本地做 `message_id` 去重与轮数上限控制（`MAX_BOT_HOPS`），安全拉起另一方继续执行。

## 核心能力

- **群内双机器人公开协作与接力**：在群里 `@Antigravity <任务>` 规划并在需要时公开 `@Codex <子任务>` 派发编码；Codex 完成后可 `@Antigravity` 回传验收。单聊（`p2p` / `private`）自动关闭跨机器人接力。
- **实时流式进度**：飞书采用 Card 2.0 节流刷新，Telegram 采用 HTML `editMessageText` 节流刷新，前方有任务执行时自动发送排队提示。
- **本地文件/图片直发与防泄漏拦截**：支持在回复中输出 `[SEND_FILE:/绝对路径]` 与 `[SEND_IMAGE:/绝对路径]`（代码段内自动忽略），自动上传到飞书或 Telegram（`sendPhoto` / `sendDocument`），默认拦截 `.env`、`.ssh`、`.gnupg`、`.aws`、`clientSecret` 等密钥文件，并支持通过 `BLOCKED_PATH_PATTERNS` 追加自定义拦截规则。
- **活跃度看门狗**：默认关闭总时长硬上限（`TASK_TIMEOUT_SEC=0`），仅在进程连续 `IDLE_TIMEOUT_SEC`（默认 `900s`）无任何输出时判定卡死并中断。
- **群内斜杠指令**：`/help`、`/status`、`/projects`（读取 `~/.codex/state_5.sqlite`）、`/cwd <编号或路径>`、`/reset`、`/stop`（兼容 Telegram `/cmd@bot_username`）。

## 安装方式

前置环境：**Node.js >= 20**、本地 `agy` 与 `acpx` CLI。

### 方式一：一行命令直接安装（推荐）

自动拉取预编译插件包到 `~/.gemini/config/plugins/feishu-agy-codex-bridge`，若本机已安装 `agy` 会自动执行插件校验与启用，并引导进入交互式配置向导：

```bash
curl -fsSL https://raw.githubusercontent.com/taobinxian/feishu-agy-codex-bridge/main/install.sh | bash
```

### 方式二：下载 Release 预编译插件包（免 `npm install` 与编译）

1. 前往 [GitHub Releases](https://github.com/taobinxian/feishu-agy-codex-bridge/releases/latest) 下载现成压缩包 `feishu-agy-codex-bridge-latest.zip`（已内置编译产物 `dist/` 与生产依赖）。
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
npx skills add taobinxian/feishu-agy-codex-bridge
```

### 方式四：源码克隆开发

```bash
git clone https://github.com/taobinxian/feishu-agy-codex-bridge.git
cd feishu-agy-codex-bridge
npm install && npm run build
npm run setup
```

## 快速上手

1. 准备机器人凭证：
   - **飞书 / Lark**：按 [飞书应用配置指南](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) 创建两个企业自建应用并批量导入权限。
   - **Telegram**：按 [Telegram 配置指南](./skills/feishu-agy-codex-bridge/references/telegram-setup.md) 通过 `@BotFather` 创建两个机器人、关闭 Privacy Mode（`/setprivacy -> Disable`），需要走代理时配置 `TELEGRAM_PROXY_URL`。
2. 运行交互式配置向导（支持单选飞书、单选 Telegram 或双开，自动生成 `600` 权限 `.env` 并在线校验凭证）：
   ```bash
   npm run setup
   ```
3. 启动桥接进程（`npm start`）：
   - **飞书**：保持运行后再到后台保存「使用长连接接收事件」、添加 `im.message.receive_v1` 并发布版本，然后执行 `npm run create-group` 建群。
   - **Telegram**：将两个机器人拉进同一个群（或直接私聊）即可立即对话。
4. 在 `.env` 中锁定访问白名单（飞书填 `ALLOWED_CHAT_IDS` / `ALLOWED_USER_UNION_IDS`；Telegram 填 `TELEGRAM_ALLOWED_CHAT_IDS` / `TELEGRAM_ALLOWED_USER_IDS`），随后安装后台常驻服务。

## 后台常驻

- **macOS (`launchd`)**：
  ```bash
  bash scripts/install-launchd.sh
  # 卸载：bash scripts/install-launchd.sh --uninstall
  ```
- **Linux (`systemd --user`)**：参考 [scripts/feishu-agy-codex-bridge.service.example](./scripts/feishu-agy-codex-bridge.service.example)。

## 开发与打包

```bash
npm run build         # 编译 TypeScript
npm test              # 运行单元测试与编排测试
npm run pack:plugin   # 在 release/ 下生成免编译可分发 .zip 与 .tar.gz
```

## 开源协议

[MIT](./LICENSE)

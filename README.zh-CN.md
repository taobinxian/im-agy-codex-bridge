# Feishu Antigravity × Codex Bridge

[English](./README.md) | [飞书应用配置指南](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) | [环境变量与安全参考](./skills/feishu-agy-codex-bridge/references/configuration.md)

飞书/Lark 双机器人 WebSocket 桥接服务（同时作为开箱即用的 Antigravity 插件与通用 Agent Skill 分发），将本机 **Antigravity (`agy` CLI)** 与 **OpenAI Codex (`acpx codex`)** 以两个独立机器人身份接入同一个飞书群聊或单聊窗口。

## 架构简图

```text
飞书 / Lark（WebSocket 长连接，无需公网 IP）
   │
   ├── 机器人 1: Antigravity ──▶ Orchestrator（去重、排队、Card 2.0 流式刷新）──▶ agy --output-format stream-json
   │                                  ▲   │
   │                    @Antigravity  │   ▼  @Codex（群内接力，受 MAX_BOT_HOPS 限制）
   └── 机器人 2: Codex ────────▶ Orchestrator（去重、排队、Card 2.0 流式刷新）──▶ acpx --format json codex
```

飞书默认不会因为一个机器人 `@` 另一个机器人而下发 `im.message.receive_v1` 事件。桥接层在发出真 `<at id="..."></at>` 卡片标签的同时，在本地做 `message_id` 去重与轮数上限控制（`MAX_BOT_HOPS`），安全拉起另一方继续执行。

## 核心能力

- **群内双机器人公开协作与接力**：在群里 `@Antigravity <任务>` 规划并在需要时公开 `@Codex <子任务>` 派发编码；Codex 完成后可 `@Antigravity` 回传验收。单聊（`p2p`）自动关闭跨机器人接力，避免触发 `230002`。
- **Feishu Card 2.0 实时流式进度**：节流刷新当前工具调用与增量文本输出，前方有任务执行时自动发送排队提示卡片。
- **本地文件/图片直发飞书与防泄漏拦截**：支持在回复中输出 `[SEND_FILE:/绝对路径]` 与 `[SEND_IMAGE:/绝对路径]`（代码段内自动忽略），默认拦截 `.env`、`.ssh`、`.gnupg`、`.aws`、`clientSecret` 等密钥文件，并支持通过 `BLOCKED_PATH_PATTERNS` 追加自定义拦截规则。
- **活跃度看门狗**：默认关闭总时长硬上限（`TASK_TIMEOUT_SEC=0`），仅在进程连续 `IDLE_TIMEOUT_SEC`（默认 `900s`）无任何输出时判定卡死并中断。
- **群内斜杠指令**：`/help`、`/status`、`/projects`（读取 `~/.codex/state_5.sqlite`）、`/cwd <编号或路径>`、`/reset`、`/stop`。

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

1. 按 [飞书应用配置指南](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) 创建两个飞书企业自建应用并批量导入权限。
2. 运行交互式配置向导（自动生成 `600` 权限 `.env` 并在线校验双机器人凭证）：
   ```bash
   npm run setup
   ```
   *（也可手动 `cp .env.example .env` 填好后执行 `npm run check-bots`。）*
3. 先启动桥接进程（`npm start`），保持运行后再到飞书后台为两个应用保存「使用长连接接收事件」、添加 `im.message.receive_v1` 并发布版本。
4. 一键建群：
   ```bash
   npm run create-group
   ```
5. 将输出的 `chat_id` 与本人 `union_id` 写入 `.env` 的 `ALLOWED_CHAT_IDS` 和 `ALLOWED_USER_UNION_IDS`，然后安装后台常驻服务。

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

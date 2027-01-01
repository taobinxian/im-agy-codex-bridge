# IM Antigravity × Codex Bridge

[中文文档](./README.zh-CN.md) | [Feishu Setup Guide](./skills/im-agy-codex-bridge/references/feishu-setup.md) | [Telegram Setup Guide](./skills/im-agy-codex-bridge/references/telegram-setup.md) | [DingTalk Setup](./skills/im-agy-codex-bridge/references/dingtalk-setup.md) | [WeChat Setup](./skills/im-agy-codex-bridge/references/weixin-setup.md) | [WeCom Setup](./skills/im-agy-codex-bridge/references/wecom-setup.md) | [Configuration Reference](./skills/im-agy-codex-bridge/references/configuration.md)

Connect local **Antigravity (`agy` CLI)** and **OpenAI Codex (`acpx codex`)** to **Feishu/Lark, Telegram, DingTalk, personal WeChat, and WeCom**. Run any combination of channels in one process, or install the bridge as an Antigravity plugin with its Agent Skill.

## Architecture

```text
Feishu / Lark (WebSocket) · Telegram (Long Polling) · DingTalk (Stream) · WeChat (iLink) · WeCom (Smart Bot Long Connection)
                                  │
                                  ▼
     Antigravity Bot ──▶ Orchestrator (dedup, queue, live progress) ──▶ agy --output-format stream-json
                              ▲   │
                @Antigravity  │   ▼  @Codex (group relay, <= MAX_BOT_HOPS)
     Codex Bot ────────▶ Orchestrator (dedup, queue, live progress) ──▶ acpx --format json codex
```

The bridge dispatches group handoffs locally, deduplicates by message ID, and caps relay turns with `MAX_BOT_HOPS`. Feishu and Telegram render native mentions. DingTalk and WeCom display the peer name as text. WeCom group relay requires two bots and `WECOM_ENABLE_RELAY=true`.

## Key Capabilities

- **Dual-Bot Group Collaboration & Relay**: `@Antigravity <task>` plans and delegates coding subtasks by outputting `@Codex <subtask>` in the group; Codex reports back `@Antigravity` for review. Direct messages (`p2p` / `private`) disable cross-bot relay automatically.
- **Live Progress Streaming**: Throttled live updates in Feishu Card 2.0 (`patch`), Telegram HTML (`editMessageText`), and WeCom native streaming replies. DingTalk supports optional streaming AI Cards. Personal WeChat shows native typing during a task and sends the final result when it is ready.
- **Safe Local File & Image Delivery**: Supports `[SEND_FILE:/abs/path]` and `[SEND_IMAGE:/abs/path]` outside code blocks (uploading to the active chat), with built-in secret-path blocking (`.env`, `.ssh`, `.gnupg`, `.aws`, `clientSecret`, etc.) and configurable `BLOCKED_PATH_PATTERNS`.
- **Activity-Aware Watchdog**: Keeps long-running tasks alive (`TASK_TIMEOUT_SEC=0` by default) and aborts only after `IDLE_TIMEOUT_SEC` (default `900s`) of silence on stdout/stderr.
- **In-Chat Slash Controls**: `/help`, `/status`, `/projects` (reads `~/.codex/state_5.sqlite`), `/cwd <index-or-path>`, `/reset`, and `/stop` (supports Telegram `/cmd@bot_username`).

## Installation

Requires **Node.js >= 22.13**, `agy`, and `acpx`.

### Option 1: One-Command Install (Recommended)

Downloads the prebuilt plugin bundle into `~/.gemini/config/plugins/im-agy-codex-bridge`, validates and enables it with `agy` if installed, and offers to run the interactive setup wizard:

```bash
curl -fsSL https://raw.githubusercontent.com/taobinxian/im-agy-codex-bridge/main/install.sh | bash
```

### Option 2: Download Prebuilt Plugin ZIP (No `npm install` or Build Required)

1. Download `im-agy-codex-bridge-latest.zip` from [GitHub Releases](https://github.com/taobinxian/im-agy-codex-bridge/releases/latest).
2. Extract it (or pass it directly to `agy plugin validate <zip> --strict`).
3. Run the bundled installer and setup wizard:
   ```bash
   cd im-agy-codex-bridge-*   # or the extracted directory
   bash install.sh
   ```
   Or configure directly in place without copying:
   ```bash
   npm run setup
   ```

### Option 3: Agent Skill (`skills` CLI)

```bash
npx skills add taobinxian/im-agy-codex-bridge
```

### Option 4: From Source (Development)

```bash
git clone https://github.com/taobinxian/im-agy-codex-bridge.git
cd im-agy-codex-bridge
npm install && npm run build
npm run setup
```

## Quick Start

1. Prepare bot credentials:
   - **Feishu / Lark**: Follow [Feishu Setup Guide](./skills/im-agy-codex-bridge/references/feishu-setup.md) to create two custom apps and batch-import permissions.
   - **Telegram**: Follow [Telegram Setup Guide](./skills/im-agy-codex-bridge/references/telegram-setup.md) to create two `@BotFather` bots, disable Privacy Mode (`/setprivacy -> Disable`), and optionally configure `TELEGRAM_PROXY_URL`.
   - **DingTalk** supports one Stream robot shared by both agents or two robots with group relay. AI Cards are optional in either mode.
   - **Personal WeChat** pairs by QR code with `npm run weixin-login` or through the setup wizard.
   - **WeCom** uses the BotID and Secret of one or two Smart Bots in API Mode with Long Connection. [WeCom setup guide](./skills/im-agy-codex-bridge/references/wecom-setup.md)
2. Run the setup wizard to select one or more channels, save `.env` at mode `0600`, and check credentials.
   ```bash
   npm run setup
   ```
3. Start the bridge (`npm start`):
   - For **Feishu**, keep it running while saving **Long Connection** + `im.message.receive_v1` in both apps, publish versions, then run `npm run create-group`.
   - For **Telegram**, add both bots to a group (or DM either bot) and start chatting immediately.
   - For **DingTalk**, add the configured robot or robots to the group and mention one with `/status`. With one robot, plain messages go to its default agent. Use `/agy` or `/codex` in the task text to choose an agent. Secondary replies carry `[Antigravity]` or `[Codex]`, and automatic group relay is disabled.
   - For **WeChat** in single-bot mode, send a normal DM to work with Antigravity or use `/codex <task>` or `@Codex <task>` for Codex. Pair a second bot with `npm run weixin-login -- --bot codex` for two separate DMs.
   - For **WeCom**, DM a bot or add it to an internal group and send `@<bot name> /help`. With one bot, use `/agy <task>` or `/codex <task>` to select an agent.
4. Set the allowlists for each enabled channel in `.env`. [Configuration reference](./skills/im-agy-codex-bridge/references/configuration.md)

## Background Daemon

- **macOS (`launchd`)**:
  ```bash
  bash scripts/install-launchd.sh
  # Uninstall: bash scripts/install-launchd.sh --uninstall
  ```
- **Linux (`systemd --user`)**: Use [scripts/im-agy-codex-bridge.service.example](./scripts/im-agy-codex-bridge.service.example).

## Development & Packaging

```bash
npm run build         # Compile TypeScript
npm test              # Run unit and orchestrator tests
npm run pack:plugin   # Build self-contained release .zip and .tar.gz in release/
```

## License

[MIT](./LICENSE)

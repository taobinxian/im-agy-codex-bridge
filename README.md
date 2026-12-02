# Feishu & Telegram Antigravity × Codex Bridge

[中文文档](./README.zh-CN.md) | [Feishu Setup Guide](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) | [Telegram Setup Guide](./skills/feishu-agy-codex-bridge/references/telegram-setup.md) | [Configuration Reference](./skills/feishu-agy-codex-bridge/references/configuration.md)

A dual-bot **Feishu/Lark** and **Telegram** bridge, Antigravity plugin, and Agent Skill connecting local **Antigravity (`agy` CLI)** and **OpenAI Codex (`acpx codex`)** into group chats or direct message threads. Run Feishu alone, Telegram alone, or both simultaneously in one process.

## Architecture

```text
Feishu / Lark (WebSocket)       OR / AND       Telegram (Long Polling + optional HTTP Proxy)
         │                                                      │
         └──────────────┬───────────────────────────────────────┘
                        ▼
     Antigravity Bot ──▶ Orchestrator (dedup, queue, live progress) ──▶ agy --output-format stream-json
                              ▲   │
                @Antigravity  │   ▼  @Codex (group relay, <= MAX_BOT_HOPS)
     Codex Bot ────────▶ Orchestrator (dedup, queue, live progress) ──▶ acpx --format json codex
```

Neither Feishu nor Telegram triggers bot-to-bot message events when one bot `@mentions` another. The bridge renders platform-native mentions (Feishu Card 2.0 `<at id="..."></at>` or Telegram `@bot_username`) while dispatching the relay turn locally with `message_id` deduplication and loop protection (`MAX_BOT_HOPS`).

## Key Capabilities

- **Dual-Bot Group Collaboration & Relay**: `@Antigravity <task>` plans and delegates coding subtasks by outputting `@Codex <subtask>` in the group; Codex reports back `@Antigravity` for review. Direct messages (`p2p` / `private`) disable cross-bot relay automatically.
- **Live Progress Streaming**: Throttled live updates in Feishu Card 2.0 (`patch`) and Telegram HTML (`editMessageText`), plus queue notices when earlier tasks are running.
- **Safe Local File & Image Delivery**: Supports `[SEND_FILE:/abs/path]` and `[SEND_IMAGE:/abs/path]` outside code blocks (uploading to Feishu or Telegram `sendPhoto`/`sendDocument`), with built-in secret-path blocking (`.env`, `.ssh`, `.gnupg`, `.aws`, `clientSecret`, etc.) and configurable `BLOCKED_PATH_PATTERNS`.
- **Activity-Aware Watchdog**: Keeps long-running tasks alive (`TASK_TIMEOUT_SEC=0` by default) and aborts only after `IDLE_TIMEOUT_SEC` (default `900s`) of silence on stdout/stderr.
- **In-Chat Slash Controls**: `/help`, `/status`, `/projects` (reads `~/.codex/state_5.sqlite`), `/cwd <index-or-path>`, `/reset`, and `/stop` (supports Telegram `/cmd@bot_username`).

## Installation

Requires **Node.js >= 20**, `agy`, and `acpx`.

### Option 1: One-Command Install (Recommended)

Downloads the prebuilt plugin bundle into `~/.gemini/config/plugins/feishu-agy-codex-bridge`, validates and enables it with `agy` if installed, and offers to run the interactive setup wizard:

```bash
curl -fsSL https://raw.githubusercontent.com/taobinxian/feishu-agy-codex-bridge/main/install.sh | bash
```

### Option 2: Download Prebuilt Plugin ZIP (No `npm install` or Build Required)

1. Download `feishu-agy-codex-bridge-latest.zip` from [GitHub Releases](https://github.com/taobinxian/feishu-agy-codex-bridge/releases/latest).
2. Extract it (or pass it directly to `agy plugin validate <zip> --strict`).
3. Run the bundled installer and setup wizard:
   ```bash
   cd feishu-agy-codex-bridge-*   # or the extracted directory
   bash install.sh
   ```
   Or configure directly in place without copying:
   ```bash
   npm run setup
   ```

### Option 3: Agent Skill (`skills` CLI)

```bash
npx skills add taobinxian/feishu-agy-codex-bridge
```

### Option 4: From Source (Development)

```bash
git clone https://github.com/taobinxian/feishu-agy-codex-bridge.git
cd feishu-agy-codex-bridge
npm install && npm run build
npm run setup
```

## Quick Start

1. Prepare bot credentials:
   - **Feishu / Lark**: Follow [Feishu Setup Guide](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) to create two custom apps and batch-import permissions.
   - **Telegram**: Follow [Telegram Setup Guide](./skills/feishu-agy-codex-bridge/references/telegram-setup.md) to create two `@BotFather` bots, disable Privacy Mode (`/setprivacy -> Disable`), and optionally configure `TELEGRAM_PROXY_URL`.
2. Run the interactive setup wizard (select Feishu, Telegram, or both; writes `.env` at mode `600` and verifies bot tokens):
   ```bash
   npm run setup
   ```
3. Start the bridge (`npm start`):
   - For **Feishu**, keep it running while saving **Long Connection** + `im.message.receive_v1` in both apps, publish versions, then run `npm run create-group`.
   - For **Telegram**, add both bots to a group (or DM either bot) and start chatting immediately.
4. Lock allowlists in `.env` (`ALLOWED_CHAT_IDS` / `ALLOWED_USER_UNION_IDS` for Feishu; `TELEGRAM_ALLOWED_CHAT_IDS` / `TELEGRAM_ALLOWED_USER_IDS` for Telegram), then switch to a background daemon.

## Background Daemon

- **macOS (`launchd`)**:
  ```bash
  bash scripts/install-launchd.sh
  # Uninstall: bash scripts/install-launchd.sh --uninstall
  ```
- **Linux (`systemd --user`)**: Use [scripts/feishu-agy-codex-bridge.service.example](./scripts/feishu-agy-codex-bridge.service.example).

## Development & Packaging

```bash
npm run build         # Compile TypeScript
npm test              # Run unit and orchestrator tests
npm run pack:plugin   # Build self-contained release .zip and .tar.gz in release/
```

## License

[MIT](./LICENSE)

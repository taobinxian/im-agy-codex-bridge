# Feishu Antigravity × Codex Bridge

[中文文档](./README.zh-CN.md) | [Feishu Setup Guide](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) | [Configuration Reference](./skills/feishu-agy-codex-bridge/references/configuration.md)

A standalone dual-bot Feishu/Lark WebSocket bridge, Antigravity plugin, and Agent Skill that connects local **Antigravity (`agy` CLI)** and **OpenAI Codex (`acpx codex`)** into the same Feishu group chat or direct message thread.

## Architecture

```text
Feishu / Lark (WebSocket Long Connection, no public IP required)
   │
   ├── Bot 1: Antigravity ──▶ Orchestrator (dedup, queue, Card 2.0 stream) ──▶ agy --output-format stream-json
   │                                  ▲   │
   │                    @Antigravity  │   ▼  @Codex (group relay, <= MAX_BOT_HOPS)
   └── Bot 2: Codex ────────▶ Orchestrator (dedup, queue, Card 2.0 stream) ──▶ acpx --format json codex
```

Because Feishu does not trigger `im.message.receive_v1` when one bot `@mentions` another bot, the bridge formats real `<at id="..."></at>` tags in the Feishu card while dispatching the relay turn locally with `message_id` deduplication and loop protection (`MAX_BOT_HOPS`).

## Key Capabilities

- **Dual-Bot Group Collaboration & Relay**: `@Antigravity <task>` plans and delegates coding subtasks by outputting `@Codex <subtask>` in the group; Codex reports back `@Antigravity` for review. Direct messages (`p2p`) disable cross-bot relay automatically to prevent invalid-chat errors (`230002`).
- **Card 2.0 Live Progress Streaming**: Streams active tool calls and partial output into a throttled Feishu Card 2.0 message, plus queue notices when earlier tasks are still running.
- **Safe Local File & Image Delivery**: Supports `[SEND_FILE:/abs/path]` and `[SEND_IMAGE:/abs/path]` directives outside code blocks, with built-in secret-path blocking (`.env`, `.ssh`, `.gnupg`, `.aws`, `clientSecret`, etc.) and configurable `BLOCKED_PATH_PATTERNS`.
- **Activity-Aware Watchdog**: Keeps long-running builds/tasks alive (`TASK_TIMEOUT_SEC=0` by default) and aborts only when stdout/stderr goes silent for `IDLE_TIMEOUT_SEC` (default `900s`).
- **In-Chat Slash Controls**: `/help`, `/status`, `/projects` (reads `~/.codex/state_5.sqlite`), `/cwd <index-or-path>`, `/reset`, and `/stop`.

## Installation Options

### Option 1: Standalone Service

```bash
git clone https://github.com/taobinxian/feishu-agy-codex-bridge.git
cd feishu-agy-codex-bridge
npm install
npm run build
cp .env.example .env && chmod 600 .env
```

### Option 2: Antigravity Plugin

Clone directly into your Antigravity plugins directory (or symlink your local checkout):

```bash
git clone https://github.com/taobinxian/feishu-agy-codex-bridge.git ~/.gemini/config/plugins/feishu-agy-codex-bridge
cd ~/.gemini/config/plugins/feishu-agy-codex-bridge
npm install && npm run build
```

This registers both the `feishu-agy-codex-bridge` plugin metadata ([plugin.json](./plugin.json)) and its bundled skill.

### Option 3: Agent Skill (`skills` CLI)

Install the operational skill into Antigravity, Claude Code, or Codex:

```bash
npx skills add taobinxian/feishu-agy-codex-bridge
```

## Quick Start

1. Follow [Feishu Setup Guide](./skills/feishu-agy-codex-bridge/references/feishu-setup.md) to create two Feishu custom apps and batch-import bot permissions.
2. Fill `.env` with both apps' `App ID` and `App Secret`, then verify local binaries and bot identities:
   ```bash
   npm run check-bots
   ```
3. Start the WebSocket client before saving Long Connection settings in Feishu:
   ```bash
   npm run dev
   ```
4. Save **Long Connection** + `im.message.receive_v1` in both Feishu apps, publish versions, and create your collaboration group:
   ```bash
   npm run create-group
   ```
5. Lock `ALLOWED_CHAT_IDS` and `ALLOWED_USER_UNION_IDS` in `.env`.

## Background Daemon

- **macOS (`launchd`)**:
  ```bash
  bash scripts/install-launchd.sh
  # Uninstall: bash scripts/install-launchd.sh --uninstall
  ```
- **Linux (`systemd --user`)**: Use [scripts/feishu-agy-codex-bridge.service.example](./scripts/feishu-agy-codex-bridge.service.example).

## Development & Tests

```bash
npm run build
npm test
```

## License

[MIT](./LICENSE)

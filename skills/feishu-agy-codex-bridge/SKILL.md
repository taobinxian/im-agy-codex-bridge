---
name: feishu-agy-codex-bridge
description: Setup, configure, verify, run as a background service, and troubleshoot the Feishu/Lark dual-bot bridge connecting local Antigravity (agy) and OpenAI Codex (acpx). Use when the user asks to connect Antigravity and Codex to Feishu/Lark, verify dual-bot credentials, create a Feishu collaboration group, install or restart the launchd/systemd bridge daemon, configure file-delivery blocklists or timeouts, or debug Feishu WebSocket, @mention relay, or permission errors.
---

# Feishu Antigravity × Codex Bridge

Run a local WebSocket dual-bot service that connects **Antigravity (`agy`)** and **Codex (`acpx codex`)** into Feishu/Lark group chats and direct messages with Card 2.0 live progress streaming, `[SEND_FILE]` / `[SEND_IMAGE]` uploads, and bounded bot-to-bot `@` relay.

## 1. Locate the Bridge Directory

- When installed as an **Antigravity plugin**, the bridge source lives two levels above this skill (`../..` from `SKILL.md`).
- When installed standalone via `skills add` or cloned manually, ask for or locate the cloned `feishu-agy-codex-bridge` repo (or clone `https://github.com/taobinxian/feishu-agy-codex-bridge.git`).
- Run all `npm` and `scripts/*` commands from that repository root.

## 2. Prerequisites

Verify local Node (>=20) and agent CLIs before setup:

```bash
node -v
command -v agy
command -v acpx
```

If `agy` or `acpx` is outside default `PATH`, set `AGY_BIN` / `ACPX_BIN` in `.env` (auto-detection also checks `/opt/homebrew/bin`, `/opt/homebrew/opt/node/bin`, and `/usr/local/bin`).

## 3. First-Time Setup & Verification

Follow this order strictly because Feishu rejects saving Long Connection mode unless an active WebSocket client is already connected:

1. **Install dependencies and build**:
   ```bash
   npm install && npm run build
   ```
2. **Create `.env` from template**:
   ```bash
   cp .env.example .env && chmod 600 .env
   ```
   Fill `AGY_FEISHU_APP_ID`, `AGY_FEISHU_APP_SECRET`, `CODEX_FEISHU_APP_ID`, and `CODEX_FEISHU_APP_SECRET` (must be two distinct Feishu apps). See [references/feishu-setup.md](references/feishu-setup.md) for app creation and batch permission JSON.
3. **Verify credentials and local binaries**:
   ```bash
   npm run check-bots
   ```
4. **Start the WebSocket bridge before saving Feishu Event Subscription**:
   ```bash
   npm run dev
   ```
   Keep it running while enabling **Long Connection** + `im.message.receive_v1` in both Feishu apps, then publish versions for both apps.
5. **Create the collaboration group**:
   ```bash
   npm run create-group
   ```
   Copy the printed `chat_id` into `ALLOWED_CHAT_IDS` in `.env`, and lock `ALLOWED_USER_UNION_IDS` to authorized `on_xxx` union IDs (inspect inbound logs after sending a test message if unknown).

## 4. Background Daemon Management

### macOS (`launchd`)

Install, rebuild, and load (or reload after code/config edits):

```bash
bash scripts/install-launchd.sh
```

Check status and logs:

```bash
launchctl list | grep feishu-agy-codex-bridge
tail -n 50 data/logs/bridge.out.log
tail -n 50 data/logs/bridge.err.log
```

Uninstall:

```bash
bash scripts/install-launchd.sh --uninstall
```

### Linux (`systemd --user`)

Adapt `scripts/feishu-agy-codex-bridge.service.example` to `~/.config/systemd/user/feishu-agy-codex-bridge.service`, then run `systemctl --user daemon-reload && systemctl --user enable --now feishu-agy-codex-bridge`.

## 5. In-Chat Operations & Security

- **Slash commands** (executed once across both bots via shared `message_id` dedup):
  - `/help` — Show collaboration guide and commands
  - `/status` — Show current `cwd`, `agyConversationId`, Codex session name, and queue counts
  - `/projects` — List project roots discovered in `~/.codex/state_5.sqlite`
  - `/cwd <index-or-path>` — Switch working directory and start a fresh Codex session epoch
  - `/reset` — Clear Antigravity conversation ID, recent context, and rotate Codex session epoch
  - `/stop` — Abort running tasks for both bots in the current chat/thread
- **File delivery security**: `[SEND_FILE:/abs/path]` and `[SEND_IMAGE:/abs/path]` automatically block `.env`, `.ssh`, `.gnupg`, `.aws`, `.npmrc`, `.pypirc`, `id_rsa`/`id_ed25519`, `clientSecret`, and any custom `BLOCKED_PATH_PATTERNS` configured in `.env`. Never print `.env` contents when inspecting config.

## 6. Troubleshooting

- **Feishu refuses to save Long Connection**: `npm run dev` (or `launchd`) is not running yet, or credentials in `.env` are wrong. Run `npm run check-bots` first.
- **`code=99991672` on file upload**: Missing `im:resource` scope or app version was not republished after adding permissions.
- **Error `230002` in DM (`p2p`)**: Only group chats support cross-bot `@` relay; `p2p` disables relay automatically because the other bot is not a member of the DM.
- **Long tasks cut off**: Default `TASK_TIMEOUT_SEC=0` disables wall-clock limits and relies on `IDLE_TIMEOUT_SEC=900` (kills only after 15 minutes of zero stdout/stderr activity).
- **Detailed guides**:
  - Feishu Open Platform permissions, events, and group setup: [references/feishu-setup.md](references/feishu-setup.md)
  - Full `.env` schema and daemon details: [references/configuration.md](references/configuration.md)

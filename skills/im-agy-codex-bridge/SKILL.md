---
name: im-agy-codex-bridge
description: Setup, configure, verify, run as a background service, and troubleshoot the Feishu/Lark, Telegram, DingTalk Stream, personal WeChat, and WeCom bridge connecting local Antigravity (agy) and OpenAI Codex (acpx). Use when the user asks to connect Antigravity and Codex to these channels, configure a WeCom Smart Bot Long Connection (企业微信智能机器人长连接), pair a WeChat bot by QR code, verify bot credentials, create a Feishu collaboration group, install or restart the launchd/systemd bridge daemon, configure TELEGRAM_PROXY_URL, file-delivery blocklists or timeouts, or debug WebSocket/polling, @mention relay, or permission errors.
---

# IM Antigravity × Codex Bridge

Run a local bridge service that connects **Antigravity (`agy`)** and **Codex (`acpx codex`)** into **Feishu/Lark** (WebSocket), **Telegram** (long polling), **DingTalk** (Stream), **personal WeChat** (iLink), and **WeCom** (Smart Bot Long Connection) with live progress, `[SEND_FILE]` / `[SEND_IMAGE]` uploads, and bounded bot-to-bot `@` relay where enabled.

## 1. Locate or Install the Bridge

- **Installed as an Antigravity plugin**: the runtime root sits two levels above this skill (`../..` from `SKILL.md`).
- **Prebuilt Release bundle** (no `npm install` or `tsc` needed): download `im-agy-codex-bridge-latest.zip` from GitHub Releases and run `bash install.sh` (or `npm run setup` inside the extracted folder).
- **One-command remote install**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/taobinxian/im-agy-codex-bridge/main/install.sh | bash
  ```
- Run all `npm` and `scripts/*` commands from the installed plugin/repo root.

## 2. Prerequisites

Verify local Node (`>=22.13`) and agent CLIs:

```bash
node -v
command -v agy
command -v acpx
```

If `agy` or `acpx` is outside default `PATH`, set `AGY_BIN` / `ACPX_BIN` in `.env` (auto-detection also checks `/opt/homebrew/bin`, `/opt/homebrew/opt/node/bin`, and `/usr/local/bin`).

## 3. First-Time Setup & Verification

Choose any combination of channels in the setup wizard. For Feishu, start the WebSocket bridge before saving Long Connection mode.

1. **If cloned from source without prebuilt `dist/`**, build once:
   ```bash
   npm install && npm run build
   ```
   *(Skip this step if installed from a Release zip/tarball or `install.sh`.)*
2. **Configure `.env` and verify bot tokens**:
   Run the interactive wizard (writes `.env` at mode `600`, preserves existing keys, and checks configured bots):
   ```bash
   npm run setup
   ```
   Or copy `.env.example` to `.env`, fill `AGY_FEISHU_APP_ID`, `AGY_FEISHU_APP_SECRET`, `CODEX_FEISHU_APP_ID`, `CODEX_FEISHU_APP_SECRET`, and run `npm run check-bots`. See [references/feishu-setup.md](references/feishu-setup.md) for app creation and batch permission JSON.
3. **Start the WebSocket bridge before saving Feishu Event Subscription**:
   ```bash
   npm start
   ```
   Keep it running while enabling **Long Connection** + `im.message.receive_v1` in both Feishu apps, then publish versions for both apps.
4. **Create a Feishu collaboration group**:
   ```bash
   npm run create-group
   ```
   Copy the printed `chat_id` into `ALLOWED_CHAT_IDS` in `.env`, and lock `ALLOWED_USER_UNION_IDS` to authorized `on_xxx` union IDs (inspect inbound logs after sending a test message if unknown).

Enable DingTalk by configuring two distinct Stream robots. Pair personal WeChat with `npm run weixin-login`. In a single-bot WeChat DM, send a regular message to Antigravity or use `/codex <task>` or `@Codex <task>` to reach Codex. Use `npm run weixin-login -- --bot codex` to pair a second account.

For WeCom, configure one or two Smart Bots in API Mode with Long Connection. With one bot, use `/agy <task>` and `/codex <task>` in the same chat. With two bots, @mention the desired bot in an internal group. Set `WECOM_ENABLE_RELAY=true` to enable dual-bot group relay. [WeCom setup guide](references/wecom-setup.md)

## 4. Background Daemon Management

### macOS (`launchd`)

Install/reload (automatically rebuilds if `src/` + `tsc` are present, or runs prebuilt `dist/index.js` directly):

```bash
bash scripts/install-launchd.sh
```

Check status and logs:

```bash
launchctl list | grep im-agy-codex-bridge
tail -n 50 data/logs/bridge.out.log
tail -n 50 data/logs/bridge.err.log
```

Uninstall:

```bash
bash scripts/install-launchd.sh --uninstall
```

### Linux (`systemd --user`)

Adapt `scripts/im-agy-codex-bridge.service.example` to `~/.config/systemd/user/im-agy-codex-bridge.service`, then run `systemctl --user daemon-reload && systemctl --user enable --now im-agy-codex-bridge`.

## 5. In-Chat Operations, Multi-Role Badges & Scheduled Supervision

- **Slash commands** (executed once across both bots via shared `message_id` dedup):
  - `/help` — Show collaboration guide and commands
  - `/status` — Show current `cwd`, `agyConversationId`, Codex session name, queue counts, and active scheduled supervision count
  - `/cron` (or `/cron list | runs <S#> | pause <S#> | resume <S#> | del <S#> [reason] | run <S#>`) — Manage persistent SQLite scheduled reminders and supervision checks in the current chat (`data/scheduler.db`)
  - `/projects` — List project roots discovered in `~/.codex/state_5.sqlite`
  - `/cwd <index-or-path>` — Switch working directory and start a fresh Codex session epoch
  - `/reset` — Clear Antigravity conversation ID, recent context, and rotate Codex session epoch
  - `/stop` — Abort running tasks for both bots in the current chat/thread
- **Starship role badges & mentions**:
  - Replies starting with `[ROLE:P01]`..`[ROLE:P07]` (or `[ROLE:P05:到点查岗]`) outside code blocks automatically render the corresponding Starship workstation header and color template on Feishu Card 2.0 and emit `[StarshipRole]` telemetry for the Starship dashboard.
  - On Feishu and DingTalk group chats, `[AT_USER:<openId/userId>:<姓名>]` (or `[AT_ALL]`) outside code blocks renders native `@` mentions.
- **Persistent CLI scheduler (`dist/scripts/bridge-cron.js`)**:
  - Agents running in headless bridge mode must never block on in-turn `schedule()`; use `node dist/scripts/bridge-cron.js <create|list|runs|pause|resume|cancel|delete|probe> ...` against `data/scheduler.db` (polled every 15s without restarting the daemon).
- **File delivery security**: `[SEND_FILE:/abs/path]` and `[SEND_IMAGE:/abs/path]` automatically block `.env`, `.ssh`, `.gnupg`, `.aws`, `.npmrc`, `.pypirc`, `id_rsa`/`id_ed25519`, `clientSecret`, and any custom `BLOCKED_PATH_PATTERNS` configured in `.env`. Never print `.env` contents when inspecting config.

## 6. Troubleshooting

- **Feishu refuses to save Long Connection**: `npm start` (or `launchd`) is not running yet, or credentials in `.env` are wrong. Run `npm run check-bots` first.
- **`code=99991672` on file upload**: Missing `im:resource` scope or app version was not republished after adding permissions.
- **Error `230002` in DM (`p2p`)**: Only group chats support cross-bot `@` relay; `p2p` disables relay automatically because the other bot is not a member of the DM.
- **Long tasks cut off**: Default `TASK_TIMEOUT_SEC=0` disables wall-clock limits and relies on `IDLE_TIMEOUT_SEC=900` (kills only after 15 minutes of zero stdout/stderr activity).
- **WeChat session expired (-14)**: Run `npm run weixin-login` for the affected bot and restart the bridge to load the new credential.
- **Detailed guides**:
  - Feishu Open Platform permissions, events, and group setup: [references/feishu-setup.md](references/feishu-setup.md)
  - Telegram `@BotFather` setup, privacy mode, and `TELEGRAM_PROXY_URL`: [references/telegram-setup.md](references/telegram-setup.md)
  - DingTalk Stream robots, permissions, and AI Cards: [references/dingtalk-setup.md](references/dingtalk-setup.md)
  - Personal WeChat QR login and single- or dual-bot routing: [references/weixin-setup.md](references/weixin-setup.md)
  - WeCom Smart Bot Long Connection, credential verification, and internal groups [references/wecom-setup.md](references/wecom-setup.md)
  - Full `.env` schema and daemon details: [references/configuration.md](references/configuration.md)

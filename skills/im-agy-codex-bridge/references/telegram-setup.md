# Telegram Dual-Bot Setup Guide

This bridge supports running **2 independent Telegram bots** (one for Antigravity, one for Codex) via Bot API long polling (`getUpdates`), with optional HTTP/HTTPS proxy support and zero public webhook/IP requirements.

---

## 1. Create Two Bots via `@BotFather`

1. Open `@BotFather` in Telegram and run `/newbot` twice:
   - Bot #1 (e.g. `Antigravity` / `my_agy_bridge_bot`) → copy its token into `TELEGRAM_AGY_BOT_TOKEN`.
   - Bot #2 (e.g. `Codex` / `my_codex_bridge_bot`) → copy its token into `TELEGRAM_CODEX_BOT_TOKEN`.
2. **Disable Group Privacy Mode for both bots** (required so the bridge can read slash commands like `/status` and passive group context):
   - In `@BotFather`, send `/setprivacy` → pick Bot #1 → choose **Disable**.
   - Repeat `/setprivacy` → pick Bot #2 → choose **Disable**.
3. *(Optional)* Enable `/setjoingroups` → **Enable** on both bots if disabled.

---

## 2. Create a Collaboration Group & Find Numeric IDs

1. Create a Telegram group (or supergroup/forum topic group) and invite both bots (`@my_agy_bridge_bot` and `@my_codex_bridge_bot`).
2. Promote both bots to group admin (or leave normal member with Privacy Mode disabled) so they can see messages and edit progress cards cleanly.
3. Find your numeric `user_id` and group `chat_id` (e.g. `-100...`):
   - Message `@userinfobot` or run the bridge once with `TELEGRAM_ALLOWED_CHAT_IDS` / `TELEGRAM_ALLOWED_USER_IDS` blank, send a test message in the group, and read `[Inbound:telegram:agy] chat=-100... userId=123456789` from the bridge logs.
4. Put those numeric IDs into `.env`:
   ```env
   TELEGRAM_ALLOWED_CHAT_IDS=-1001234567890
   TELEGRAM_ALLOWED_USER_IDS=123456789
   ```

---

## 3. Configure Proxy (If Behind a Firewall)

Telegram polling uses Node's built-in HTTP/HTTPS stack and supports HTTP `CONNECT` proxies:

```env
TELEGRAM_PROXY_URL=http://127.0.0.1:1082
```

> Use your proxy tool's **HTTP** port (not `socks5://`). Setting `TELEGRAM_PROXY_URL` inside `.env` also ensures background `launchd` / `systemd` services use the proxy automatically without relying on shell environment variables.

---

## 4. Verify & Run

```bash
npm run check-bots
npm start
```

- Direct messages (`private` chat) disable cross-bot relay automatically.
- Group messages trigger `@Antigravity` / `@Codex` turns and convert bot-to-bot `@` mentions into real `@bot_username` mentions while dispatching the relay turn locally (because Telegram bots do not receive other bots' messages via `getUpdates`).

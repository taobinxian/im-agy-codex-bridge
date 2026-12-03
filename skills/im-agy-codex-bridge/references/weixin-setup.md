# Personal WeChat (iLink) Setup

Run from the bridge root after building or installing the packaged release.

```bash
npm run weixin-login
```

Scan the terminal QR code with your phone, confirm the connection, and enter a verification code if prompted. Login saves the bridge's dedicated credentials to `data/weixin-bot.json` with mode `0600` and prints the account and iLink user IDs. Set `WEIXIN_ALLOWED_USER_IDS` to the printed user ID to restrict access. Pair a separate WeChat bot for this bridge. Do not copy or reuse an OpenClaw bot token.

The bridge enables WeChat when the primary credential file contains a token or `WEIXIN_BOT_TOKEN` is set. `WEIXIN_ENABLED=false` disables it. Set `WEIXIN_CREDENTIAL_FILE` for a custom path. The account's paired API URL is used by default, with `WEIXIN_BASE_URL` available as an override. Use `npm run check-bots` to check which account and mode the bridge will load, then use `npm start` to enable polling.

## Single-bot mode

Send a personal DM to the paired bot. Plain messages and `/agy <task>` go to Antigravity. `/codex <task>` and `@Codex <task>` go to Codex, whose text replies start with `[Codex]`. `/help`, `/status`, `/projects`, `/cwd`, `/reset`, and `/stop` work in the same DM.

WeChat uses its native typing indicator during a turn and sends the final reply as plain text. The bridge can send images, videos, and files up to 30 MB.

## Dual-bot mode

Pair a second, distinct bot for Codex if you want a separate DM for each agent.

```bash
npm run weixin-login -- --bot codex
```

The second login writes `data/weixin-codex-bot.json` by default. You can set `WEIXIN_CODEX_CREDENTIAL_FILE` to override the path or `WEIXIN_CODEX_BOT_TOKEN` to provide a token directly. Include both authorized iLink user IDs in `WEIXIN_ALLOWED_USER_IDS` if they differ. Each bot writes a separate polling cursor with mode `0600` and resumes from that cursor on restart.

If polling reports session expiry `-14`, re-run login for the affected bot and restart the bridge to load the new credential.

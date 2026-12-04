# Configuration & Operations Reference

## Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `AGY_FEISHU_APP_ID` / `AGY_FEISHU_APP_SECRET` | Optional if another channel is configured | Credentials for the Antigravity Feishu app |
| `AGY_BOT_NAME` / `AGY_BOT_OPEN_ID` | `Antigravity` / auto | Display name & optional `open_id` override |
| `CODEX_FEISHU_APP_ID` / `CODEX_FEISHU_APP_SECRET` | Optional if another channel is configured | Credentials for the Codex Feishu app |
| `CODEX_BOT_NAME` / `CODEX_BOT_OPEN_ID` | `Codex` / auto | Display name & optional `open_id` override |
| `FEISHU_DOMAIN` | `feishu` | `feishu` (China) or `lark` (International) |
| `TELEGRAM_AGY_BOT_TOKEN` / `TELEGRAM_AGY_BOT_NAME` | Optional / `Antigravity` | `@BotFather` token & display name for Telegram Antigravity bot |
| `TELEGRAM_CODEX_BOT_TOKEN` / `TELEGRAM_CODEX_BOT_NAME` | Optional / `Codex` | `@BotFather` token & display name for Telegram Codex bot |
| `TELEGRAM_ALLOWED_CHAT_IDS` | Empty (all joined) | Comma-separated Telegram numeric `chat_id`s (e.g. `-100...`) |
| `TELEGRAM_ALLOWED_USER_IDS` | Empty (all humans) | Comma-separated Telegram numeric `user_id`s |
| `TELEGRAM_PROXY_URL` | `HTTPS_PROXY` / empty | HTTP/HTTPS proxy URL for `api.telegram.org` (e.g. `http://127.0.0.1:1082`) |
| `TELEGRAM_API_BASE_URL` | `https://api.telegram.org` | Optional Telegram Bot API base URL override |
| `DINGTALK_AGY_CLIENT_ID` / `DINGTALK_AGY_CLIENT_SECRET` | Empty | Antigravity DingTalk Stream app credentials. Either complete credential pair enables single-bot mode with that agent as the default. |
| `DINGTALK_CODEX_CLIENT_ID` / `DINGTALK_CODEX_CLIENT_SECRET` | Empty | Codex DingTalk Stream app credentials. Configure both pairs with distinct Client IDs for dual-bot mode and group relay. |
| `DINGTALK_AGY_BOT_NAME` / `DINGTALK_CODEX_BOT_NAME` | `Antigravity` / `Codex` | Display names and mention aliases for both agents in either mode |
| `DINGTALK_AGY_ROBOT_CODE` / `DINGTALK_CODEX_ROBOT_CODE` | Client IDs | Robot codes used for OpenAPI sending |
| `DINGTALK_AGY_CARD_TEMPLATE_ID` / `DINGTALK_CODEX_CARD_TEMPLATE_ID` | Empty | Optional streaming AI Card template IDs |
| `DINGTALK_CARD_CONTENT_KEY` | `content` | Card template Markdown variable |
| `DINGTALK_ALLOWED_CHAT_IDS` / `DINGTALK_ALLOWED_USER_IDS` | Empty | Comma-separated conversation and user ID allowlists |
| `WEIXIN_ENABLED` | Auto when a primary token is available | `false` disables the channel and `true` requires credentials |
| `WEIXIN_CREDENTIAL_FILE` / `WEIXIN_CODEX_CREDENTIAL_FILE` | `./data/weixin-bot.json` / `./data/weixin-codex-bot.json` | Credential files created by `npm run weixin-login` |
| `WEIXIN_BOT_TOKEN` / `WEIXIN_CODEX_BOT_TOKEN` | Credential file `botToken` | Optional token overrides. A distinct Codex token enables dual-bot mode. |
| `WEIXIN_BASE_URL` | Credential file `baseUrl` or `https://ilinkai.weixin.qq.com` | Override for both bots' iLink API URLs |
| `WEIXIN_CDN_BASE_URL` | `https://novac2c.cdn.weixin.qq.com/c2c` | CDN fallback for media uploads |
| `WEIXIN_AGY_BOT_NAME` / `WEIXIN_CODEX_BOT_NAME` | `Antigravity` / `Codex` | Agent display names |
| `WEIXIN_ALLOWED_USER_IDS` | Empty | Comma-separated iLink user IDs printed by login |
| `WEIXIN_SYNC_BUF_FILE` / `WEIXIN_CODEX_SYNC_BUF_FILE` | `./data/weixin-sync-buf.json` / `./data/weixin-codex-sync-buf.json` | Separate polling cursors saved with mode `0600` |
| `WECOM_AGY_BOT_ID` / `WECOM_AGY_BOT_SECRET` | Empty | Antigravity Smart Bot credentials. Either complete credential pair enables WeCom. |
| `WECOM_CODEX_BOT_ID` / `WECOM_CODEX_BOT_SECRET` | Empty | Codex Smart Bot credentials. Configure both pairs with distinct BotIDs for dual-bot mode. |
| `WECOM_AGY_BOT_NAME` / `WECOM_CODEX_BOT_NAME` | `Antigravity` / `Codex` | Display names and mention aliases |
| `WECOM_ENABLE_RELAY` | `false` | Enables local automatic group handoff when both bots are configured |
| `WECOM_WS_URL` | SDK default `wss://openws.work.weixin.qq.com` | Optional WebSocket URL override |
| `WECOM_ALLOWED_CHAT_IDS` | Empty (all visible chats) | Comma-separated group `chatid` values or DM `userid` values |
| `WECOM_ALLOWED_USER_IDS` | Empty (all visible users) | Comma-separated `from.userid` values. Both allowlists apply when configured. |
| `DEFAULT_CWD` | `$HOME` | Initial working directory for new chats (supports `~/`) |
| `ALLOWED_CHAT_IDS` | Empty (all joined) | Comma-separated `oc_xxx` chat allowlist |
| `ALLOWED_USER_UNION_IDS` | Empty (all humans) | Comma-separated `on_xxx` user allowlist |
| `GROUP_NAME` | `Antigravity × Codex Collaboration` | Default name used by `npm run create-group` |
| `OWNER_OPEN_ID` / `OWNER_MOBILE` / `OWNER_EMAIL` | Empty | Owner lookup for `npm run create-group` |
| `AGY_BIN` | Auto (`PATH` / Homebrew) | Path to `agy` CLI binary |
| `AGY_MODEL` | CLI default | Optional `--model` flag passed to `agy` |
| `AGY_MODE` | `auto` | `auto` \| `accept-edits` \| `plan` |
| `AGY_SKIP_PERMISSIONS` | `true` | Pass `--dangerously-skip-permissions` to `agy` |
| `ACPX_BIN` | Auto (`PATH` / Homebrew) | Path to `acpx` CLI binary |
| `CODEX_MODEL` | CLI default | Optional `--model` / `set model` passed to `acpx codex` |
| `CODEX_REASONING_EFFORT` | CLI default | Optional `set reasoning_effort` passed to `acpx codex` |
| `CODEX_PERMISSIONS` | `approve-all` | `approve-all` \| `approve-reads` |
| `SESSION_SCOPE` | `chat` | `chat` (shared per chat) \| `thread` (per thread/root). WeCom scopes sessions per chat as `wc:<chatId>`. |
| `TASK_TIMEOUT_SEC` | `0` | Hard total wall-clock cap in seconds (`0` = disabled) |
| `IDLE_TIMEOUT_SEC` | `900` | Kill child process after N seconds with no output |
| `MAX_BOT_HOPS` | `6` | Maximum bot-to-bot `@mention` relays per user trigger |
| `BLOCKED_PATH_PATTERNS` | Empty | Extra comma-separated path substrings or `/regex/` blocked from upload |
| `STATE_FILE` | `./data/state.json` | Persistent JSON store for sessions and recent context |

## File Delivery Guardrails

When a runner emits `[SEND_FILE:/abs/path]` or `[SEND_IMAGE:/abs/path]` outside Markdown code spans:
- The per-file limit is 20 MB for DingTalk and WeCom and 30 MB for other channels. Empty files are rejected.
- Images (`<= 10 MB`, `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`/`.ico`/`.tiff`/`.heic`) upload via Feishu `im.v1.image.create` or Telegram `sendPhoto`; other files upload via Feishu `im.v1.file.create` or Telegram `sendDocument`.
- DingTalk uploads with the media API. WeChat sends images, videos, and files through the encrypted iLink CDN. WeCom uploads images, MP4 videos, and files using Smart Bot media upload.
- Built-in path blocks cover `.env`, `.env.*`, `*clientsecret*`, `.ssh/`, `.gnupg/`, `.aws/`, `.npmrc`, `.pypirc`, SSH key names, `.hermes/.env`, `.openclaw/openclaw.json`, and `.openclaw/openclaw-weixin/`. WeChat credential files and polling cursors are blocked from upload.
- Add organization-specific vault folders to `BLOCKED_PATH_PATTERNS` (e.g., `BLOCKED_PATH_PATTERNS=vault/secrets,/private-keys\/.*\.pem$/i`).

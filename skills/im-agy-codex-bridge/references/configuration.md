# Configuration & Operations Reference

## Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `AGY_FEISHU_APP_ID` / `AGY_FEISHU_APP_SECRET` | Optional (if Telegram set) | Credentials for the Antigravity Feishu app |
| `AGY_BOT_NAME` / `AGY_BOT_OPEN_ID` | `Antigravity` / auto | Display name & optional `open_id` override |
| `CODEX_FEISHU_APP_ID` / `CODEX_FEISHU_APP_SECRET` | Optional (if Telegram set) | Credentials for the Codex Feishu app |
| `CODEX_BOT_NAME` / `CODEX_BOT_OPEN_ID` | `Codex` / auto | Display name & optional `open_id` override |
| `FEISHU_DOMAIN` | `feishu` | `feishu` (China) or `lark` (International) |
| `TELEGRAM_AGY_BOT_TOKEN` / `TELEGRAM_AGY_BOT_NAME` | Optional / `Antigravity` | `@BotFather` token & display name for Telegram Antigravity bot |
| `TELEGRAM_CODEX_BOT_TOKEN` / `TELEGRAM_CODEX_BOT_NAME` | Optional / `Codex` | `@BotFather` token & display name for Telegram Codex bot |
| `TELEGRAM_ALLOWED_CHAT_IDS` | Empty (all joined) | Comma-separated Telegram numeric `chat_id`s (e.g. `-100...`) |
| `TELEGRAM_ALLOWED_USER_IDS` | Empty (all humans) | Comma-separated Telegram numeric `user_id`s |
| `TELEGRAM_PROXY_URL` | `HTTPS_PROXY` / empty | HTTP/HTTPS proxy URL for `api.telegram.org` (e.g. `http://127.0.0.1:1082`) |
| `TELEGRAM_API_BASE_URL` | `https://api.telegram.org` | Optional Telegram Bot API base URL override |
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
| `SESSION_SCOPE` | `chat` | `chat` (shared per chat) \| `thread` (per thread/root) |
| `TASK_TIMEOUT_SEC` | `0` | Hard total wall-clock cap in seconds (`0` = disabled) |
| `IDLE_TIMEOUT_SEC` | `900` | Kill child process after N seconds with no output |
| `MAX_BOT_HOPS` | `6` | Maximum bot-to-bot `@mention` relays per user trigger |
| `BLOCKED_PATH_PATTERNS` | Empty | Extra comma-separated path substrings or `/regex/` blocked from upload |
| `STATE_FILE` | `./data/state.json` | Persistent JSON store for sessions and recent context |

## File Delivery Guardrails

When a runner emits `[SEND_FILE:/abs/path]` or `[SEND_IMAGE:/abs/path]` outside Markdown code spans:
- Files larger than 30 MB or empty (`0` bytes) are rejected.
- Images (`<= 10 MB`, `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`/`.ico`/`.tiff`/`.heic`) upload via Feishu `im.v1.image.create` or Telegram `sendPhoto`; other files upload via Feishu `im.v1.file.create` or Telegram `sendDocument`.
- Built-in secret blocks always reject: `.env`, `.env.*`, `*clientsecret*`, `.ssh/`, `.gnupg/`, `.aws/`, `.npmrc`, `.pypirc`, `id_rsa`/`id_ed25519`/`id_ecdsa`, `.openclaw/openclaw.json`, `.hermes/.env`.
- Add organization-specific vault folders to `BLOCKED_PATH_PATTERNS` (e.g., `BLOCKED_PATH_PATTERNS=vault/secrets,/private-keys\/.*\.pem$/i`).

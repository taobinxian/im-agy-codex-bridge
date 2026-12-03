# WeCom Smart Bot Long Connection

1. In the WeCom **Admin Console**, open **Manage Tools → Smart Bot → API Mode → Long Connection** (管理工具 → 智能机器人 → API 模式 → 长连接).
2. Create one Smart Bot and copy its **BotID** and **Secret**. For dual-bot mode, create a second Smart Bot with its own credentials. Set each bot's visibility to the intended users.
3. Run `npm run setup`, pick **WeCom Smart Bot (Long Connection)**, and select **agy**, **codex**, or **both**. The wizard saves `.env` with mode `0600` and verifies authentication. For manual setup, populate a complete pair of `WECOM_AGY_BOT_ID` and `WECOM_AGY_BOT_SECRET`, a complete pair of `WECOM_CODEX_BOT_ID` and `WECOM_CODEX_BOT_SECRET`, or both. Use the exact WeCom bot names for `WECOM_AGY_BOT_NAME` and `WECOM_CODEX_BOT_NAME` so the bridge can remove the leading mention.
4. Set `WECOM_ALLOWED_USER_IDS` to authorized WeCom user IDs and optionally set `WECOM_ALLOWED_CHAT_IDS` to internal group chat IDs or direct-message user IDs. Separate multiple entries with commas. An empty allowlist permits any value WeCom delivers.
5. For manual verification, run `npm run check-bots` before starting the bridge with `npm start`. Use one connection per BotID. A verification connection for a BotID already in use can displace the active connection.

## Direct Messages and Internal Groups

- **Direct messages** can be sent to either installed bot.
- **Internal groups** can add a Smart Bot. Use WeCom's @mention picker to mention it in each request, for example `@Antigravity /help`. External group chats cannot add these Smart Bots.
- **One bot** defaults to the agent whose credentials you configured. Use `/agy <task>`, `/codex <task>`, `@Antigravity <task>`, or `@Codex <task>` to select an agent. In a group, first use the picker to mention the physical bot, then enter the command or agent selector. Replies from the secondary agent carry its name.
- **Two bots** respond through the bot you message or mention. Set `WECOM_ENABLE_RELAY=true` for local automatic handoffs in groups. The default is `false`.

The bridge uses WeCom native streaming for progress and attempts a proactive Markdown message when a callback expires. It accepts text, text from mixed messages, and voice transcriptions, including quoted text. File directives can send images, MP4 videos, and other files up to 20 MB. Chat state uses `wc:<chatId>`. See the [configuration reference](configuration.md).

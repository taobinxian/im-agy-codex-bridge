# DingTalk Stream Setup

1. Create one enterprise app for single-bot mode or two for dual-bot mode in the DingTalk developer console. Add a robot to each app, select Stream mode for receiving robot messages, and publish each app to users who should have access.
2. Run `npm run setup`, select DingTalk, and choose `agy`, `codex`, or `both`. For manual setup, fill `DINGTALK_AGY_CLIENT_ID` and `DINGTALK_AGY_CLIENT_SECRET` for Antigravity, or `DINGTALK_CODEX_CLIENT_ID` and `DINGTALK_CODEX_CLIENT_SECRET` for Codex. Use distinct Client IDs when you configure both pairs. Set each configured app's `DINGTALK_*_ROBOT_CODE` if the console assigns a code different from the Client ID.
3. Grant each configured app access to send group and direct robot messages through OpenAPI and to upload media if you use attachments. Add the configured robot or robots to the group, or message a configured robot directly.
4. Run `npm run check-bots` to verify access-token retrieval and see which mode is configured. After starting the bridge, send `/status` in a direct message or mention a configured robot in the group and include `/status` in the message. Use `DINGTALK_ALLOWED_CHAT_IDS` for conversation IDs and `DINGTALK_ALLOWED_USER_IDS` for user IDs from `senderStaffId` (or `senderId` for events without a staff ID). Each accepts comma-separated values.

## Routing and replies

- **Single-bot.** The configured robot handles both agents and routes ordinary messages to its default agent. Start the message text with `/agy`, `/codex`, `@Antigravity`, or `@Codex` followed by the task to choose an agent. In groups, mention the configured DingTalk robot to deliver the message, then put the routing command or text mention at the start of the task. Replies from the other agent start with `[Antigravity]` or `[Codex]`. Automatic group relay is disabled.
- **Dual-bot.** Message the robot for the agent you want. When an agent replies with a peer mention in a group, the bridge dispatches the handoff locally and DingTalk displays the peer name as text. Each robot uses its own robot code and access token for OpenAPI sending.

## Optional streaming AI Cards

Publish an interactive AI Card template for the robot and grant the app permission to create, deliver, and stream card instances. The template needs a Markdown variable (default `content`) and a `flowStatus` parameter. Set `DINGTALK_AGY_CARD_TEMPLATE_ID` or `DINGTALK_CODEX_CARD_TEMPLATE_ID` for each configured robot that should use AI Cards. In single-bot mode, both agents use the configured robot's template. Set `DINGTALK_CARD_CONTENT_KEY` if the Markdown variable uses a different name.

Without a template, the bot sends an initial progress message and a separate final Markdown message. Fallback delivery uses an unexpired session webhook when available and OpenAPI otherwise. Local images and files use the media API and are limited to 20 MB per attachment.

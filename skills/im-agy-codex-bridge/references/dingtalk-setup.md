# DingTalk Stream Setup

1. Create two enterprise apps in the DingTalk developer console, one for Antigravity and one for Codex. Add a robot to each app, select Stream mode for receiving robot messages, and publish both apps to users who should have access.
2. Copy the two Client IDs and Client Secrets into the corresponding `DINGTALK_AGY_CLIENT_ID`, `DINGTALK_AGY_CLIENT_SECRET`, `DINGTALK_CODEX_CLIENT_ID`, and `DINGTALK_CODEX_CLIENT_SECRET` keys. The setup wizard can collect these values. Set each `DINGTALK_*_ROBOT_CODE` if the console assigns a code different from the Client ID.
3. Grant the apps access to send group and direct robot messages through OpenAPI and to upload media if you use attachments. Add both robots to the same group for relay, or send either robot a direct message.
4. Run `npm run check-bots` to verify access-token retrieval. After starting the bridge, send `@Antigravity /status` in a group or `/status` in a direct message. Use `DINGTALK_ALLOWED_CHAT_IDS` for conversation IDs and `DINGTALK_ALLOWED_USER_IDS` for user IDs from `senderStaffId` (or `senderId` for events without a staff ID). Each accepts comma-separated values.

When an agent replies with a peer mention, the bridge dispatches the handoff locally. DingTalk displays the peer name as text. Both bots use their own robot code and access token when sending through OpenAPI.

## Optional streaming AI Cards

Publish an interactive AI Card template for the robot and grant the app permission to create, deliver, and stream card instances. The template needs a Markdown variable (default `content`) and a `flowStatus` parameter. Set `DINGTALK_AGY_CARD_TEMPLATE_ID` and/or `DINGTALK_CODEX_CARD_TEMPLATE_ID`. Set `DINGTALK_CARD_CONTENT_KEY` if the Markdown variable uses a different name.

Without a template, the bot sends an initial progress message and a separate final Markdown message. Fallback delivery uses an unexpired session webhook when available and OpenAPI otherwise. Local images and files use the media API and are limited to 20 MB per attachment.

# Feishu / Lark App Setup Guide

This bridge requires **2 independent Feishu Custom Apps** (one for Antigravity, one for Codex) so each bot has its own identity, avatar, `@mention` target, and WebSocket connection.

---

## 1. Create Both Custom Apps

1. Open the Feishu Open Platform (`https://open.feishu.cn/app`) or Lark Developer Console (`https://open.larksuite.com/app`).
2. Create App #1 (e.g. `Antigravity`) and App #2 (e.g. `Codex`).
3. In each app, go to **App Capabilities → Bot** and enable the **Bot** feature.
4. Copy each app's `App ID` and `App Secret` from **Credentials & Basic Info** into your local `.env`.

> Make sure neither App ID is already held open on a WebSocket by another gateway (e.g. OpenClaw or Hermes); Feishu distributes events across active connections for the same app.

---

## 2. Batch Import Permissions

In each app's **Development Configuration → Permissions & Scopes**, click **Batch Import/Export** and paste:

```json
{
  "scopes": {
    "tenant": [
      "im:chat",
      "im:chat:readonly",
      "im:message",
      "im:message:send_as_bot",
      "im:message.group_at_msg:readonly",
      "im:message.group_msg",
      "im:message.p2p_msg:readonly",
      "im:message.reactions:write_only",
      "im:resource",
      "contact:user.id:readonly"
    ],
    "user": []
  }
}
```

### Scope Purpose
- `im:message`, `im:message:send_as_bot`: Receive, send, reply, and patch interactive cards as a bot.
- `im:resource`: Upload local files and images for `[SEND_FILE:...]` and `[SEND_IMAGE:...]`.
- `im:message.group_at_msg:readonly`: Receive `@Bot` messages in group chats.
- `im:message.group_msg`: Allow bare slash commands (`/cwd`, `/status`, `/stop`) without `@Bot` and record recent group context (optional if your org restricts non-`@` group reads; invoke `@Bot /status` instead).
- `im:message.p2p_msg:readonly`: Receive direct messages to each bot.
- `im:chat`, `im:chat:readonly`: Used by `npm run create-group` to create the group and invite the Codex bot.
- `im:message.reactions:write_only`: Toggle the `OnIt` reaction while a turn is running.
- `contact:user.id:readonly`: Used only by `npm run create-group` when resolving `OWNER_MOBILE` or `OWNER_EMAIL` (not needed if you pass `OWNER_OPEN_ID`).

---

## 3. Configure Event Subscriptions (Order Matters)

Feishu validates that a live WebSocket client is connected **at the moment you save Long Connection mode**:

1. From `<repo-dir>`, create `.env`:
   ```bash
   cp .env.example .env && chmod 600 .env
   ```
   Fill `AGY_FEISHU_APP_ID`, `AGY_FEISHU_APP_SECRET`, `CODEX_FEISHU_APP_ID`, and `CODEX_FEISHU_APP_SECRET`.
2. Verify both bot tokens and local CLI binaries:
   ```bash
   npm run check-bots
   ```
3. Start the bridge locally and leave it running:
   ```bash
   npm run dev
   ```
4. For **both** Feishu apps, open **Event & Callback → Event Configuration**:
   - Select **Receive events via persistent connection (Long Connection)** and click **Save**.
   - Click **Add Events**, search for **Receive message (`im.message.receive_v1`)**, and add it.

---

## 4. Publish App Versions

After changing scopes or event subscriptions on either app:

1. Open **App Release → Version Management & Release**.
2. Click **Create a Version** (e.g. `1.0.0`).
3. Confirm **Availability** includes your account.
4. Submit and publish both apps.

---

## 5. Create the Collaboration Group

Once both apps are published, run:

```bash
npm run create-group
```

The script creates the group, sets you as owner (via `OWNER_OPEN_ID`, `OWNER_MOBILE`, or `OWNER_EMAIL`), invites the Codex bot, posts welcome messages, and prints the `chat_id` (`oc_xxx`). Add `ALLOWED_CHAT_IDS=<chat_id>` and `ALLOWED_USER_UNION_IDS=<your_on_xxx>` to `.env`, then restart the service.

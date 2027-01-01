import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  BotMessenger, IncomingMessage, MarkdownCardOptions, SendLocalFileResult, SendMarkdownCardOptions,
} from '../channels/types.js';
import type { BotId, WeixinBotConfig } from '../config.js';
import { chunkMessage, formatPlainAtMentions, validateSendableFilePath, type AtReplacement } from '../mentions.js';
import {
  getWeixinConfig, getWeixinUpdates, notifyWeixinStart, notifyWeixinStop, sendWeixinMessage,
  sendWeixinTyping, SESSION_EXPIRED_ERRCODE, UploadMediaType,
  type WeixinApiOptions, type WeixinMedia, type WeixinMessage, type WeixinMessageItem,
} from './api.js';
import { uploadWeixinMedia } from './cdn.js';
import { formatWeixinText } from './format.js';
import { writePrivateJson } from './storage.js';

const TYPING_TICKET_TTL_MS = 10 * 60_000;
const VIDEO_EXTENSION = /\.(mp4|mov|mkv|webm)$/i;

export function normalizeWeixinMessage(raw: WeixinMessage, botId: BotId): IncomingMessage | null {
  if (raw.message_type !== 1 || !raw.from_user_id?.trim()) return null;
  const userId = raw.from_user_id;
  const itemText = (item?: WeixinMessageItem) =>
    item?.type === 1 ? item.text_item?.text : item?.type === 3 ? item.voice_item?.text : undefined;
  const items = raw.item_list ?? [];
  const rawUserText = items.map(itemText).filter((value) => value?.trim()).join('\n').trim();
  const text = items.flatMap((item) => {
    const quote = itemText(item.ref_msg?.message_item) || item.ref_msg?.title;
    return [itemText(item), quote?.trim() ? `[引用] ${quote.trim()}` : undefined];
  }).filter((value) => value?.trim()).join('\n').trim();
  if (!text) return null;

  return {
    channel: 'weixin',
    botId,
    messageId: String(raw.message_id ?? raw.msg_id ?? `${userId}:${raw.create_time_ms ?? Date.now()}`),
    ...(raw.create_time_ms !== undefined && { createdAtMs: raw.create_time_ms }),
    chatId: userId,
    chatType: 'p2p',
    senderUserId: userId,
    senderOpenId: userId,
    senderType: 'user',
    messageType: 'text',
    text,
    ...(rawUserText !== text && { rawUserText }),
    mentionedSelf: true,
    mentions: [],
  };
}

export class WeixinBotClient implements BotMessenger {
  readonly channel = 'weixin' as const;
  readonly supportsCardEdit = false;
  readonly suppressInitialProgressMessage = true;
  readonly maxChunkChars = 3500;

  private readonly apiOpts: WeixinApiOptions;
  private readonly blockedPathPatterns: string[];
  private readonly contextTokens = new Map<string, string>();
  private readonly typingTickets = new Map<string, { ticket: string; expiresAt: number }>();
  private readonly typingRequests = new Map<string, Promise<void>>();
  private controller?: AbortController;
  private polling?: Promise<void>;
  private stopping?: Promise<void>;

  constructor(
    readonly botConfig: WeixinBotConfig,
    options: { fetchImpl?: typeof fetch; blockedPathPatterns?: string[] } = {},
  ) {
    this.apiOpts = { baseUrl: botConfig.baseUrl, token: botConfig.token, fetchImpl: options.fetchImpl };
    this.blockedPathPatterns = [
      ...(options.blockedPathPatterns ?? []),
      ...[botConfig.credentialFile, botConfig.syncBufFile].filter((value): value is string => Boolean(value)),
    ];
  }

  get id(): BotId { return this.botConfig.id; }
  get displayName(): string { return this.botConfig.name; }

  async init() {
    const { token, baseUrl, accountId } = this.botConfig;
    if (!token.trim() || !baseUrl.trim()) {
      throw new Error('WeChat bot token and base URL are required. Run "npm run weixin-login".');
    }
    console.log(`[Weixin:${this.id}] Ready: ${this.displayName} (accountId=${accountId ?? 'unknown'})`);
    return { accountId, baseUrl };
  }

  async start(onMessage: (msg: IncomingMessage) => Promise<void>): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    this.polling = this.poll(onMessage, controller.signal);
  }

  private async poll(onMessage: (msg: IncomingMessage) => Promise<void>, signal: AbortSignal): Promise<void> {
    let cursor = '';
    try {
      const data = JSON.parse(await fs.readFile(this.botConfig.syncBufFile, 'utf8')) as { get_updates_buf?: string };
      if (typeof data?.get_updates_buf === 'string') cursor = data.get_updates_buf;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[Weixin:${this.id}] Could not read saved get_updates_buf; starting with an empty cursor.`);
      }
    }
    if (signal.aborted) return;
    await notifyWeixinStart(this.apiOpts);
    let retryMs = 1000;
    let pollOpts = this.apiOpts;
    while (!signal.aborted) {
      try {
        const response = await getWeixinUpdates(pollOpts, cursor, signal);
        if (signal.aborted) return;
        if (response.errcode === SESSION_EXPIRED_ERRCODE || response.ret === SESSION_EXPIRED_ERRCODE) {
          console.warn('[Weixin] Session expired (-14). Run "npm run weixin-login" to re-authenticate.');
          await delay(60_000, undefined, { signal }).catch(() => undefined);
          continue;
        }
        if (response.ret || response.errcode) {
          throw new Error(`getupdates failed (ret=${response.ret ?? 0}, errcode=${response.errcode ?? 0})`);
        }
        if (typeof response.get_updates_buf === 'string' && response.get_updates_buf !== cursor) {
          await writePrivateJson(this.botConfig.syncBufFile, { get_updates_buf: response.get_updates_buf });
          cursor = response.get_updates_buf;
        }
        if (signal.aborted) return;
        for (const raw of response.msgs ?? []) {
          if (raw.from_user_id && raw.context_token) {
            this.contextTokens.set(raw.from_user_id, raw.context_token);
          }
          const msg = normalizeWeixinMessage(raw, this.id);
          if (msg) {
            void onMessage(msg).catch((err) => console.error(`[Weixin:${this.id}] Message handler failed:`, err));
          }
        }
        const timeout = response.longpolling_timeout_ms;
        if (timeout && timeout > 0) pollOpts = { ...this.apiOpts, longPollTimeoutMs: timeout };
        retryMs = 1000;
      } catch (err) {
        if (signal.aborted) return;
        console.warn(`[Weixin:${this.id}] Poll failed, retrying in ${retryMs}ms:`, err instanceof Error ? err.message : String(err));
        await delay(retryMs, undefined, { signal }).catch(() => undefined);
        retryMs = Math.min(retryMs * 2, 15_000);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (!this.controller) return;
    this.controller.abort();
    this.stopping = (async () => {
      try {
        await this.polling;
      } finally {
        await notifyWeixinStop(this.apiOpts);
        this.controller = undefined;
        this.polling = undefined;
        this.stopping = undefined;
      }
    })();
    return this.stopping;
  }

  sendTyping(chatId: string, active: boolean): Promise<void> {
    const previous = this.typingRequests.get(chatId) ?? Promise.resolve();
    const next = previous.then(async () => {
      let cached = this.typingTickets.get(chatId);
      if (!cached || cached.expiresAt <= Date.now()) {
        const result = await getWeixinConfig(this.apiOpts, chatId, this.contextTokens.get(chatId));
        if (result.ret) throw new Error(`WeChat getconfig failed (ret=${result.ret})`);
        if (!result.typing_ticket) return;
        cached = { ticket: result.typing_ticket, expiresAt: Date.now() + TYPING_TICKET_TTL_MS };
        this.typingTickets.set(chatId, cached);
      }
      await sendWeixinTyping(this.apiOpts, { ilink_user_id: chatId, typing_ticket: cached.ticket, status: active ? 1 : 2 });
    }).catch((err) => {
      this.typingTickets.delete(chatId);
      console.debug(`[Weixin:${this.id}] Typing indicator failed:`, err instanceof Error ? err.message : String(err));
    }).finally(() => {
      if (this.typingRequests.get(chatId) === next) this.typingRequests.delete(chatId);
    });
    this.typingRequests.set(chatId, next);
    return next;
  }

  private async sendItem(chatId: string, item: WeixinMessageItem): Promise<string> {
    const clientId = randomUUID();
    const response = await sendWeixinMessage(this.apiOpts, { msg: {
      from_user_id: '',
      to_user_id: chatId,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: [item],
      context_token: this.contextTokens.get(chatId),
    } });
    return response.message_id ?? clientId;
  }

  formatAtMentions(text: string, replacements: AtReplacement[]): string {
    return formatPlainAtMentions(text, replacements);
  }

  sendText(chatId: string, text: string, _replyToMessageId?: string): Promise<string[]> {
    return this.sendMarkdownCard(chatId, text);
  }

  async sendMarkdownCard(chatId: string, markdown: string, opts?: SendMarkdownCardOptions, prefix?: string): Promise<string[]> {
    const body = [opts?.title, markdown].filter(Boolean).join('\n\n');
    const text = formatWeixinText(body, opts?.footer, prefix);
    const sentIds: string[] = [];
    for (const chunk of chunkMessage(text, this.maxChunkChars)) {
      sentIds.push(await this.sendItem(chatId, { type: 1, text_item: { text: chunk } }));
    }
    return sentIds;
  }

  async updateMarkdownCard(_messageId: string, _markdown: string, _opts?: MarkdownCardOptions): Promise<boolean> {
    return false;
  }
  async addReaction(_messageId: string, _emojiType?: string): Promise<undefined> { return undefined; }
  async removeReaction(_messageId: string, _reactionId: string | undefined): Promise<void> {}

  async sendLocalFile(chatId: string, rawPath: string, _replyToMessageId?: string): Promise<SendLocalFileResult> {
    const file = validateSendableFilePath(rawPath, this.blockedPathPatterns, 30 * 1024 * 1024);
    if (!file.ok) return { ok: false, error: file.reason };
    const mediaType = file.isImage ? UploadMediaType.IMAGE :
      VIDEO_EXTENSION.test(file.resolvedPath) ? UploadMediaType.VIDEO : UploadMediaType.FILE;
    try {
      const upload = await uploadWeixinMedia({
        filePath: file.resolvedPath,
        toUserId: chatId,
        mediaType,
        apiOpts: this.apiOpts,
        cdnBaseUrl: this.botConfig.cdnBaseUrl,
      });
      const media: WeixinMedia = {
        encrypt_query_param: upload.downloadEncryptedQueryParam,
        aes_key: Buffer.from(upload.aeskeyHex, 'utf8').toString('base64'),
        encrypt_type: 1,
      };
      const item: WeixinMessageItem = mediaType === UploadMediaType.IMAGE
        ? { type: 2, image_item: { media, mid_size: upload.fileSizeCiphertext } }
        : mediaType === UploadMediaType.VIDEO
          ? { type: 5, video_item: { media, video_size: upload.fileSizeCiphertext } }
          : { type: 4, file_item: { media, file_name: path.basename(file.resolvedPath), len: String(upload.fileSize) } };
      return { ok: true, messageId: await this.sendItem(chatId, item) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export function createWeixinAgentMessenger(
  transport: WeixinBotClient, id: BotId, displayName: string, replyPrefix?: string,
): BotMessenger {
  return {
    id,
    displayName,
    channel: transport.channel,
    maxChunkChars: transport.maxChunkChars,
    supportsCardEdit: transport.supportsCardEdit,
    suppressInitialProgressMessage: transport.suppressInitialProgressMessage,
    sendTyping: transport.sendTyping.bind(transport),
    formatAtMentions: formatPlainAtMentions,
    sendText: (chatId, text) => transport.sendMarkdownCard(chatId, text, undefined, replyPrefix),
    sendMarkdownCard: (chatId, markdown, opts) => transport.sendMarkdownCard(chatId, markdown, opts, replyPrefix),
    updateMarkdownCard: transport.updateMarkdownCard.bind(transport),
    sendLocalFile: transport.sendLocalFile.bind(transport),
    addReaction: transport.addReaction.bind(transport),
    removeReaction: transport.removeReaction.bind(transport),
  };
}

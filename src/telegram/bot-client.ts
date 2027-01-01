import path from 'node:path';
import type {
  BotMessenger,
  IncomingMention,
  IncomingMessage,
  MarkdownCardOptions,
  SendLocalFileResult,
  SendMarkdownCardOptions,
} from '../channels/types.js';
import type { BotId, TelegramBotAppConfig } from '../config.js';
import {
  chunkMessage,
  formatTelegramAtMentions,
  validateSendableFilePath,
  type AtReplacement,
} from '../mentions.js';
import { buildPlainTelegramFallback, markdownToTelegramHtml } from './format.js';
import { TelegramApiError, telegramApiJson, telegramApiMultipart } from './http.js';

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
}

export interface TelegramMessageEntity {
  type: string;
  offset: number;
  length: number;
  user?: TelegramUser;
}

export interface TelegramMessage {
  message_id: number;
  date?: number;
  message_thread_id?: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  caption_entities?: TelegramMessageEntity[];
  reply_to_message?: {
    message_id: number;
    from?: TelegramUser;
  };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramBotInfo {
  userId?: string;
  username?: string;
  firstName?: string;
}

export interface TelegramIdentity {
  botId: BotId;
  botUserId?: string;
  username?: string;
  displayName: string;
  configName: string;
}

export function encodeTelegramMessageId(
  chatId: string | number,
  numericMessageId: string | number,
): string {
  return `${chatId}:${numericMessageId}`;
}

export function decodeTelegramMessageId(
  compositeId: string | undefined,
): { chatId: string; messageId: number } | null {
  if (!compositeId) return null;
  const idx = compositeId.lastIndexOf(':');
  if (idx <= 0) return null;
  const chatId = compositeId.slice(0, idx);
  const messageId = Number.parseInt(compositeId.slice(idx + 1), 10);
  if (!chatId || !Number.isFinite(messageId)) return null;
  return { chatId, messageId };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeTelegramUpdate(
  update: TelegramUpdate,
  identity: TelegramIdentity,
): IncomingMessage | null {
  const msg = update.message;
  if (!msg?.chat?.id || !msg.message_id) return null;
  if (msg.chat.type === 'channel') return null;
  if (!msg.from || msg.from.is_bot) return null;

  const rawText = msg.text ?? msg.caption ?? '';
  if (!rawText.trim()) return null;

  const chatType: 'p2p' | 'group' = msg.chat.type === 'private' ? 'p2p' : 'group';
  const entities = msg.text !== undefined ? (msg.entities ?? []) : (msg.caption_entities ?? []);
  const mentions: IncomingMention[] = [];
  let mentionedSelf = chatType === 'p2p';

  const selfUsernameLower = identity.username?.toLowerCase();

  for (const entity of entities) {
    const slice = rawText.slice(entity.offset, entity.offset + entity.length);
    if (entity.type === 'mention') {
      const handle = slice.replace(/^@+/, '');
      mentions.push({ key: slice, name: handle });
      if (selfUsernameLower && handle.toLowerCase() === selfUsernameLower) {
        mentionedSelf = true;
      }
    } else if (entity.type === 'text_mention' && entity.user) {
      const uid = String(entity.user.id);
      mentions.push({
        key: slice,
        openId: uid,
        name: entity.user.username || entity.user.first_name || slice,
      });
      if (identity.botUserId && uid === identity.botUserId) {
        mentionedSelf = true;
      }
    } else if (entity.type === 'bot_command' && selfUsernameLower) {
      if (slice.toLowerCase().endsWith(`@${selfUsernameLower}`)) {
        mentionedSelf = true;
      }
    }
  }

  if (
    !mentionedSelf &&
    identity.botUserId &&
    msg.reply_to_message?.from?.id !== undefined &&
    String(msg.reply_to_message.from.id) === identity.botUserId
  ) {
    mentionedSelf = true;
  }

  let cleanedText = rawText;
  if (identity.username) {
    const ownMentionRe = new RegExp(
      `(^|\\s)@${escapeRegExp(identity.username)}(?=$|[\\s\\p{P}:：,，.。!！?？;；])`,
      'giu',
    );
    cleanedText = cleanedText.replace(ownMentionRe, '$1');
  }
  cleanedText = cleanedText.replace(/[ \t]{2,}/g, ' ').trim();

  const senderDisplayName = msg.from.username
    ? `@${msg.from.username}`
    : [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || '用户';

  return {
    channel: 'telegram',
    botId: identity.botId,
    messageId: encodeTelegramMessageId(msg.chat.id, msg.message_id),
    ...(msg.date !== undefined && { createdAtMs: msg.date * 1000 }),
    chatId: String(msg.chat.id),
    chatType,
    threadId: msg.message_thread_id !== undefined ? String(msg.message_thread_id) : undefined,
    parentId:
      msg.reply_to_message?.message_id !== undefined
        ? encodeTelegramMessageId(msg.chat.id, msg.reply_to_message.message_id)
        : undefined,
    senderType: 'user',
    senderOpenId: String(msg.from.id),
    senderUserId: String(msg.from.id),
    senderDisplayName,
    messageType: msg.text !== undefined ? 'text' : 'media',
    text: cleanedText,
    rawUserText: rawText,
    mentionedSelf,
    mentions,
  };
}

function guessContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  if (ext === '.md') return 'text/markdown';
  if (ext === '.txt' || ext === '.log') return 'text/plain';
  return 'application/octet-stream';
}

export class TelegramBotClient implements BotMessenger {
  readonly id: BotId;
  readonly channel = 'telegram' as const;
  readonly maxChunkChars = 3800;
  readonly config: TelegramBotAppConfig;
  private readonly apiBaseUrl: string;
  private readonly proxyUrl?: string;
  private readonly blockedPathPatterns: string[];

  private botUserId?: string;
  private botUsername?: string;
  private resolvedName: string;
  private pollingController?: AbortController;
  private pollingPromise?: Promise<void>;

  constructor(
    config: TelegramBotAppConfig,
    options: {
      apiBaseUrl: string;
      proxyUrl?: string;
      blockedPathPatterns?: string[];
    },
  ) {
    this.id = config.id;
    this.config = config;
    this.apiBaseUrl = options.apiBaseUrl;
    this.proxyUrl = options.proxyUrl;
    this.blockedPathPatterns = options.blockedPathPatterns ?? [];
    this.resolvedName = config.name;
  }

  get openId(): string | undefined {
    return this.botUserId;
  }

  get username(): string | undefined {
    return this.botUsername;
  }

  get displayName(): string {
    return this.resolvedName;
  }

  formatAtMentions(text: string, replacements: AtReplacement[]): string {
    return formatTelegramAtMentions(text, replacements);
  }

  async init(): Promise<TelegramBotInfo> {
    const me = await telegramApiJson<TelegramUser>(
      this.apiBaseUrl,
      this.config.token,
      'getMe',
      {},
      { proxyUrl: this.proxyUrl, timeoutMs: 15_000 },
    );

    this.botUserId = String(me.id);
    this.botUsername = me.username;
    const envNameKey = this.id === 'agy' ? 'TELEGRAM_AGY_BOT_NAME' : 'TELEGRAM_CODEX_BOT_NAME';
    if (me.first_name && !process.env[envNameKey]?.trim()) {
      this.resolvedName = me.first_name;
    }

    try {
      await telegramApiJson(
        this.apiBaseUrl,
        this.config.token,
        'setMyCommands',
        {
          commands: [
            { command: 'help', description: 'Show collaboration guide and commands' },
            { command: 'status', description: 'Show current cwd, sessions, and queue status' },
            { command: 'projects', description: 'List Codex registered project directories' },
            { command: 'cwd', description: 'Switch working directory (/cwd <index|path>)' },
            { command: 'reset', description: 'Reset Antigravity and Codex contexts' },
            { command: 'stop', description: 'Abort running tasks in this chat' },
          ],
        },
        { proxyUrl: this.proxyUrl, timeoutMs: 10_000 },
      );
    } catch {
      // Non-fatal if bot command registration fails.
    }

    return {
      userId: this.botUserId,
      username: this.botUsername,
      firstName: me.first_name,
    };
  }

  async start(onMessage: (msg: IncomingMessage) => Promise<void>): Promise<void> {
    if (this.pollingController) return;
    const controller = new AbortController();
    this.pollingController = controller;
    const startedAtSec = Math.floor(Date.now() / 1000) - 5;

    this.pollingPromise = (async () => {
      let offset = 0;
      let backoffMs = 2000;

      while (!controller.signal.aborted) {
        try {
          const updates = await telegramApiJson<TelegramUpdate[]>(
            this.apiBaseUrl,
            this.config.token,
            'getUpdates',
            {
              offset,
              timeout: 25,
              allowed_updates: ['message'],
            },
            {
              proxyUrl: this.proxyUrl,
              timeoutMs: 35_000,
              signal: controller.signal,
            },
          );

          backoffMs = 2000;
          for (const update of updates) {
            if (update.update_id >= offset) {
              offset = update.update_id + 1;
            }
            const msgDate = update.message?.date;
            if (typeof msgDate === 'number' && msgDate < startedAtSec) {
              continue;
            }

            const normalized = normalizeTelegramUpdate(update, {
              botId: this.id,
              botUserId: this.botUserId,
              username: this.botUsername,
              displayName: this.resolvedName,
              configName: this.config.name,
            });
            if (!normalized) continue;

            console.log(
              `[Inbound:telegram:${normalized.botId}] chat=${normalized.chatId} (${normalized.chatType}) userId=${normalized.senderUserId ?? '-'} mentionedSelf=${normalized.mentionedSelf}`,
            );
            void onMessage(normalized).catch((err) => {
              console.error(`[TelegramBot:${this.id}] Unhandled message handler error:`, err);
            });
          }
        } catch (err) {
          if (controller.signal.aborted) break;
          console.warn(
            `[TelegramBot:${this.id}] Polling error, retrying in ${backoffMs}ms:`,
            err instanceof Error ? err.message : String(err),
          );
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, backoffMs);
            t.unref();
            controller.signal.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
          backoffMs = Math.min(15_000, backoffMs * 2);
        }
      }
    })();
  }

  stop(): void {
    this.pollingController?.abort();
    this.pollingController = undefined;
  }

  private async sendSingleMessage(
    chatId: string,
    text: string,
    parseMode?: 'HTML',
    replyToMessageId?: string,
  ): Promise<string | undefined> {
    const decodedReply = decodeTelegramMessageId(replyToMessageId);
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    };
    if (parseMode) {
      payload.parse_mode = parseMode;
    }
    if (decodedReply && decodedReply.chatId === chatId) {
      payload.reply_to_message_id = decodedReply.messageId;
    }

    try {
      const sent = await telegramApiJson<TelegramMessage>(
        this.apiBaseUrl,
        this.config.token,
        'sendMessage',
        payload,
        { proxyUrl: this.proxyUrl, timeoutMs: 20_000 },
      );
      return encodeTelegramMessageId(chatId, sent.message_id);
    } catch (err) {
      // Retry without reply_to_message_id if target message was deleted or inaccessible.
      if (payload.reply_to_message_id !== undefined && err instanceof TelegramApiError && err.errorCode === 400) {
        delete payload.reply_to_message_id;
        const sent = await telegramApiJson<TelegramMessage>(
          this.apiBaseUrl,
          this.config.token,
          'sendMessage',
          payload,
          { proxyUrl: this.proxyUrl, timeoutMs: 20_000 },
        );
        return encodeTelegramMessageId(chatId, sent.message_id);
      }
      throw err;
    }
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string[]> {
    const chunks = chunkMessage(text, this.maxChunkChars);
    const createdIds: string[] = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const id = await this.sendSingleMessage(
        chatId,
        chunks[i],
        undefined,
        i === 0 ? replyToMessageId : undefined,
      );
      if (id) createdIds.push(id);
    }
    return createdIds;
  }

  async sendMarkdownCard(
    chatId: string,
    markdown: string,
    opts?: SendMarkdownCardOptions,
  ): Promise<string[]> {
    const chunks = chunkMessage(markdown, this.maxChunkChars);
    if (chunks.length === 0) return [];
    const createdIds: string[] = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1;
      const cardOpts: MarkdownCardOptions = {
        title: i === 0 ? opts?.title : undefined,
        template: opts?.template,
        footer: isLast ? opts?.footer : undefined,
      };
      const html = markdownToTelegramHtml(chunks[i], cardOpts);
      const replyId = i === 0 ? opts?.replyToMessageId : undefined;

      try {
        const id = await this.sendSingleMessage(chatId, html, 'HTML', replyId);
        if (id) createdIds.push(id);
      } catch (err) {
        if (err instanceof TelegramApiError && err.errorCode === 400) {
          const fallback = buildPlainTelegramFallback(chunks[i], cardOpts);
          const id = await this.sendSingleMessage(chatId, fallback, undefined, replyId);
          if (id) createdIds.push(id);
        } else {
          throw err;
        }
      }
    }

    return createdIds;
  }

  async updateMarkdownCard(
    compositeMessageId: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<boolean> {
    const decoded = decodeTelegramMessageId(compositeMessageId);
    if (!decoded) return false;

    const html = markdownToTelegramHtml(markdown, opts);
    try {
      await telegramApiJson(
        this.apiBaseUrl,
        this.config.token,
        'editMessageText',
        {
          chat_id: decoded.chatId,
          message_id: decoded.messageId,
          text: html,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        },
        { proxyUrl: this.proxyUrl, timeoutMs: 15_000 },
      );
      return true;
    } catch (err) {
      if (err instanceof TelegramApiError) {
        if (err.message.includes('message is not modified')) {
          return true;
        }
        if (err.errorCode === 400) {
          try {
            await telegramApiJson(
              this.apiBaseUrl,
              this.config.token,
              'editMessageText',
              {
                chat_id: decoded.chatId,
                message_id: decoded.messageId,
                text: buildPlainTelegramFallback(markdown, opts),
                disable_web_page_preview: true,
              },
              { proxyUrl: this.proxyUrl, timeoutMs: 15_000 },
            );
            return true;
          } catch (fallbackErr) {
            if (
              fallbackErr instanceof TelegramApiError &&
              fallbackErr.message.includes('message is not modified')
            ) {
              return true;
            }
            console.warn(
              `[TelegramBot:${this.id}] editMessageText fallback error:`,
              fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
            );
            return false;
          }
        }
      }
      console.warn(
        `[TelegramBot:${this.id}] editMessageText error:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  async sendLocalFile(
    chatId: string,
    rawPath: string,
    replyToMessageId?: string,
  ): Promise<SendLocalFileResult> {
    const check = validateSendableFilePath(rawPath, this.blockedPathPatterns);
    if (!check.ok) {
      return { ok: false, error: check.reason };
    }

    const decodedReply = decodeTelegramMessageId(replyToMessageId);
    const fields: Record<string, string> = { chat_id: chatId };
    if (decodedReply && decodedReply.chatId === chatId) {
      fields.reply_to_message_id = String(decodedReply.messageId);
    }

    const usePhoto = check.isImage && check.size <= 10 * 1024 * 1024;
    const method = usePhoto ? 'sendPhoto' : 'sendDocument';
    const fieldName = usePhoto ? 'photo' : 'document';

    try {
      const sent = await telegramApiMultipart<TelegramMessage>(
        this.apiBaseUrl,
        this.config.token,
        method,
        fields,
        {
          fieldName,
          filePath: check.resolvedPath,
          fileName: path.basename(check.resolvedPath),
          contentType: guessContentType(check.resolvedPath),
        },
        { proxyUrl: this.proxyUrl, timeoutMs: 60_000 },
      );
      return { ok: true, messageId: encodeTelegramMessageId(chatId, sent.message_id) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async addReaction(compositeMessageId: string): Promise<string | undefined> {
    const decoded = decodeTelegramMessageId(compositeMessageId);
    if (!decoded) return undefined;

    void telegramApiJson(
      this.apiBaseUrl,
      this.config.token,
      'sendChatAction',
      { chat_id: decoded.chatId, action: 'typing' },
      { proxyUrl: this.proxyUrl, timeoutMs: 8_000 },
    ).catch(() => undefined);

    try {
      await telegramApiJson(
        this.apiBaseUrl,
        this.config.token,
        'setMessageReaction',
        {
          chat_id: decoded.chatId,
          message_id: decoded.messageId,
          reaction: [{ type: 'emoji', emoji: '👀' }],
        },
        { proxyUrl: this.proxyUrl, timeoutMs: 8_000 },
      );
      return '👀';
    } catch {
      return undefined;
    }
  }

  async removeReaction(): Promise<void> {
    return;
  }
}

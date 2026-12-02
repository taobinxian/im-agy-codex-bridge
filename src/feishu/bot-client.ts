import fs from 'node:fs';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import type {
  BotMessenger,
  IncomingMention,
  IncomingMessage,
  MarkdownCardOptions,
  SendLocalFileResult,
  SendMarkdownCardOptions,
} from '../channels/types.js';
import type { BotAppConfig, BotId, FeishuDomain } from '../config.js';
import {
  chunkMessage,
  formatFeishuCardAtMentions,
  validateSendableFilePath,
  type AtReplacement,
} from '../mentions.js';

export type {
  IncomingMention,
  IncomingMessage,
  MarkdownCardOptions,
  SendLocalFileResult,
  SendMarkdownCardOptions,
};

export interface FeishuBotInfo {
  openId?: string;
  appName?: string;
}

interface RawReceiveEvent {
  sender?: {
    sender_id?: {
      open_id?: string;
      user_id?: string;
      union_id?: string;
    };
    sender_type?: string;
  };
  message?: {
    message_id?: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    mentions?: Array<{
      key?: string;
      id?: {
        open_id?: string;
        user_id?: string;
        union_id?: string;
      };
      name?: string;
    }>;
  };
}

const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;

function toSdkDomain(domain: FeishuDomain): lark.Domain {
  return domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
}

function mapFeishuFileType(filePath: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
}

function formatFeishuApiError(err: unknown): string {
  if (err && typeof err === 'object') {
    const respData = (err as { response?: { data?: { code?: number; msg?: string } } }).response?.data;
    if (respData?.code) {
      if (respData.code === 99991672) {
        return `缺少飞书应用权限 (code=99991672): ${respData.msg ?? '请检查 im:resource 权限是否开通并发布版本'}`;
      }
      return `code=${respData.code}: ${respData.msg ?? 'Feishu API error'}`;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export function isTransientFeishuNetworkError(err: unknown): boolean {
  if (Array.isArray(err)) {
    return err.some((item) => isTransientFeishuNetworkError(item));
  }

  let cursor: unknown = err;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth += 1) {
    const obj = cursor as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
      response?: { status?: unknown; data?: { code?: unknown } };
      cause?: unknown;
    };

    const httpStatus =
      typeof obj.response?.status === 'number'
        ? obj.response.status
        : typeof obj.status === 'number'
          ? obj.status
          : undefined;
    if (httpStatus !== undefined) {
      if ((httpStatus >= 500 && httpStatus < 600) || httpStatus === 429) {
        return true;
      }
      if (httpStatus >= 400 && httpStatus < 500) {
        return false;
      }
    }

    if (typeof obj.response?.data?.code === 'number') {
      return false;
    }

    if (typeof obj.code === 'string' && TRANSIENT_NETWORK_CODES.has(obj.code.toUpperCase())) {
      return true;
    }

    if (
      typeof obj.message === 'string' &&
      /socket hang up|ECONNRESET|ETIMEDOUT|disconnected before secure TLS|network socket disconnected/i.test(
        obj.message,
      )
    ) {
      return true;
    }

    cursor = obj.cause;
  }

  return false;
}

export async function withFeishuRetry<T>(
  fn: () => Promise<T>,
  label: string,
  delaysMs: number[] = [500, 1500],
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= delaysMs.length || !isTransientFeishuNetworkError(err)) {
        throw err;
      }
      const waitMs = delaysMs[attempt];
      console.warn(
        `[FeishuRetry] ${label} hit transient error (${formatFeishuApiError(err)}), retrying in ${waitMs}ms (attempt ${attempt + 1}/${delaysMs.length})`,
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

export function buildMarkdownCard(markdown: string, opts?: MarkdownCardOptions): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: markdown,
    },
  ];
  if (opts?.footer) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${opts.footer}</font>`,
    });
  }

  const card: Record<string, unknown> = {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      update_multi: true,
    },
    body: {
      elements,
    },
  };

  if (opts?.title) {
    card.header = {
      title: {
        tag: 'plain_text',
        content: opts.title,
      },
      template: opts.template ?? 'blue',
    };
  }

  return card;
}

function extractPostText(parsed: Record<string, unknown>): string {
  const candidate =
    (parsed.zh_cn as Record<string, unknown> | undefined) ??
    (parsed.en_us as Record<string, unknown> | undefined) ??
    parsed;

  const lines: string[] = [];
  if (typeof candidate.title === 'string' && candidate.title.trim()) {
    lines.push(candidate.title.trim());
  }

  const content = candidate.content;
  if (Array.isArray(content)) {
    for (const row of content) {
      if (!Array.isArray(row)) continue;
      let rowText = '';
      for (const node of row) {
        if (!node || typeof node !== 'object') continue;
        const item = node as Record<string, unknown>;
        if (item.tag === 'text' && typeof item.text === 'string') {
          rowText += item.text;
        } else if (item.tag === 'at') {
          const name = typeof item.user_name === 'string' ? item.user_name : typeof item.text === 'string' ? item.text : '';
          if (name) rowText += `@${name} `;
        } else if (item.tag === 'a' && typeof item.text === 'string') {
          rowText += item.text;
        } else if (item.tag === 'code_block' && typeof item.text === 'string') {
          rowText += `\n\`\`\`\n${item.text}\n\`\`\`\n`;
        }
      }
      if (rowText.trim()) {
        lines.push(rowText.trimEnd());
      }
    }
  }
  return lines.join('\n').trim();
}

export function extractMessageText(messageType: string, rawContent: string): string {
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === 'text' && typeof parsed.text === 'string') {
      return parsed.text;
    }
    if (messageType === 'post') {
      return extractPostText(parsed);
    }
  } catch {
    // Fall back to empty for non-JSON content.
  }
  return '';
}

export class BotClient implements BotMessenger {
  readonly id: BotId;
  readonly channel = 'feishu' as const;
  readonly maxChunkChars = 9000;
  readonly config: BotAppConfig;
  readonly domain: FeishuDomain;
  readonly client: lark.Client;
  private readonly blockedPathPatterns: string[];
  private wsClient?: lark.WSClient;
  private botOpenId?: string;
  private resolvedName: string;

  constructor(
    config: BotAppConfig,
    domain: FeishuDomain,
    options?: { blockedPathPatterns?: string[] },
  ) {
    this.id = config.id;
    this.config = config;
    this.domain = domain;
    this.blockedPathPatterns = options?.blockedPathPatterns ?? [];
    this.botOpenId = config.openIdOverride;
    this.resolvedName = config.name;
    this.client = new lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      domain: toSdkDomain(domain),
      loggerLevel: lark.LoggerLevel.warn,
    });
  }

  get openId(): string | undefined {
    return this.botOpenId;
  }

  get displayName(): string {
    return this.resolvedName;
  }

  formatAtMentions(text: string, replacements: AtReplacement[]): string {
    return formatFeishuCardAtMentions(text, replacements);
  }

  async init(): Promise<FeishuBotInfo> {
    try {
      const resp = await this.client.request<{
        code?: number;
        msg?: string;
        bot?: {
          open_id?: string;
          app_name?: string;
        };
      }>({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
      });

      if (resp?.code && resp.code !== 0) {
        throw new Error(`Feishu bot/v3/info error code=${resp.code}: ${resp.msg ?? 'unknown'}`);
      }

      const openId = resp?.bot?.open_id || this.botOpenId;
      const appName = resp?.bot?.app_name;
      if (openId) {
        this.botOpenId = openId;
      }
      if (appName && !process.env[`${this.id === 'agy' ? 'AGY' : 'CODEX'}_BOT_NAME`]) {
        this.resolvedName = appName;
      }
      return { openId: this.botOpenId, appName };
    } catch (err) {
      if (this.botOpenId) {
        console.warn(`[BotClient:${this.id}] bot/v3/info failed, using openIdOverride:`, err);
        return { openId: this.botOpenId, appName: this.resolvedName };
      }
      throw err;
    }
  }

  async start(onMessage: (msg: IncomingMessage) => Promise<void>): Promise<void> {
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: RawReceiveEvent) => {
        const normalized = this.normalizeEvent(data);
        if (!normalized) return;
        console.log(
          `[Inbound:${normalized.botId}] chat=${normalized.chatId} (${normalized.chatType}) senderType=${normalized.senderType} unionId=${normalized.senderUnionId ?? '-'} openId=${normalized.senderOpenId ?? '-'} mentionedSelf=${normalized.mentionedSelf}`,
        );
        // Never await long-running agent turns inside the Feishu WS ACK callback.
        void onMessage(normalized).catch((err) => {
          console.error(`[BotClient:${this.id}] Unhandled message handler error:`, err);
        });
      },
      'im.message.reaction.created_v1': async () => undefined,
      'im.message.reaction.deleted_v1': async () => undefined,
    });

    this.wsClient = new lark.WSClient({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain: toSdkDomain(this.domain),
      loggerLevel: lark.LoggerLevel.warn,
      autoReconnect: true,
    });

    await this.wsClient.start({ eventDispatcher: dispatcher });
  }

  stop(): void {
    this.wsClient?.close({ force: false });
  }

  private normalizeEvent(data: RawReceiveEvent): IncomingMessage | null {
    const msg = data.message;
    if (!msg?.message_id || !msg.chat_id) return null;

    const messageType = msg.message_type ?? 'text';
    const rawContent = msg.content ?? '';
    let text = extractMessageText(messageType, rawContent);

    const mentions: IncomingMention[] = (msg.mentions ?? [])
      .filter((m) => Boolean(m?.key))
      .map((m) => ({
        key: m.key ?? '',
        openId: m.id?.open_id,
        name: m.name ?? '',
      }));

    let mentionedSelf = false;
    const chatType: 'p2p' | 'group' = msg.chat_type === 'p2p' ? 'p2p' : 'group';

    for (const m of mentions) {
      const matchesOpenId = Boolean(this.botOpenId && m.openId && m.openId === this.botOpenId);
      const matchesName =
        Boolean(m.name) &&
        (m.name.toLowerCase() === this.resolvedName.toLowerCase() ||
          m.name.toLowerCase() === this.config.name.toLowerCase());

      if (matchesOpenId || matchesName) {
        mentionedSelf = true;
        if (m.key) {
          text = text.split(m.key).join('');
        }
      } else if (m.key && m.name) {
        text = text.split(m.key).join(`@${m.name}`);
      }
    }

    if (chatType === 'p2p') {
      mentionedSelf = true;
    }

    return {
      botId: this.id,
      messageId: msg.message_id,
      chatId: msg.chat_id,
      chatType,
      rootId: msg.root_id || undefined,
      parentId: msg.parent_id || undefined,
      threadId: msg.thread_id || undefined,
      senderType: data.sender?.sender_type ?? 'user',
      senderOpenId: data.sender?.sender_id?.open_id,
      senderUnionId: data.sender?.sender_id?.union_id,
      senderUserId: data.sender?.sender_id?.user_id,
      messageType,
      text: text.trim(),
      mentionedSelf,
      mentions,
    };
  }

  private async sendRawMessage(
    chatId: string,
    msgType: string,
    content: string,
    replyToMessageId?: string,
  ): Promise<string | undefined> {
    if (replyToMessageId) {
      try {
        const res = await withFeishuRetry(
          () =>
            this.client.im.v1.message.reply({
              path: { message_id: replyToMessageId },
              data: {
                msg_type: msgType,
                content,
              },
            }),
          `${this.id}:message.reply(${msgType})`,
          [500, 1500],
        );
        if (res?.code && res.code !== 0) {
          throw new Error(`reply failed code=${res.code}: ${res.msg}`);
        }
        if (res?.data?.message_id) {
          return res.data.message_id;
        }
      } catch (err) {
        console.warn(`[BotClient:${this.id}] reply (${msgType}) failed, falling back to create:`, err);
      }
    }

    const res = await withFeishuRetry(
      () =>
        this.client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: msgType,
            content,
          },
        }),
      `${this.id}:message.create(${msgType})`,
      [500, 1500],
    );
    if (res?.code && res.code !== 0) {
      throw new Error(`Feishu message.create (${msgType}) failed code=${res.code}: ${res.msg ?? 'unknown'}`);
    }
    return res?.data?.message_id;
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string[]> {
    const chunks = chunkMessage(text, 3500);
    const createdIds: string[] = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const content = JSON.stringify({ text: chunks[i] });
      const sentId = await this.sendRawMessage(
        chatId,
        'text',
        content,
        i === 0 ? replyToMessageId : undefined,
      );
      if (sentId) createdIds.push(sentId);
    }

    return createdIds;
  }

  async sendMarkdownCard(
    chatId: string,
    markdown: string,
    opts?: SendMarkdownCardOptions,
  ): Promise<string[]> {
    const chunks = chunkMessage(markdown, 9000);
    if (chunks.length === 0) return [];
    const createdIds: string[] = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1;
      const card = buildMarkdownCard(chunks[i], {
        title: i === 0 ? opts?.title : undefined,
        template: opts?.template,
        footer: isLast ? opts?.footer : undefined,
      });
      const sentId = await this.sendRawMessage(
        chatId,
        'interactive',
        JSON.stringify(card),
        i === 0 ? opts?.replyToMessageId : undefined,
      );
      if (sentId) createdIds.push(sentId);
    }

    return createdIds;
  }

  async updateMarkdownCard(
    messageId: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<boolean> {
    try {
      const card = buildMarkdownCard(markdown, opts);
      const res = await withFeishuRetry(
        () =>
          this.client.im.v1.message.patch({
            path: { message_id: messageId },
            data: { content: JSON.stringify(card) },
          }),
        `${this.id}:message.patch`,
        [500],
      );
      if (res?.code && res.code !== 0) {
        console.warn(`[BotClient:${this.id}] card patch code=${res.code}: ${res.msg ?? 'unknown'}`);
        return false;
      }
      return true;
    } catch (err) {
      console.warn(`[BotClient:${this.id}] card patch error:`, formatFeishuApiError(err));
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

    try {
      if (check.isImage && check.size <= MAX_IMAGE_UPLOAD_BYTES) {
        const imgRes = (await withFeishuRetry(
          () =>
            this.client.im.v1.image.create({
              data: {
                image_type: 'message',
                image: fs.createReadStream(check.resolvedPath),
              },
            }),
          `${this.id}:image.create`,
          [500, 1500],
        )) as { image_key?: string; data?: { image_key?: string } } | null;

        const imageKey = imgRes?.image_key ?? imgRes?.data?.image_key;
        if (!imageKey) {
          return { ok: false, error: '飞书图片上传未返回 image_key' };
        }
        const messageId = await this.sendRawMessage(
          chatId,
          'image',
          JSON.stringify({ image_key: imageKey }),
          replyToMessageId,
        );
        return { ok: true, messageId };
      }

      const fileType = mapFeishuFileType(check.resolvedPath);
      const fileRes = (await withFeishuRetry(
        () =>
          this.client.im.v1.file.create({
            data: {
              file_type: fileType,
              file_name: path.basename(check.resolvedPath),
              file: fs.createReadStream(check.resolvedPath),
            },
          }),
        `${this.id}:file.create`,
        [500, 1500],
      )) as { file_key?: string; data?: { file_key?: string } } | null;

      const fileKey = fileRes?.file_key ?? fileRes?.data?.file_key;
      if (!fileKey) {
        return { ok: false, error: '飞书文件上传未返回 file_key' };
      }
      const messageId = await this.sendRawMessage(
        chatId,
        'file',
        JSON.stringify({ file_key: fileKey }),
        replyToMessageId,
      );
      return { ok: true, messageId };
    } catch (err) {
      return { ok: false, error: formatFeishuApiError(err) };
    }
  }

  async addReaction(messageId: string, emojiType = 'OnIt'): Promise<string | undefined> {
    try {
      const res = await this.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: {
          reaction_type: { emoji_type: emojiType },
        },
      });
      return res?.data?.reaction_id;
    } catch {
      return undefined;
    }
  }

  async removeReaction(messageId: string, reactionId: string | undefined): Promise<void> {
    if (!reactionId) return;
    try {
      await this.client.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    } catch {
      // Ignore reaction permission or cleanup failures.
    }
  }
}

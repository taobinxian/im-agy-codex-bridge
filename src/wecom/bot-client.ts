import fs from 'node:fs/promises';
import path from 'node:path';
import { WSClient, generateReqId, type BaseMessage, type WSClientOptions, type WsFrame } from '@wecom/aibot-node-sdk';
import { messageCreationTime } from '../channels/message-time.js';
import type {
  BotMessenger, IncomingMessage, MarkdownCardOptions, SendLocalFileResult, SendMarkdownCardOptions,
} from '../channels/types.js';
import type { BotId, WeComBotAppConfig } from '../config.js';
import { chunkMessage, formatPlainAtMentions, validateSendableFilePath } from '../mentions.js';

export interface WeComWsClientLike extends Pick<WSClient,
  'on' | 'off' | 'disconnect' | 'replyStream' | 'replyStreamNonBlocking' |
  'sendMessage' | 'uploadMedia' | 'sendMediaMessage'
> {
  connect(): void;
}

interface WeComBotClientOptions {
  wsUrl?: string;
  blockedPathPatterns?: string[];
  verifyOnInit?: boolean;
  createWsClient?: (opts: WSClientOptions) => WeComWsClientLike;
}

function readText(content: unknown): string {
  return typeof content === 'string' ? content : '';
}

function extractText(message: BaseMessage | NonNullable<BaseMessage['quote']>): string {
  switch (message.msgtype) {
    case 'text': return readText(message.text?.content);
    case 'voice': return readText(message.voice?.content);
    case 'mixed': {
      const items = message.mixed?.msg_item;
      return Array.isArray(items)
        ? items.map((item) => item?.msgtype === 'text' ? readText(item.text?.content) : '').filter(Boolean).join('\n')
        : '';
    }
    default: return '';
  }
}

export function normalizeWeComFrame(
  frame: WsFrame<BaseMessage>, botId: BotId, botDisplayName: string,
): IncomingMessage | null {
  const body = frame.body;
  const userId = body?.from?.userid;
  if (typeof body?.msgid !== 'string' || !body.msgid || typeof userId !== 'string' || !userId) return null;
  const chatType = body.chattype === 'group' ? 'group' : 'p2p';
  const chatId = chatType === 'group' ? body.chatid : userId;
  if (typeof chatId !== 'string' || !chatId) return null;

  let text = extractText(body).trim();
  const mention = `@${botDisplayName}`;
  const afterMention = text.slice(mention.length);
  if (botDisplayName && text.slice(0, mention.length).toLowerCase() === mention.toLowerCase() &&
      (!afterMention || /^[\s:：,，]/.test(afterMention))) {
    text = afterMention.replace(/^[\s:：,，]+/, '');
  }
  const rawUserText = text;
  const quote = body.quote && extractText(body.quote).trim();
  if (quote) text = [text, `[引用] ${quote}`].filter(Boolean).join('\n\n');
  if (!text) return null;

  return {
    channel: 'wecom',
    botId,
    messageId: body.msgid,
    ...messageCreationTime(body.create_time),
    chatId,
    chatType,
    senderType: 'user',
    senderUserId: userId,
    senderOpenId: userId,
    messageType: body.msgtype,
    text,
    ...(quote && { rawUserText }),
    mentionedSelf: true,
    mentions: [],
  };
}

function renderMarkdown(markdown: string, opts?: MarkdownCardOptions, prefix?: string): string {
  return [opts?.title && `**${opts.title}**`, prefix, markdown, opts?.footer].filter(Boolean).join('\n\n');
}

async function connectAndAuthenticate(client: WeComWsClientLike, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  let cleanup: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      const onAbort = () => reject(signal?.reason);
      const timer = setTimeout(() => reject(new Error('WeCom WebSocket authentication timed out')), timeoutMs);
      cleanup = () => {
        clearTimeout(timer);
        client.off('authenticated', resolve);
        client.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      client.on('authenticated', resolve);
      client.on('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      client.connect();
    });
  } finally {
    cleanup?.();
  }
}

export class WeComBotClient implements BotMessenger {
  readonly channel = 'wecom' as const;
  readonly supportsCardEdit = true;
  readonly maxChunkChars = 4000;
  readonly id: BotId;
  readonly displayName: string;
  readonly formatAtMentions = formatPlainAtMentions;

  private readonly inboundFrames = new Map<string, { frame: WsFrame<BaseMessage>; used: boolean }>();
  private readonly activeStreams = new Map<string, { frame: WsFrame<BaseMessage>; chatId: string }>();
  private client?: WeComWsClientLike;
  private startup?: AbortController;

  constructor(
    private readonly botConfig: WeComBotAppConfig,
    private readonly options: WeComBotClientOptions = {},
  ) {
    this.id = botConfig.id;
    this.displayName = botConfig.name;
  }

  private createClient(verify: boolean): WeComWsClientLike {
    const { botId, secret } = this.botConfig;
    const { wsUrl, createWsClient = (opts) => new WSClient({
      ...opts,
      // The SDK debug logger prints full inbound callback bodies.
      logger: { debug() {}, info: console.info, warn: console.warn, error: console.error },
    }) } = this.options;
    return createWsClient({
      botId, secret, ...(wsUrl ? { wsUrl } : {}),
      maxReconnectAttempts: verify ? 0 : -1,
      maxAuthFailureAttempts: verify ? 1 : 5,
    });
  }

  async init(): Promise<{ botId: string; displayName: string }> {
    this.validateCredentials();
    if (this.options.verifyOnInit !== false) {
      const client = this.createClient(true);
      try {
        await connectAndAuthenticate(client, 10_000);
      } finally {
        client.disconnect();
      }
    }
    return { botId: this.botConfig.botId, displayName: this.displayName };
  }

  private validateCredentials(): void {
    if (!this.botConfig.botId.trim() || !this.botConfig.secret.trim()) {
      throw new Error(`WeCom ${this.id} requires a BotID and Secret.`);
    }
  }

  async start(onMessage: (msg: IncomingMessage) => Promise<void>): Promise<void> {
    if (this.client) throw new Error(`WeCom ${this.id} client is already started.`);
    this.validateCredentials();
    const client = this.createClient(false);
    const startup = new AbortController();
    this.client = client;
    this.startup = startup;
    const label = `[WeCom:${this.id}]`;
    client.on('message', (frame) => {
      if (this.client !== client) return;
      const messageId = frame.body?.msgid;
      if (typeof messageId === 'string' && messageId && !this.inboundFrames.has(messageId)) {
        this.inboundFrames.set(messageId, { frame, used: false });
        if (this.inboundFrames.size > 300) {
          const oldest = this.inboundFrames.keys().next().value;
          if (oldest !== undefined) this.inboundFrames.delete(oldest);
        }
      }
      const msg = normalizeWeComFrame(frame, this.id, this.displayName);
      if (msg) void onMessage(msg).catch((err) => console.error(`${label} Message handler failed:`, err));
    });
    client.on('authenticated', () => console.log(`${label} Authenticated`));
    client.on('reconnecting', (attempt) => console.log(`${label} Reconnecting (attempt ${attempt})`));
    client.on('disconnected', (reason) => {
      console.log(`${label} Disconnected:`, reason);
      if (this.client === client) {
        this.inboundFrames.clear();
        this.activeStreams.clear();
      }
    });
    client.on('error', (err) => console.error(`${label} WebSocket error:`, err.message));
    client.on('event.disconnected_event', () => console.warn(`${label} Server replaced this connection`));
    try {
      await connectAndAuthenticate(client, 15_000, startup.signal);
    } catch (err) {
      if (this.client === client) this.stop();
      throw err;
    } finally {
      if (this.startup === startup) this.startup = undefined;
    }
  }

  stop(): void {
    const client = this.client;
    this.client = undefined;
    this.startup?.abort();
    this.inboundFrames.clear();
    this.activeStreams.clear();
    client?.disconnect();
  }

  private getClient(): WeComWsClientLike {
    if (!this.client) throw new Error('WeCom WebSocket client is not started');
    return this.client;
  }

  sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string[]> {
    return this.sendMarkdownCard(chatId, text, { replyToMessageId });
  }

  async sendMarkdownCard(
    chatId: string, markdown: string, opts?: SendMarkdownCardOptions, prefix?: string,
  ): Promise<string[]> {
    const rendered = renderMarkdown(markdown, opts, prefix);
    const chunks = chunkMessage(rendered, this.maxChunkChars);
    if (!chunks.length) return [];
    const client = this.getClient();
    const ids: string[] = [];
    const entry = opts?.replyToMessageId ? this.inboundFrames.get(opts.replyToMessageId) : undefined;
    if (entry && !entry.used) {
      const body = entry.frame.body;
      const frameChatId = body?.chattype === 'group' ? body.chatid : body?.from?.userid;
      if (frameChatId === chatId) {
        entry.used = true;
        const streamId = generateReqId('stream');
        const streaming = opts?.template === 'wathet';
        try {
          await client.replyStream(entry.frame, streamId, streaming ? rendered : chunks[0], !streaming);
          ids.push(streamId);
        } catch (err) {
          console.warn(`[WeCom:${this.id}] Reply failed, sending proactively:`, err);
        }
        if (ids.length && streaming) {
          if (this.client === client) this.activeStreams.set(streamId, { frame: entry.frame, chatId });
          return ids;
        }
        if (ids.length) chunks.shift();
      }
    }
    for (const chunk of chunks) {
      const result = await client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: chunk } });
      if (result.headers?.req_id) ids.push(result.headers.req_id);
    }
    return ids;
  }

  async updateMarkdownCard(
    messageId: string, markdown: string, opts?: MarkdownCardOptions, prefix?: string,
  ): Promise<boolean> {
    const stream = this.activeStreams.get(messageId);
    if (!stream) return false;
    const isFinal = opts?.template === 'blue' || opts?.template === 'green' ||
      opts?.template === 'red' || opts?.template === 'orange' || opts?.template === 'grey';
    const rendered = renderMarkdown(markdown, opts, prefix);
    try {
      const client = this.getClient();
      if (isFinal) {
        await client.replyStream(stream.frame, messageId, rendered, true);
      } else {
        await client.replyStreamNonBlocking(stream.frame, messageId, rendered, false);
      }
      return true;
    } catch (err) {
      console.warn(`[WeCom:${this.id}] Stream update failed for chat ${stream.chatId}:`, err);
      return false;
    } finally {
      if (isFinal) this.activeStreams.delete(messageId);
    }
  }

  async sendLocalFile(chatId: string, rawPath: string): Promise<SendLocalFileResult> {
    const file = validateSendableFilePath(rawPath, this.options.blockedPathPatterns, 20 * 1024 * 1024);
    if (!file.ok) return { ok: false, error: file.reason };
    const mediaType = file.isImage ? 'image' : /\.mp4$/i.test(file.resolvedPath) ? 'video' : 'file';
    try {
      const client = this.getClient();
      const buffer = await fs.readFile(file.resolvedPath);
      const { media_id } = await client.uploadMedia(buffer, { type: mediaType, filename: path.basename(file.resolvedPath) });
      await client.sendMediaMessage(chatId, mediaType, media_id);
      return { ok: true, messageId: media_id };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async addReaction(): Promise<undefined> { return undefined; }
  async removeReaction(): Promise<void> {}
}

export function createWeComAgentMessenger(
  transport: WeComBotClient, id: BotId, displayName: string, replyPrefix?: string,
): BotMessenger {
  return {
    id,
    displayName,
    channel: transport.channel,
    maxChunkChars: transport.maxChunkChars,
    supportsCardEdit: transport.supportsCardEdit,
    formatAtMentions: transport.formatAtMentions,
    sendText: (chatId, text, replyToMessageId) =>
      transport.sendMarkdownCard(chatId, text, { replyToMessageId }, replyPrefix),
    sendMarkdownCard: (chatId, markdown, opts) => transport.sendMarkdownCard(chatId, markdown, opts, replyPrefix),
    updateMarkdownCard: (messageId, markdown, opts) =>
      transport.updateMarkdownCard(messageId, markdown, opts, replyPrefix),
    sendLocalFile: transport.sendLocalFile.bind(transport),
    addReaction: transport.addReaction.bind(transport),
    removeReaction: transport.removeReaction.bind(transport),
  };
}

import path from 'node:path';
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';
import { messageCreationTime } from '../channels/message-time.js';
import type {
  BotMessenger, IncomingMessage, MarkdownCardOptions, SendLocalFileResult, SendMarkdownCardOptions,
} from '../channels/types.js';
import type { BotId, DingTalkBotAppConfig } from '../config.js';
import {
  chunkMessage, formatPlainAtMentions, matchKnownMentions, validateSendableFilePath, type AtReplacement, type AtUserDirective,
} from '../mentions.js';
import {
  createAndDeliverAiCard, DingTalkTokenCache, sendGroupRobotMessage, sendOtoRobotMessage,
  sendSessionWebhookMarkdown, sendSessionWebhookText, streamAiCard, updateAiCardData, uploadDingTalkMedia,
} from './api.js';

export interface DingTalkRobotPayload {
  conversationType: string;
  conversationId: string;
  msgId: string;
  createAt?: number;
  msgtype: string;
  text?: { content?: string };
  content?: { richText?: Array<{ type?: string; text?: string }>; recognition?: string };
  senderStaffId?: string;
  senderId?: string;
  senderNick?: string;
  senderCorpId?: string;
  chatbotUserId?: string;
  chatbotCorpId?: string;
  atUsers?: Array<{ dingtalkId?: string; staffId?: string }>;
  isInAtList?: boolean;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  robotCode?: string;
}

export function normalizeDingTalkRobotMessage(
  raw: DingTalkRobotPayload, botId: BotId, botDisplayName: string,
): IncomingMessage | null {
  if (!raw.conversationId || !raw.msgId || !['1', '2'].includes(raw.conversationType)) return null;
  const chatType = raw.conversationType === '1' ? 'p2p' : 'group';
  let text = '';
  if (raw.msgtype === 'text') {
    text = raw.text?.content ?? '';
  } else if (raw.msgtype === 'richText') {
    text = raw.content?.richText?.map((node) => node.text ?? '').join('') ?? '';
  } else if (raw.msgtype === 'audio') {
    text = raw.content?.recognition ?? '';
  }

  const escapedName = botDisplayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ownMention = new RegExp(`^@${escapedName}(?=$|[\\s:：,，])[:：,，]?\\s*`, 'iu');
  text = text.trim().replace(ownMention, '').trim();
  if (!text) return null;
  const senderUserId = raw.senderStaffId || raw.senderId;
  const mentionedStaffIds = new Set<string>();
  for (const entry of raw.atUsers ?? []) {
    if (entry.staffId && entry.dingtalkId !== raw.chatbotUserId) mentionedStaffIds.add(entry.staffId);
  }
  return {
    channel: 'dingtalk',
    botId,
    chatId: raw.conversationId,
    messageId: raw.msgId,
    ...messageCreationTime(raw.createAt),
    chatType,
    orgCorpId: raw.senderCorpId?.trim() || raw.chatbotCorpId?.trim() || undefined,
    senderUserId,
    senderOpenId: senderUserId,
    senderUnionId: raw.senderId,
    senderDisplayName: raw.senderNick,
    senderType: 'user',
    messageType: raw.msgtype,
    text,
    mentionedSelf: chatType === 'p2p' || Boolean(raw.isInAtList) || chatType === 'group',
    mentions: [...mentionedStaffIds].map((id) => ({ key: id, openId: id, name: id })),
  };
}

type StreamClient = Pick<DWClient, 'registerCallbackListener' | 'socketCallBackResponse' | 'connect' | 'disconnect'>;

interface ChatMeta {
  conversationType: '1' | '2';
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  senderStaffId?: string;
  robotCode: string;
}

function renderMarkdown(markdown: string, opts?: MarkdownCardOptions, prefix?: string): string {
  return [opts?.title && `**${opts.title}**`, prefix, markdown.trim(), opts?.footer].filter(Boolean).join('\n\n');
}

export class DingTalkBotClient implements BotMessenger {
  readonly channel = 'dingtalk' as const;
  readonly maxChunkChars = 6000;

  private readonly tokens: DingTalkTokenCache;
  private readonly chatContexts = new Map<string, ChatMeta>();
  private readonly chatMembers = new Map<string, Map<string, string>>();
  private readonly activeCards = new Map<string, { chatId: string }>();
  private readonly fetchImpl: typeof fetch;
  private readonly cardContentKey: string;
  private readonly blockedPathPatterns: string[];
  private readonly groupConversationIds: Set<string>;
  private readonly createStreamClient: () => StreamClient;
  private client?: StreamClient;

  constructor(
    readonly botConfig: DingTalkBotAppConfig,
    options: {
      cardContentKey?: string;
      blockedPathPatterns?: string[];
      groupConversationIds?: Set<string>;
      fetchImpl?: typeof fetch;
      createStreamClient?: () => StreamClient;
    } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cardContentKey = options.cardContentKey ?? 'content';
    this.blockedPathPatterns = options.blockedPathPatterns ?? [];
    this.groupConversationIds = options.groupConversationIds ?? new Set();
    const { clientId, clientSecret } = botConfig;
    this.tokens = new DingTalkTokenCache(clientId, clientSecret, this.fetchImpl);
    this.createStreamClient = options.createStreamClient ?? (() => new DWClient({ clientId, clientSecret, keepAlive: true }));
  }

  get id(): BotId { return this.botConfig.id; }
  get displayName(): string { return this.botConfig.name; }
  get supportsCardEdit(): boolean { return Boolean(this.botConfig.cardTemplateId); }
  get appendOnlyCardStream(): boolean { return this.supportsCardEdit; }

  async init() {
    await this.tokens.getAccessToken();
    return { clientId: this.botConfig.clientId, displayName: this.displayName };
  }

  async start(onMessage: (msg: IncomingMessage) => Promise<void>): Promise<void> {
    if (this.client) return;
    const client = this.createStreamClient();
    this.client = client;
    client.registerCallbackListener(TOPIC_ROBOT, (event) => {
      client.socketCallBackResponse(event.headers.messageId, { status: 200, body: 'ok' });
      if (this.client !== client) return;

      let raw: DingTalkRobotPayload;
      try {
        raw = JSON.parse(event.data) as DingTalkRobotPayload;
      } catch {
        console.warn(`[DingTalk:${this.id}] Invalid robot callback JSON`);
        return;
      }
      if (!raw?.conversationId || (raw.conversationType !== '1' && raw.conversationType !== '2')) return;
      if (raw.conversationType === '2') {
        this.groupConversationIds.add(raw.conversationId);
        if (raw.senderNick && raw.senderStaffId) {
          let members = this.chatMembers.get(raw.conversationId);
          if (!members) {
            members = new Map();
            this.chatMembers.set(raw.conversationId, members);
          }
          members.set(raw.senderNick, raw.senderStaffId);
        }
      }
      this.chatContexts.set(raw.conversationId, {
        conversationType: raw.conversationType,
        sessionWebhook: raw.sessionWebhook,
        sessionWebhookExpiredTime: raw.sessionWebhookExpiredTime,
        senderStaffId: raw.senderStaffId || raw.senderId,
        robotCode: raw.robotCode || this.botConfig.robotCode || this.botConfig.clientId,
      });

      const msg = normalizeDingTalkRobotMessage(raw, this.id, this.displayName);
      if (msg) {
        void onMessage(msg).catch((err) => console.error(`[DingTalk:${this.id}] Message handler failed:`, err));
      }
    });
    try {
      await client.connect();
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  stop(): void {
    const client = this.client;
    this.client = undefined;
    client?.disconnect();
  }

  private getChatMeta(chatId: string): ChatMeta | undefined {
    return this.chatContexts.get(chatId) ?? (this.groupConversationIds.has(chatId) ? {
      conversationType: '2',
      robotCode: this.botConfig.robotCode || this.botConfig.clientId,
    } : undefined);
  }

  private async sendOpenApi(chatId: string, meta: ChatMeta, msgKey: string, params: object): Promise<string | undefined> {
    const token = await this.tokens.getAccessToken();
    const message = { robotCode: meta.robotCode, msgKey, msgParam: JSON.stringify(params) };
    const result = meta.conversationType === '2'
      ? await sendGroupRobotMessage(token, { ...message, openConversationId: chatId }, this.fetchImpl)
      : await sendOtoRobotMessage(token, { ...message, userIds: [this.getUserId(meta)] }, this.fetchImpl);
    return result.messageId ?? result.processQueryKey;
  }

  private getUserId(meta: ChatMeta): string {
    if (!meta.senderStaffId) throw new Error('DingTalk DM is missing a sender user ID');
    return meta.senderStaffId;
  }

  formatAtMentions(text: string, replacements: AtReplacement[]): string {
    return formatPlainAtMentions(text, replacements);
  }

  sendText(chatId: string, text: string, _replyToMessageId?: string): Promise<string[]> {
    return this.sendMarkdownCard(chatId, text);
  }

  async sendGroupAtNotice(
    chatId: string, opts: { atUsers: AtUserDirective[]; atAll?: boolean; replyText?: string },
  ): Promise<string[]> {
    const meta = this.getChatMeta(chatId);
    if (meta?.conversationType !== '2') return [];

    const knownMentions = matchKnownMentions(opts.replyText ?? '', this.chatMembers.get(chatId) ?? new Map());
    const atUsers = new Map<string, AtUserDirective>();
    for (const user of [...opts.atUsers, ...knownMentions]) {
      const existing = atUsers.get(user.userId);
      if (!existing || (!existing.name && user.name)) atUsers.set(user.userId, user);
    }
    if (!opts.atAll && atUsers.size === 0) return [];

    const userIds = [...atUsers.keys()];
    const parts = [...(opts.atAll ? ['@所有人'] : []), ...userIds.map((id) => `@${id}`)];
    const text = `${parts.join(' ')} 👆 请查看上方回复`;
    if (meta.sessionWebhook && Date.now() + 60_000 < (meta.sessionWebhookExpiredTime ?? 0)) {
      await sendSessionWebhookText(meta.sessionWebhook, text, { atUserIds: userIds, isAtAll: Boolean(opts.atAll) }, this.fetchImpl);
      return [];
    }

    const { cardTemplateId } = this.botConfig;
    if (!cardTemplateId) return [];
    const token = await this.tokens.getAccessToken();
    const outTrackId = await createAndDeliverAiCard(token, {
      robotCode: meta.robotCode,
      cardTemplateId,
      contentKey: this.cardContentKey,
      initialContent: text,
      conversationType: '2',
      openConversationId: chatId,
      atUserIds: {
        ...(opts.atAll ? { '@ALL': '@ALL' } : {}),
        ...Object.fromEntries([...atUsers.values()].map(({ userId, name }) => [userId, name || userId])),
      },
    }, this.fetchImpl);
    await updateAiCardData(token, {
      outTrackId,
      cardParamMap: { flowStatus: '2', config: JSON.stringify({ autoLayout: true }) },
    }, this.fetchImpl);
    await streamAiCard(token, {
      outTrackId,
      key: this.cardContentKey,
      content: text,
      isFinalize: true,
      isError: false,
    }, this.fetchImpl);
    return [outTrackId];
  }

  async sendMarkdownCard(
    chatId: string, markdown: string, opts?: SendMarkdownCardOptions, prefix?: string,
  ): Promise<string[]> {
    const meta = this.getChatMeta(chatId);
    if (!meta) throw new Error('DingTalk chat context is unavailable');
    const title = opts?.title || this.displayName;
    const content = renderMarkdown(markdown, opts, prefix);
    if (!content) return [];

    const isStreamingProgress = opts?.template === 'wathet' && !opts?.title;
    const chunks = isStreamingProgress ? [content] : chunkMessage(content, this.maxChunkChars);
    const sent: string[] = [];
    if (this.botConfig.cardTemplateId) {
      try {
        const token = await this.tokens.getAccessToken();
        for (const chunk of chunks) {
          const common = {
            robotCode: meta.robotCode,
            cardTemplateId: this.botConfig.cardTemplateId,
            contentKey: this.cardContentKey,
            initialContent: chunk,
          };
          const outTrackId = await createAndDeliverAiCard(token, meta.conversationType === '2'
            ? { ...common, conversationType: '2', openConversationId: chatId }
            : { ...common, conversationType: '1', userId: this.getUserId(meta) }, this.fetchImpl);
          try {
            await updateAiCardData(token, {
              outTrackId,
              cardParamMap: { flowStatus: '2', config: JSON.stringify({ autoLayout: true }) },
            }, this.fetchImpl);
          } catch (err) {
            console.warn(`[DingTalk:${this.id}] AI Card flow status update failed:`, err instanceof Error ? err.message : String(err));
          }
          await streamAiCard(token, {
            outTrackId,
            key: this.cardContentKey,
            content: chunk,
            isFinalize: !isStreamingProgress,
            // Blank DingTalk AI Card templates omit components in 失败 (flowStatus=5).
            // Finalize in 完成 (flowStatus=3) to keep error and timeout text visible.
            isError: false,
          }, this.fetchImpl);
          if (isStreamingProgress) this.activeCards.set(outTrackId, { chatId });
          sent.push(outTrackId);
        }
        return sent;
      } catch (err) {
        console.warn(`[DingTalk:${this.id}] AI Card delivery failed; sending Markdown:`, err instanceof Error ? err.message : String(err));
      }
    }

    const markdownChunks = isStreamingProgress ? chunkMessage(content, this.maxChunkChars) : chunks.slice(sent.length);
    for (const text of markdownChunks) {
      if (meta.sessionWebhook && Date.now() + 60_000 < (meta.sessionWebhookExpiredTime ?? 0)) {
        try {
          await sendSessionWebhookMarkdown(meta.sessionWebhook, title, text, undefined, this.fetchImpl);
          continue;
        } catch (err) {
          console.warn(`[DingTalk:${this.id}] Session webhook failed; using OpenAPI:`, err instanceof Error ? err.message : String(err));
        }
      }
      const id = await this.sendOpenApi(chatId, meta, 'sampleMarkdown', { title, text });
      if (id) sent.push(id);
    }
    return sent;
  }

  async updateMarkdownCard(
    messageId: string, markdown: string, opts?: MarkdownCardOptions, prefix?: string,
  ): Promise<boolean> {
    if (!this.activeCards.has(messageId)) return false;
    const isFinalize = ['blue', 'green', 'red', 'orange', 'grey'].some((template) => opts?.template === template);
    try {
      await streamAiCard(await this.tokens.getAccessToken(), {
        outTrackId: messageId,
        key: this.cardContentKey,
        content: renderMarkdown(markdown, opts, prefix),
        isFinalize,
        isError: false,
      }, this.fetchImpl);
      if (isFinalize) this.activeCards.delete(messageId);
      return true;
    } catch (err) {
      console.warn(`[DingTalk:${this.id}] AI Card update failed:`, err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async sendLocalFile(chatId: string, rawPath: string, _replyToMessageId?: string): Promise<SendLocalFileResult> {
    const file = validateSendableFilePath(rawPath, this.blockedPathPatterns, 20 * 1024 * 1024);
    if (!file.ok) return { ok: false, error: file.reason };
    const meta = this.getChatMeta(chatId);
    if (!meta) return { ok: false, error: 'DingTalk chat context is unavailable' };
    try {
      const token = await this.tokens.getAccessToken();
      const mediaId = await uploadDingTalkMedia(token, file.resolvedPath, file.isImage ? 'image' : 'file', this.fetchImpl);
      const messageId = await (file.isImage
        ? this.sendOpenApi(chatId, meta, 'sampleImageMsg', { photoURL: mediaId })
        : this.sendOpenApi(chatId, meta, 'sampleFile', {
          mediaId, fileName: path.basename(file.resolvedPath), fileType: path.extname(file.resolvedPath).slice(1).toLowerCase(),
        }));
      return { ok: true, messageId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async addReaction(_messageId: string, _emojiType?: string): Promise<undefined> { return undefined; }
  async removeReaction(_messageId: string, _reactionId: string | undefined): Promise<void> {}
}

export function createDingTalkAgentMessenger(
  transport: DingTalkBotClient, id: BotId, displayName: string, replyPrefix?: string,
): BotMessenger {
  return {
    id,
    displayName,
    channel: transport.channel,
    maxChunkChars: transport.maxChunkChars,
    get supportsCardEdit() { return transport.supportsCardEdit; },
    get appendOnlyCardStream() { return transport.appendOnlyCardStream; },
    formatAtMentions: transport.formatAtMentions.bind(transport),
    sendText: (chatId, text, replyToMessageId) =>
      transport.sendMarkdownCard(chatId, text, { replyToMessageId }, replyPrefix),
    sendGroupAtNotice: transport.sendGroupAtNotice.bind(transport),
    sendMarkdownCard: (chatId, markdown, opts) => transport.sendMarkdownCard(chatId, markdown, opts, replyPrefix),
    updateMarkdownCard: (messageId, markdown, opts) =>
      transport.updateMarkdownCard(messageId, markdown, opts, replyPrefix),
    sendLocalFile: transport.sendLocalFile.bind(transport),
    addReaction: transport.addReaction.bind(transport),
    removeReaction: transport.removeReaction.bind(transport),
  };
}

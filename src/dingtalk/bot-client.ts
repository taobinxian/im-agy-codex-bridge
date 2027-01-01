import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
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
import { formatElapsedDuration } from '../progress.js';
import {
  createAndDeliverAiCard, DingTalkTokenCache, downloadDingTalkRobotFile, sendGroupRobotMessage, sendOtoRobotMessage,
  sendSessionWebhookMarkdown, sendSessionWebhookText, streamAiCard, updateAiCardData, uploadDingTalkMedia,
} from './api.js';

interface PictureContent {
  downloadCode?: string;
  pictureDownloadCode?: string;
}

export interface DingTalkRobotPayload {
  conversationType: string;
  conversationId: string;
  msgId: string;
  createAt?: number;
  msgtype: string;
  text?: { content?: string };
  content?: PictureContent & {
    richText?: Array<PictureContent & { type?: string; text?: string }>;
    recognition?: string;
    fileName?: string;
    spaceId?: string | number;
    fileId?: string | number;
    videoType?: string;
    duration?: number;
  };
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

interface InboundResource {
  kind: 'image' | 'file' | 'audio' | 'video';
  downloadCode: string;
  fileName?: string;
  videoType?: string;
  duration?: number;
}

type InboundPart = string | InboundResource;

function inboundParts({ msgtype, text, content }: DingTalkRobotPayload): InboundPart[] {
  if (msgtype === 'text') return [text?.content ?? ''];
  if (!content) return [];
  const parts: InboundPart[] = [];
  if (msgtype === 'richText' || msgtype === 'picture') {
    const nodes = msgtype === 'picture' ? [content] : content.richText;
    if (!Array.isArray(nodes)) return [];
    let caption = '';
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if ('text' in node && typeof node.text === 'string') caption += node.text;
      const code = node.downloadCode || node.pictureDownloadCode;
      if (typeof code !== 'string' || !code.trim()) continue;
      if (caption) parts.push(caption);
      parts.push({ kind: 'image', downloadCode: code });
      caption = '';
    }
    if (caption) parts.push(caption);
  } else if (msgtype === 'audio' || msgtype === 'video' || msgtype === 'file') {
    const { downloadCode, recognition, duration, fileName, videoType } = content;
    if (msgtype === 'audio' && typeof recognition === 'string') parts.push(recognition);
    if (typeof downloadCode === 'string' && downloadCode.trim()) {
      parts.push({ kind: msgtype, downloadCode, duration, fileName, videoType });
    }
  }
  return parts;
}

export function normalizeDingTalkRobotMessage(
  raw: DingTalkRobotPayload, botId: BotId, botDisplayName: string,
): IncomingMessage | null {
  return parseRobotMessage(raw, botId, botDisplayName)?.msg ?? null;
}

function parseRobotMessage(raw: DingTalkRobotPayload, botId: BotId, botDisplayName: string) {
  if (!raw.conversationId || !raw.msgId || !['1', '2'].includes(raw.conversationType)) return null;
  const chatType = raw.conversationType === '1' ? 'p2p' : 'group';
  const parts = inboundParts(raw);

  const escapedName = botDisplayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ownMention = new RegExp(`^@${escapedName}(?=$|[\\s:：,，])[:：,，]?\\s*`, 'iu');
  const firstText = parts.findIndex((part) => typeof part === 'string');
  if (typeof parts[firstText] === 'string') parts[firstText] = parts[firstText].trimStart().replace(ownMention, '');
  const text = parts.filter((part) => typeof part === 'string').join('').trim();
  if (!text && !parts.some((part) => typeof part !== 'string')) return null;
  const senderUserId = raw.senderStaffId || raw.senderId;
  const mentionedStaffIds = new Set<string>();
  for (const entry of raw.atUsers ?? []) {
    if (entry.staffId && entry.dingtalkId !== raw.chatbotUserId) mentionedStaffIds.add(entry.staffId);
  }
  const msg: IncomingMessage = {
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
  return { msg, parts };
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

const inboundLabels = { image: '图片', video: '视频', audio: '语音', file: '文件' };
const inboundExtensions = { image: '.png', video: '.mp4', audio: '.opus', file: '.bin' };
const mimeExtensions = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'], ['image/gif', '.gif'],
  ['video/mp4', '.mp4'], ['video/quicktime', '.mov'], ['audio/ogg', '.ogg'], ['audio/opus', '.opus'],
  ['audio/mpeg', '.mp3'], ['audio/wav', '.wav'], ['audio/x-wav', '.wav'], ['audio/amr', '.amr'],
  ['audio/mp4', '.m4a'], ['application/pdf', '.pdf'], ['application/zip', '.zip'],
]);
const INBOUND_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const INBOUND_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const INBOUND_FILE_PATTERN = /^[a-f0-9]{32}\.[a-z0-9]{1,20}$/;
const inboundDownloads = new Map<string, Promise<{ filePath: string; fileName?: string }>>();

function safeInboundFileName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name.replace(/[\\/<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, '_').replace(/\.{2,}/g, '_').trim();
}

function extensionFromMagic(buffer: Buffer): string | undefined {
  const head = buffer.subarray(0, 12).toString('latin1');
  if (head.startsWith('%PDF-')) return '.pdf';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return '.png';
  if (head.startsWith('\xff\xd8\xff')) return '.jpg';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return '.webp';
  if (/^GIF8[79]a/.test(head)) return '.gif';
  if (/^PK(?:\x03\x04|\x05\x06|\x07\x08)/.test(head)) return '.zip';
  if (head.slice(4, 8) === 'ftyp') return '.mp4';
  if (head.startsWith('OggS')) return '.ogg';
  if (head.startsWith('ID3') || /^\xff[\xfb\xfa\xf3\xf2\xe3\xe2]/.test(head)) return '.mp3';
}

function inboundExtension(resource: InboundResource, name: string, contentType: string | undefined, buffer: Buffer) {
  const ext = path.extname(name).toLowerCase();
  if (/^\.[a-z0-9]{1,20}$/.test(ext)) return ext;
  const mime = contentType?.split(';', 1)[0].trim().toLowerCase();
  const videoType = resource.kind === 'video' && resource.videoType;
  const fallback = videoType && /^[a-z0-9]{1,10}$/i.test(videoType)
    ? '.' + videoType.toLowerCase() : inboundExtensions[resource.kind];
  return mimeExtensions.get(mime ?? '') ?? extensionFromMagic(buffer) ?? fallback;
}

function inboundError(err: unknown): string {
  // Network exceptions can contain signed URLs. Only surface known, non-sensitive diagnostics.
  const error = err as NodeJS.ErrnoException;
  if (error?.name === 'TimeoutError') return '下载超时';
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return '没有写入权限';
  if (error?.code === 'ENOSPC') return '磁盘空间不足';
  const message = error?.message ?? '';
  if (/^(钉钉|文件超过|DingTalk \S+ (returned HTTP \d+|failed \([\w.-]+\))$)/.test(message)) return message;
  return '下载或保存失败';
}

export class DingTalkBotClient implements BotMessenger {
  readonly channel = 'dingtalk' as const;
  readonly maxChunkChars = 6000;

  private readonly tokens: DingTalkTokenCache;
  private readonly chatContexts = new Map<string, ChatMeta>();
  private readonly chatMembers = new Map<string, Map<string, string>>();
  private readonly activeCards = new Map<string, { chatId: string }>();
  private readonly fetchImpl: typeof fetch;
  private readonly inboundDir: string;
  private lastInboundCleanup = -Infinity;
  private readonly cardContentKey: string;
  private readonly blockedPathPatterns: string[];
  private readonly groupConversationIds: Set<string>;
  private readonly createStreamClient: () => StreamClient;
  private client?: StreamClient;

  constructor(
    readonly botConfig: DingTalkBotAppConfig,
    options: {
      cardContentKey?: string;
      inboundDir?: string;
      blockedPathPatterns?: string[];
      groupConversationIds?: Set<string>;
      fetchImpl?: typeof fetch;
      createStreamClient?: () => StreamClient;
    } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.inboundDir = path.resolve(options.inboundDir ?? path.join(os.tmpdir(), 'im-agy-codex-bridge', 'dingtalk-inbound'));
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
      const robotCode = raw.robotCode || this.botConfig.robotCode || this.botConfig.clientId;
      this.chatContexts.set(raw.conversationId, {
        conversationType: raw.conversationType,
        sessionWebhook: raw.sessionWebhook,
        sessionWebhookExpiredTime: raw.sessionWebhookExpiredTime,
        senderStaffId: raw.senderStaffId || raw.senderId,
        robotCode,
      });

      void this.handleRobotMessage(raw, robotCode, onMessage)
        .catch((err) => console.error(`[DingTalk:${this.id}] Message handler failed:`, err));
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

  private async handleRobotMessage(
    raw: DingTalkRobotPayload, robotCode: string, onMessage: (msg: IncomingMessage) => Promise<void>,
  ): Promise<void> {
    const parsed = parseRobotMessage(raw, this.id, this.displayName);
    if (!parsed) return;
    const { msg, parts } = parsed;
    msg.rawUserText = msg.text;
    const lines: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        if (part.trim()) lines.push(part.trim());
        continue;
      }
      const label = inboundLabels[part.kind];
      const name = safeInboundFileName(part.fileName);
      try {
        const saved = await this.downloadInboundResource(msg.messageId, robotCode, part);
        const duration = part.duration && part.duration > 0 ? formatElapsedDuration(part.duration / 1000) : '';
        if (part.kind === 'audio') {
          (msg.rawAudioFiles ??= []).push({ filePath: saved.filePath, durationText: duration });
        }
        const details = [name || saved.fileName, duration].filter(Boolean).join(', ');
        lines.push(`[钉钉${label}] ${saved.filePath}${details ? ` (${details})` : ''}`);
      } catch (err) {
        lines.push(`[钉钉${label}下载失败: ${name || label} (${inboundError(err)})]`);
      }
    }
    msg.text = lines.join('\n\n');
    if (Date.now() - this.lastInboundCleanup >= INBOUND_CLEANUP_INTERVAL_MS) {
      this.lastInboundCleanup = Date.now();
      void this.cleanupExpiredInboundFiles();
    }
    await onMessage(msg);
  }

  private async checkInboundDir(): Promise<void> {
    if (!(await fs.lstat(this.inboundDir)).isDirectory()) throw new Error('钉钉入站目录校验失败');
  }

  private async inboundFiles(): Promise<string[]> {
    await this.checkInboundDir();
    const entries = await fs.readdir(this.inboundDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && INBOUND_FILE_PATTERN.test(entry.name)).map((entry) => entry.name);
  }

  private async cleanupExpiredInboundFiles(): Promise<void> {
    const files = await this.inboundFiles().catch(() => []);
    const cutoff = Date.now() - INBOUND_MAX_AGE_MS;
    for (const file of files) {
      const filePath = path.join(this.inboundDir, file);
      const stat = await fs.lstat(filePath).catch(() => undefined);
      if (stat?.isFile() && stat.mtimeMs < cutoff && !inboundDownloads.has(path.join(this.inboundDir, path.parse(file).name))) {
        await fs.rm(filePath, { force: true }).catch(() => undefined);
      }
    }
  }

  private downloadInboundResource(messageId: string, robotCode: string, resource: InboundResource) {
    const stem = createHash('sha256').update(JSON.stringify([messageId, resource.kind, resource.downloadCode]))
      .digest('hex').slice(0, 32);
    const key = path.join(this.inboundDir, stem);
    const pending = inboundDownloads.get(key);
    if (pending) return pending;
    const download = this.fetchInboundResource(stem, robotCode, resource).finally(() => inboundDownloads.delete(key));
    inboundDownloads.set(key, download);
    return download;
  }

  private async fetchInboundResource(stem: string, robotCode: string, resource: InboundResource) {
    await fs.mkdir(this.inboundDir, { recursive: true, mode: 0o700 });
    for (const file of await this.inboundFiles()) {
      if (!file.startsWith(stem + '.')) continue;
      const filePath = path.join(this.inboundDir, file);
      const stat = await fs.lstat(filePath).catch(() => undefined);
      if (stat?.isFile() && stat.size && Date.now() - stat.mtimeMs < INBOUND_MAX_AGE_MS) return { filePath };
    }

    const token = await this.tokens.getAccessToken();
    const { buffer, contentType, fileName } = await downloadDingTalkRobotFile(
      token, { robotCode, downloadCode: resource.downloadCode }, this.fetchImpl,
    );
    const name = safeInboundFileName(resource.fileName) || safeInboundFileName(fileName);
    const extension = inboundExtension(resource, name, contentType, buffer);
    const filePath = path.resolve(this.inboundDir, stem + extension);
    if (path.dirname(filePath) !== this.inboundDir) throw new Error('钉钉入站文件路径校验失败');
    await this.checkInboundDir();
    const tmpPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      await fs.writeFile(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
      await fs.rename(tmpPath, filePath);
      return { filePath, fileName: name };
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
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

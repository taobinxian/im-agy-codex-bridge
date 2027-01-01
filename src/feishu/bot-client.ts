import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import * as lark from '@larksuiteoapi/node-sdk';
import { messageCreationTime } from '../channels/message-time.js';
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
  parseSlashCommand,
  validateSendableFilePath,
  type AtReplacement,
} from '../mentions.js';
import { formatElapsedDuration } from '../progress.js';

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
    create_time?: string | number;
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
const MAX_IM_FILE_UPLOAD_BYTES = 30 * 1024 * 1024;
const DEFAULT_MAX_OUTBOUND_FILE_BYTES = 500 * 1024 * 1024;
const DEFAULT_INBOUND_RANGE_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_INBOUND_FILE_BYTES = 1024 * 1024 * 1024;
const INBOUND_RESOURCE_TOO_LARGE = 234037;
const INBOUND_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const INBOUND_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const MEDIA_CACHE_TTL_MS = 5 * 60 * 1000;
const HISTORY_WINDOW_MS = 3 * 60 * 1000;
const HISTORY_COOLDOWN_MS = 5 * 60 * 1000;
const MEMBER_CACHE_TTL_MS = 10 * 60 * 1000;
const PRECEDING_MEDIA_LIMIT = 5;
const MEDIA_PROBE_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);
const inboundDownloads = new Map<string, Promise<string>>();
const lastInboundCleanup = new Map<string, number>();

export interface FeishuInboundResource {
  kind: 'image' | 'video' | 'audio' | 'file';
  resourceType: 'image' | 'file';
  fileKey: string;
  fileName?: string;
  durationMs?: number;
}

interface MediaEntry {
  messageId: string;
  createdAtMs: number;
  resources: FeishuInboundResource[];
}

type InboundResourceRequest = NonNullable<Parameters<lark.Client['im']['v1']['messageResource']['get']>[0]>;

export interface VideoCoverAndDuration {
  coverPath?: string;
  durationMs?: number;
  cleanup?: () => Promise<void> | void;
}

interface CompressedVideo {
  filePath: string;
  cleanup: () => Promise<void> | void;
}

const inboundLabels = { image: '图片', video: '视频', audio: '语音', file: '文件' };
const inboundExtensions = { image: '.png', video: '.mp4', audio: '.opus', file: '.bin' };
const mimeExtensions = new Map([
  ['video/mp4', '.mp4'], ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'],
  ['image/gif', '.gif'], ['audio/ogg', '.ogg'], ['audio/opus', '.opus'], ['audio/mpeg', '.mp3'],
  ['audio/wav', '.wav'], ['audio/x-wav', '.wav'], ['application/pdf', '.pdf'],
]);

function toSdkDomain(domain: FeishuDomain): lark.Domain {
  return domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
}

function mapFeishuFileType(filePath: string): 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'doc';
  if (ext === '.xls' || ext === '.xlsx') return 'xls';
  if (ext === '.ppt' || ext === '.pptx') return 'ppt';
  return 'stream';
}

function positiveDurationMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function safeInboundFileName(fileName: string): string {
  return fileName.replace(/[\\/<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, '_')
    .replace(/\.{2,}/g, '_')
    .trim();
}

function resourceFromObject(messageType: string, value: Record<string, unknown>): FeishuInboundResource | undefined {
  if (messageType === 'image' && typeof value.image_key === 'string' && value.image_key) {
    return { kind: 'image', resourceType: 'image', fileKey: value.image_key };
  }
  if (!['media', 'audio', 'file'].includes(messageType) || typeof value.file_key !== 'string' || !value.file_key) {
    return undefined;
  }
  const resource: FeishuInboundResource = {
    kind: messageType === 'media' ? 'video' : messageType === 'audio' ? 'audio' : 'file',
    resourceType: 'file',
    fileKey: value.file_key,
  };
  if (messageType !== 'audio' && typeof value.file_name === 'string') resource.fileName = value.file_name;
  const durationMs = positiveDurationMs(value.duration);
  if (messageType !== 'file' && durationMs) resource.durationMs = durationMs;
  return resource;
}

export function extractFeishuResources(messageType: string, rawContent: string): FeishuInboundResource[] {
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return [];
    const resources: FeishuInboundResource[] = [];
    const seen = new Set<string>();
    const add = (resource: FeishuInboundResource | undefined) => {
      if (!resource) return;
      const key = `${resource.resourceType}:${resource.fileKey}`;
      if (seen.has(key)) return;
      seen.add(key);
      resources.push(resource);
    };

    if (messageType !== 'post') {
      add(resourceFromObject(messageType, parsed));
      return resources;
    }

    for (const wrapper of [parsed.zh_cn, parsed.en_us, parsed]) {
      if (!wrapper || typeof wrapper !== 'object') continue;
      const content = (wrapper as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const row of content) {
        if (!Array.isArray(row)) continue;
        for (const node of row) {
          if (!node || typeof node !== 'object') continue;
          const item = node as Record<string, unknown>;
          if (item.tag === 'img') add(resourceFromObject('image', item));
          if (item.tag === 'media') add(resourceFromObject('media', item));
        }
      }
    }
    return resources;
  } catch {
    return [];
  }
}

function extensionFromContentType(contentType: unknown): string | undefined {
  if (typeof contentType !== 'string') return undefined;
  return mimeExtensions.get(contentType.split(';', 1)[0].trim().toLowerCase());
}

function inboundHeader(headers: Record<string, unknown> | undefined, name: string): unknown {
  return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
}

async function extensionFromMagic(filePath: string): Promise<string | undefined> {
  const file = await fs.promises.open(filePath, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(12));
    const data = buffer.subarray(0, bytesRead);
    if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return '.png';
    if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return '.jpg';
    if (/^GIF8[79]a/.test(data.toString('ascii'))) return '.gif';
    if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return '.webp';
    if (data.subarray(4, 8).toString() === 'ftyp') return '.mp4';
    if (data.subarray(0, 4).toString() === 'OggS') return '.ogg';
    if (data.subarray(0, 5).toString() === '%PDF-') return '.pdf';
  } finally {
    await file.close();
  }
  return undefined;
}

async function probeMediaDurationMs(filePath: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
      { timeout: MEDIA_PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' },
    );
    return positiveDurationMs(Math.round(Number(stdout.trim()) * 1000));
  } catch {
    return undefined;
  }
}

async function defaultCompressVideoForFeishu(filePath: string): Promise<CompressedVideo> {
  const durationMs = await probeMediaDurationMs(filePath);
  if (!durationMs) throw new Error('ffprobe 无法获取视频时长');
  const durationSec = durationMs / 1000;
  const targetVideoKbps = Math.floor((27.5 * 8192) / durationSec - 128);
  if (targetVideoKbps < 250) throw new Error('视频过长，压制后码率将低于 250 kbps');

  const maxEdge = targetVideoKbps >= 4000 ? 0 : targetVideoKbps >= 1200 ? 1920 : 1280;
  const args = ['-nostdin', '-y', '-i', filePath];
  if (maxEdge) {
    args.push('-vf', `scale='min(iw,${maxEdge})':'min(ih,${maxEdge})':force_original_aspect_ratio=decrease:force_divisible_by=2`);
  }
  const tmpOut = path.join(os.tmpdir(), `im-agy-feishu-video-${randomBytes(8).toString('hex')}.mp4`);
  const cleanup = () => fs.promises.rm(tmpOut, { force: true });
  try {
    await execFileAsync('ffmpeg', [
      ...args, '-c:v', 'libx264', '-preset', 'fast', '-b:v', `${targetVideoKbps}k`,
      '-maxrate', `${Math.round(targetVideoKbps * 1.15)}k`, '-bufsize', `${targetVideoKbps * 2}k`,
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmpOut,
    ], { timeout: 180_000, killSignal: 'SIGKILL' });
    return { filePath: tmpOut, cleanup };
  } catch (err) {
    await cleanup();
    throw new Error(`ffmpeg 压制失败（${(err as NodeJS.ErrnoException).code ?? '超时或进程退出'}）`);
  }
}

async function defaultExtractVideoCoverAndDuration(filePath: string): Promise<VideoCoverAndDuration> {
  const coverPath = path.join(os.tmpdir(), `im-agy-feishu-cover-${process.pid}-${randomBytes(8).toString('hex')}.jpg`);
  const cleanup = () => fs.promises.rm(coverPath, { force: true });
  let hasCover = false;
  try {
    const [durationMs] = await Promise.all([
      probeMediaDurationMs(filePath),
      execFileAsync('ffmpeg', ['-nostdin', '-n', '-ss', '0', '-i', filePath, '-frames:v', '1', '-f', 'image2', coverPath],
        { timeout: MEDIA_PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' }),
    ]);
    hasCover = (await fs.promises.stat(coverPath)).size > 0;
    return hasCover ? { coverPath, durationMs, cleanup } : {};
  } catch {
    return {};
  } finally {
    if (!hasCover) await cleanup().catch(() => undefined);
  }
}

async function withUploadStream<T>(filePath: string, upload: (file: fs.ReadStream) => Promise<T>): Promise<T> {
  const file = fs.createReadStream(filePath);
  try {
    await once(file, 'open');
    return await upload(file);
  } finally {
    file.destroy();
    if (!file.closed) await once(file, 'close').catch(() => undefined);
  }
}

interface FeishuApiErrorData {
  code?: number;
  msg?: string;
}

function formatFeishuApiError(err: unknown, api: 'im' | 'drive' = 'im'): string {
  if (err && typeof err === 'object') {
    const error = err as FeishuApiErrorData & { response?: { data?: FeishuApiErrorData } };
    const respData = error.response?.data ?? error;
    if (typeof respData.code === 'number' && respData.code !== 0) {
      if (respData.code === 99991672) {
        if (api === 'drive') return '缺少飞书云空间权限 (code=99991672)，请开通 drive:drive 或 drive:file:upload 并发布应用';
        return `缺少飞书应用权限 (code=99991672): ${respData.msg ?? '请检查 im:resource 权限是否开通并发布版本'}`;
      }
      if (respData.code === 230055) {
        return `飞书上传文件类型与消息类型不匹配 (code=230055): ${respData.msg ?? '请检查 file_type 与 msg_type'}`;
      }
      return `code=${respData.code}: ${respData.msg ?? 'Feishu API error'}`;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

async function readInboundErrorBody(stream: Readable): Promise<FeishuApiErrorData | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > 16 * 1024) return undefined;
      chunks.push(buffer);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString()) as FeishuApiErrorData | null;
    if (typeof parsed?.code === 'number' && parsed.code !== 0) return parsed;
  } catch {
    // Keep the original request error if the body is unavailable.
  }
  return undefined;
}

const inboundErrorBodies = new WeakMap<Readable, Promise<FeishuApiErrorData | undefined>>();

async function parseInboundError(err: unknown): Promise<FeishuApiErrorData | undefined> {
  const data = (err as { response?: { data?: unknown } } | null)?.response?.data ?? err;
  if (data instanceof Readable) {
    // The fallback decision and the final error message share the SDK's one-shot body.
    let parsed = inboundErrorBodies.get(data);
    if (!parsed) {
      parsed = readInboundErrorBody(data);
      inboundErrorBodies.set(data, parsed);
    }
    return parsed;
  }
  if (data && typeof data === 'object' && 'code' in data && typeof data.code === 'number' && data.code !== 0) {
    return { code: data.code, msg: 'msg' in data && typeof data.msg === 'string' ? data.msg : undefined };
  }
  return undefined;
}

async function formatInboundError(err: unknown): Promise<string> {
  return formatFeishuApiError(await parseInboundError(err) ?? err);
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
  readonly supportsCardEdit = true;
  readonly config: BotAppConfig;
  readonly domain: FeishuDomain;
  readonly client: lark.Client;
  private readonly blockedPathPatterns: string[];
  private readonly inboundDir: string;
  private readonly inboundRangeChunkBytes: number;
  private readonly maxInboundFileBytes: number;
  private readonly maxOutboundFileBytes: number;
  private readonly compressVideoForFeishu: typeof defaultCompressVideoForFeishu;
  private driveRootToken?: string;
  private readonly extractVideoCoverAndDuration: (filePath: string) => Promise<VideoCoverAndDuration>;
  private readonly probeAudioDurationMs: (filePath: string) => Promise<number | undefined>;
  private wsClient?: lark.WSClient;
  private botOpenId?: string;
  private resolvedName: string;
  private readonly pendingMedia = new Map<string, MediaEntry[]>();
  private readonly consumedMediaIds = new Set<string>();
  private historyCooldownUntil = 0;
  private readonly chatMembers = new Map<string, { expiresAt: number; names: Promise<Map<string, string>> }>();

  constructor(
    config: BotAppConfig,
    domain: FeishuDomain,
    options?: {
      blockedPathPatterns?: string[];
      inboundDir?: string;
      inboundRangeChunkBytes?: number;
      maxInboundFileBytes?: number;
      maxOutboundFileBytes?: number;
      compressVideoForFeishu?: typeof defaultCompressVideoForFeishu;
      extractVideoCoverAndDuration?: (filePath: string) => Promise<VideoCoverAndDuration>;
      probeAudioDurationMs?: (filePath: string) => Promise<number | undefined>;
    },
  ) {
    this.id = config.id;
    this.config = config;
    this.domain = domain;
    this.blockedPathPatterns = options?.blockedPathPatterns ?? [];
    this.inboundDir = path.resolve(options?.inboundDir ?? path.join(os.tmpdir(), 'im-agy-codex-bridge', 'feishu-inbound'));
    const chunkBytes = options?.inboundRangeChunkBytes ?? DEFAULT_INBOUND_RANGE_CHUNK_BYTES;
    const maxBytes = options?.maxInboundFileBytes ?? Number(process.env.FEISHU_MAX_INBOUND_FILE_BYTES);
    this.inboundRangeChunkBytes = Number.isSafeInteger(chunkBytes) && chunkBytes > 0 ? chunkBytes : DEFAULT_INBOUND_RANGE_CHUNK_BYTES;
    this.maxInboundFileBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_INBOUND_FILE_BYTES;
    const outboundBytes = options?.maxOutboundFileBytes ?? Number(process.env.FEISHU_MAX_OUTBOUND_FILE_MB) * 1024 * 1024;
    this.maxOutboundFileBytes = Number.isFinite(outboundBytes) && outboundBytes >= MAX_IM_FILE_UPLOAD_BYTES
      ? outboundBytes : DEFAULT_MAX_OUTBOUND_FILE_BYTES;
    this.compressVideoForFeishu = options?.compressVideoForFeishu ?? defaultCompressVideoForFeishu;
    this.extractVideoCoverAndDuration = options?.extractVideoCoverAndDuration ?? defaultExtractVideoCoverAndDuration;
    this.probeAudioDurationMs = options?.probeAudioDurationMs ?? probeMediaDurationMs;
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
        // Never await resource downloads or long-running agent turns inside the Feishu WS ACK callback.
        void this.handleReceiveEvent(data, onMessage).catch((err) => {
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

  private scheduleInboundCleanup(): void {
    const now = Date.now();
    if (now - (lastInboundCleanup.get(this.inboundDir) ?? -Infinity) < INBOUND_CLEANUP_INTERVAL_MS) return;
    lastInboundCleanup.set(this.inboundDir, now);
    void this.cleanupExpiredInboundFiles();
  }

  private async cleanupExpiredInboundFiles(): Promise<void> {
    try {
      const entries = await fs.promises.readdir(this.inboundDir, { withFileTypes: true });
      const cutoff = Date.now() - INBOUND_MAX_AGE_MS;
      await Promise.all(entries.map(async (entry) => {
        if (!entry.isFile() || entry.name.includes('.tmp-')) return;
        const filePath = path.join(this.inboundDir, entry.name);
        try {
          const stat = await fs.promises.stat(filePath);
          if (stat.mtimeMs < cutoff) await fs.promises.rm(filePath, { force: true });
        } catch {
          // Cleanup is best effort.
        }
      }));
    } catch {
      // The directory may not exist until the first inbound resource arrives.
    }
  }

  private async findExistingInboundFile(stem: string): Promise<string | undefined> {
    const entries = await fs.promises.readdir(this.inboundDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(`${stem}.`) || entry.name.includes('.tmp-')) continue;
      const candidate = path.join(this.inboundDir, entry.name);
      const stat = await fs.promises.stat(candidate).catch(() => undefined);
      if (stat && stat.size > 0) return candidate;
    }
    return undefined;
  }

  private async downloadInboundResource(
    messageId: string,
    resource: FeishuInboundResource,
  ): Promise<string> {
    const stem = createHash('sha256')
      .update(JSON.stringify([messageId, resource.resourceType, resource.fileKey]))
      .digest('hex').slice(0, 32);
    const key = path.join(this.inboundDir, stem);
    for (let pending = inboundDownloads.get(key); pending; pending = inboundDownloads.get(key)) {
      try {
        return await pending;
      } catch {
        // The other bot may lack permissions. Let this bot try with its own credentials.
      }
    }
    const download = this.fetchInboundResource(messageId, resource, stem);
    inboundDownloads.set(key, download);
    try {
      return await download;
    } finally {
      inboundDownloads.delete(key);
    }
  }

  private async fetchInboundResource(messageId: string, resource: FeishuInboundResource, stem: string): Promise<string> {
    await fs.promises.mkdir(this.inboundDir, { recursive: true, mode: 0o700 });
    const existing = await this.findExistingInboundFile(stem);
    if (existing) return existing;

    const request: InboundResourceRequest = {
      path: { message_id: messageId, file_key: resource.fileKey },
      params: { type: resource.resourceType },
    };
    const label = `${this.id}:messageResource.get(${resource.resourceType})`;
    const response = await withFeishuRetry(() => this.client.im.v1.messageResource.get(request), label).catch(async (err) => {
      if ((await parseInboundError(err))?.code === INBOUND_RESOURCE_TOO_LARGE) return null;
      throw err;
    });
    const safeName = safeInboundFileName(resource.fileName ?? '');
    const nameExt = path.extname(safeName).toLowerCase();
    const fileExt = nameExt !== '.' && Buffer.byteLength(nameExt) <= 180 && !nameExt.startsWith('.tmp-') ? nameExt : '';
    let headerExt = extensionFromContentType(inboundHeader(response?.headers, 'content-type'));
    const dest = path.resolve(this.inboundDir, `${stem}${fileExt || headerExt || inboundExtensions[resource.kind]}`);
    if (!dest.startsWith(`${this.inboundDir}${path.sep}`)) throw new Error('飞书入站文件路径校验失败');
    const tmpPath = `${dest}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      let expectedSize: number | undefined;
      if (response === null) {
        const ranged = await this.fetchInboundRanges(request, tmpPath, label);
        expectedSize = ranged.total;
        headerExt = extensionFromContentType(ranged.contentType);
      } else if (typeof response.writeFile === 'function') {
        await response.writeFile(tmpPath);
      } else {
        await pipeline(response.getReadableStream(), fs.createWriteStream(tmpPath));
      }
      const { size } = await fs.promises.stat(tmpPath);
      if (expectedSize !== undefined && size !== expectedSize) {
        throw new Error(`飞书入站文件字节数不符，预期 ${expectedSize} 字节，实际 ${size} 字节`);
      }
      if (size === 0) throw new Error('飞书返回的文件为空');
      const extension = fileExt || headerExt || await extensionFromMagic(tmpPath) || inboundExtensions[resource.kind];
      const finalPath = path.resolve(this.inboundDir, `${stem}${extension}`);
      if (!finalPath.startsWith(`${this.inboundDir}${path.sep}`)) throw new Error('飞书入站文件路径校验失败');
      const completed = await this.findExistingInboundFile(stem);
      if (completed) return completed;
      try {
        await fs.promises.rename(tmpPath, finalPath);
      } catch (err) {
        const concurrentFile = await this.findExistingInboundFile(stem);
        if (concurrentFile) return concurrentFile;
        throw err;
      }
      return finalPath;
    } finally {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  private async fetchInboundRanges(
    request: InboundResourceRequest,
    tmpPath: string,
    label: string,
  ): Promise<{ total: number; contentType: unknown }> {
    await fs.promises.writeFile(tmpPath, '', { flag: 'wx' });
    let offset = 0;
    let total: number | undefined;
    let contentType: unknown;
    do {
      const length = total === undefined ? this.inboundRangeChunkBytes : Math.min(this.inboundRangeChunkBytes, total - offset);
      const requestedEnd = offset + length - 1;
      const range = `bytes=${offset}-${requestedEnd}`;
      const part = await withFeishuRetry(async () => {
        const response = await this.client.im.v1.messageResource.get(request, { headers: { Range: range } });
        const stream = response.getReadableStream();
        try {
          const header = inboundHeader(response.headers, 'content-range');
          const match = typeof header === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header.trim()) : null;
          const [start, end, reportedTotal] = match ? match.slice(1).map(Number) : [];
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(reportedTotal)
            || start !== offset || end < start || end > requestedEnd || reportedTotal <= 0 || end >= reportedTotal
            || (total !== undefined && reportedTotal !== total)) {
            throw new Error(`飞书入站分片 ${range} 的 Content-Range 无效 (${header ?? '缺失'})`);
          }
          if (reportedTotal > this.maxInboundFileBytes) {
            throw new Error(`飞书入站文件 ${reportedTotal} 字节，超过上限 ${this.maxInboundFileBytes} 字节`);
          }

          // A previous attempt can leave bytes beyond offset before the stream fails.
          await fs.promises.truncate(tmpPath, offset);
          const expected = end - start + 1;
          const sizeError = (actual: number) =>
            new Error(`飞书入站分片字节数不符 (${range})，预期 ${expected} 字节，实际 ${actual} 字节`);
          await pipeline(stream, async function* (source) {
            let size = 0;
            for await (const chunk of source) {
              size += chunk.length;
              if (size > expected) throw sizeError(size);
              yield chunk;
            }
            if (size !== expected) throw sizeError(size);
          }, fs.createWriteStream(tmpPath, { flags: 'r+', start: offset }));
          return { end, total: reportedTotal, contentType: inboundHeader(response.headers, 'content-type') };
        } finally {
          stream.destroy();
        }
      }, `${label} ${range}`);
      if (offset === 0) contentType = part.contentType;
      total = part.total;
      offset = part.end + 1;
    } while (offset < total);
    return { total, contentType };
  }

  private async loadMemberNames(chatId: string): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    try {
      const res = await this.client.im.v1.chatMembers.get({
        path: { chat_id: chatId }, params: { member_id_type: 'open_id', page_size: 100 },
      });
      if (!res?.code) {
        for (const item of res?.data?.items ?? []) {
          if (item.member_id && item.name?.trim()) names.set(item.member_id, item.name.trim());
        }
      }
    } catch {
      // Cache an empty page for the same cooldown on lookup failures.
    }
    return names;
  }

  private async groupSenderName(chatId: string, openId: string): Promise<string> {
    const now = Date.now();
    let cached = this.chatMembers.get(chatId);
    if (!cached || cached.expiresAt <= now) {
      for (const [id, page] of this.chatMembers) {
        if (page.expiresAt <= now) this.chatMembers.delete(id);
      }
      cached = { expiresAt: now + MEMBER_CACHE_TTL_MS, names: this.loadMemberNames(chatId) };
      this.chatMembers.set(chatId, cached);
    }
    return (await cached.names).get(openId) ?? `群成员(${openId.slice(-6)})`;
  }

  private async describeResources(
    messageId: string, resources: FeishuInboundResource[], current?: IncomingMessage,
  ): Promise<string[]> {
    const lines: string[] = [];
    for (const resource of resources) {
      const label = inboundLabels[resource.kind];
      const fileName = safeInboundFileName(resource.fileName ?? '');
      try {
        const filePath = await this.downloadInboundResource(messageId, resource);
        const duration = resource.durationMs ? formatElapsedDuration(resource.durationMs / 1000) : '';
        if (current && resource.kind === 'audio') {
          (current.rawAudioFiles ??= []).push({ filePath, durationText: duration });
        }
        const details = [fileName, duration].filter(Boolean).join(', ');
        lines.push(`[飞书${label}] ${filePath}${details ? ` (${details})` : ''}`);
      } catch (err) {
        const name = fileName || safeInboundFileName(resource.fileKey);
        lines.push(`[飞书${label}下载失败: ${name} (${await formatInboundError(err)})]`);
      }
    }
    return lines;
  }

  private markMediaConsumed(messageId: string): void {
    this.consumedMediaIds.add(messageId);
    if (this.consumedMediaIds.size > 500) this.consumedMediaIds.delete(this.consumedMediaIds.values().next().value!);
  }

  private async prependQuote(msg: IncomingMessage, parentId: string): Promise<boolean> {
    try {
      const res = await this.client.im.v1.message.get({ path: { message_id: parentId } });
      const item = res?.data?.items?.[0];
      if (res?.code || !item) return false;
      if (item.deleted) {
        this.markMediaConsumed(parentId);
        return false;
      }
      const type = item.msg_type ?? 'text';
      const content = item.body?.content ?? '';
      const text = extractMessageText(type, content).slice(0, 1500).trim();
      const resources = extractFeishuResources(type, content);
      if (resources.length) this.markMediaConsumed(parentId);
      const lines = await this.describeResources(parentId, resources);
      const quote = [text, ...lines].filter(Boolean).join('\n');
      if (quote) msg.text = [`[引用消息]\n${quote}`, msg.text].filter(Boolean).join('\n\n');
      return resources.length > 0;
    } catch {
      return false;
    }
  }

  private async historyMedia(msg: IncomingMessage, before: number): Promise<MediaEntry[]> {
    if (Date.now() < this.historyCooldownUntil) return [];
    try {
      const res = await this.client.im.v1.message.list({
        params: { container_id_type: 'chat', container_id: msg.chatId, page_size: 10, sort_type: 'ByCreateTimeDesc' },
      });
      if (res?.code) throw res;
      const items = res?.data?.items ?? [];
      const start = items.findIndex((item) => item.message_id === msg.messageId) + 1;
      const entries: MediaEntry[] = [];
      for (const item of items.slice(start)) {
        if (item.deleted || !item.message_id) continue;
        const { createdAtMs } = messageCreationTime(item.create_time);
        if (createdAtMs === undefined || before - createdAtMs > HISTORY_WINDOW_MS) break;
        if (createdAtMs > before) continue;
        if (item.sender?.sender_type !== 'user' || item.sender.id !== msg.senderOpenId) break;
        const resources = extractFeishuResources(item.msg_type ?? 'text', item.body?.content ?? '');
        if (!resources.length) break;
        entries.push({ messageId: item.message_id, createdAtMs, resources });
      }
      return entries;
    } catch (err) {
      const code = (await parseInboundError(err))?.code;
      if ((code === 230027 || code === 99991672) && Date.now() >= this.historyCooldownUntil) {
        this.historyCooldownUntil = Date.now() + HISTORY_COOLDOWN_MS;
        console.warn(`[BotClient:${this.id}] message.list permission denied (code=${code}), skipping history for 5 minutes`);
      }
      return [];
    }
  }

  private cacheGroupMedia(key: string, entry: MediaEntry): void {
    const cutoff = entry.createdAtMs - MEDIA_CACHE_TTL_MS;
    for (const [id, entries] of this.pendingMedia) {
      if (entries[0].createdAtMs < cutoff) this.pendingMedia.delete(id);
    }
    const cached = this.pendingMedia.get(key) ?? [];
    if (this.consumedMediaIds.has(entry.messageId) || cached.some((item) => item.messageId === entry.messageId)) return;
    // Newest first, including when several images arrive in the same millisecond.
    const live = [entry, ...cached.filter((item) => item.createdAtMs >= cutoff)];
    live.sort((a, b) => b.createdAtMs - a.createdAtMs);
    this.pendingMedia.set(key, live.slice(0, PRECEDING_MEDIA_LIMIT));
  }

  private async prependPrecedingMedia(msg: IncomingMessage, key: string): Promise<void> {
    const before = msg.createdAtMs ?? Date.now();
    const cached = this.pendingMedia.get(key) ?? [];
    let candidates = cached.filter((entry) =>
      entry.createdAtMs <= before && before - entry.createdAtMs <= MEDIA_CACHE_TTL_MS &&
      entry.messageId !== msg.messageId && !this.consumedMediaIds.has(entry.messageId));
    if (!candidates.length) candidates = await this.historyMedia(msg, before);
    // Claim the whole batch before awaiting downloads so concurrent questions cannot reuse it.
    const selected: MediaEntry[] = [];
    let remaining = PRECEDING_MEDIA_LIMIT;
    for (const entry of candidates) {
      if (this.consumedMediaIds.has(entry.messageId)) continue;
      this.markMediaConsumed(entry.messageId);
      const resources = entry.resources.slice(0, remaining);
      selected.unshift({ ...entry, resources });
      remaining -= resources.length;
      if (!remaining) break;
    }
    const pending = this.pendingMedia.get(key)?.filter((entry) =>
      before - entry.createdAtMs <= MEDIA_CACHE_TTL_MS && !this.consumedMediaIds.has(entry.messageId));
    if (pending?.length) this.pendingMedia.set(key, pending);
    else this.pendingMedia.delete(key);
    if (!selected.length) return;
    const lines: string[] = [];
    for (const entry of selected) lines.push(...await this.describeResources(entry.messageId, entry.resources));
    msg.text = [`[同发送人前序附件]\n${lines.join('\n')}`, msg.text].filter(Boolean).join('\n\n');
  }

  private async handleReceiveEvent(
    data: RawReceiveEvent,
    onMessage: (msg: IncomingMessage) => Promise<void>,
  ): Promise<void> {
    const normalized = this.normalizeEvent(data);
    if (!normalized) return;
    const command = parseSlashCommand(normalized.text);
    console.log(
      `${new Date().toISOString()} [Inbound:${normalized.botId}] messageId=${normalized.messageId} createTime=${normalized.createdAtMs ?? '-'}` +
      ` type=${normalized.messageType} length=${normalized.text.length}${command ? ` cmd=/${command.kind}` : ''}` +
      ` chat=${normalized.chatId} (${normalized.chatType}) senderType=${normalized.senderType} unionId=${normalized.senderUnionId ?? '-'} openId=${normalized.senderOpenId ?? '-'} mentionedSelf=${normalized.mentionedSelf}`,
    );
    const { senderOpenId, mentionedSelf, parentId, chatType } = normalized;
    if (normalized.senderType === 'user' && (!this.botOpenId || senderOpenId !== this.botOpenId)) {
      const resources = extractFeishuResources(normalized.messageType, data.message?.content ?? '');
      const groupKey = chatType === 'group' && senderOpenId ? `${normalized.chatId}:${senderOpenId}` : undefined;
      const needsContext = mentionedSelf && !command;
      const hasQuotedMedia = needsContext && parentId && await this.prependQuote(normalized, parentId);
      if (groupKey && !mentionedSelf && resources.length) {
        this.cacheGroupMedia(groupKey, {
          messageId: normalized.messageId, createdAtMs: normalized.createdAtMs ?? Date.now(), resources,
        });
      } else if (mentionedSelf && resources.length) {
        if (groupKey) this.markMediaConsumed(normalized.messageId);
        const lines = await this.describeResources(normalized.messageId, resources, normalized);
        normalized.text = [normalized.text, ...lines].filter(Boolean).join('\n\n').trim();
      } else if (groupKey && needsContext && !hasQuotedMedia) {
        await this.prependPrecedingMedia(normalized, groupKey);
      }
      if (chatType === 'group' && senderOpenId) {
        normalized.senderDisplayName = await this.groupSenderName(normalized.chatId, senderOpenId);
      }
    }
    this.scheduleInboundCleanup();
    await onMessage(normalized);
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
      ...messageCreationTime(msg.create_time),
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
      rawUserText: text.trim(),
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
          throw new Error(`Feishu message.reply (${msgType}) failed: ${formatFeishuApiError(res)}`);
        }
        if (res?.data?.message_id) {
          return res.data.message_id;
        }
      } catch (err) {
        console.warn(`[BotClient:${this.id}] reply (${msgType}) failed, falling back to create:`, formatFeishuApiError(err));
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
      throw new Error(`Feishu message.create (${msgType}) failed: ${formatFeishuApiError(res)}`);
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

  private async uploadImage(filePath: string): Promise<string> {
    const response = await withFeishuRetry(
      () => withUploadStream(filePath, (image) =>
        this.client.im.v1.image.create({ data: { image_type: 'message', image } })),
      `${this.id}:image.create`,
    ) as (FeishuApiErrorData & {
      image_key?: string;
      data?: { image_key?: string };
    }) | null;
    if (response?.code) throw new Error(formatFeishuApiError(response));
    const imageKey = response?.image_key ?? response?.data?.image_key;
    if (!imageKey) throw new Error('飞书图片上传未返回 image_key');
    return imageKey;
  }

  private async uploadFile(
    filePath: string,
    fileType: ReturnType<typeof mapFeishuFileType> | 'mp4' | 'opus',
    durationMs?: number,
  ): Promise<string> {
    const duration = positiveDurationMs(durationMs);
    const response = await withFeishuRetry(
      () => withUploadStream(filePath, (file) =>
        this.client.im.v1.file.create({
          data: {
            file_type: fileType,
            file_name: path.basename(filePath),
            file,
            ...(duration ? { duration } : {}),
          },
        })),
      `${this.id}:file.create(${fileType})`,
    ) as (FeishuApiErrorData & {
      file_key?: string;
      data?: { file_key?: string };
    }) | null;
    if (response?.code) throw new Error(formatFeishuApiError(response));
    const fileKey = response?.file_key ?? response?.data?.file_key;
    if (!fileKey) throw new Error('飞书文件上传未返回 file_key');
    return fileKey;
  }

  private async uploadToDrive(filePath: string, size: number): Promise<string> {
    if (!this.driveRootToken) {
      const root = await this.client.request<FeishuApiErrorData & { data?: { token?: string } }>({
        method: 'GET', url: '/open-apis/drive/explorer/v2/root_folder/meta',
      });
      if (root.code) throw root;
      if (!root.data?.token) throw new Error('未获取到云空间根目录 token');
      this.driveRootToken = root.data.token;
    }

    const file = this.client.drive.v1.file;
    const prepare = await file.uploadPrepare({
      data: { file_name: path.basename(filePath), parent_type: 'explorer', parent_node: this.driveRootToken, size },
    });
    if (prepare.code) throw prepare;
    const { upload_id, block_size, block_num } = prepare.data ?? {};
    if (!upload_id || !block_size || block_num !== Math.ceil(size / block_size)) {
      throw new Error('云空间返回的分片参数无效');
    }

    const handle = await fs.promises.open(filePath, 'r');
    try {
      for (let seq = 0; seq < block_num; seq++) {
        const chunk = Buffer.allocUnsafe(Math.min(block_size, size - seq * block_size));
        const { bytesRead } = await handle.read(chunk);
        if (bytesRead !== chunk.length) throw new Error('文件分片读取不完整');
        const part = await withFeishuRetry(
          () => file.uploadPart({ data: { upload_id, seq, size: bytesRead, file: chunk } }),
          `${this.id}:drive.uploadPart(${seq})`,
        ) as FeishuApiErrorData | null;
        if (part?.code) throw part;
      }
    } finally {
      await handle.close();
    }

    const finish = await file.uploadFinish({ data: { upload_id, block_num } });
    if (finish.code) throw finish;
    if (!finish.data?.file_token) throw new Error('云空间上传未返回 file_token');
    return finish.data.file_token;
  }

  private async shareDriveFile(chatId: string, fileToken: string): Promise<string> {
    const drive = this.client.drive.v1;
    const permissions = await Promise.allSettled([
      drive.permissionMember.create({
        path: { token: fileToken }, params: { type: 'file', need_notification: false },
        data: { member_type: 'openchat', member_id: chatId, perm: 'view' },
      }),
      drive.permissionPublic.patch({
        path: { token: fileToken }, params: { type: 'file' },
        data: { external_access: true, link_share_entity: 'anyone_readable' },
      }),
    ]);
    for (const result of permissions) {
      if (result.status === 'fulfilled' && !result.value.code) continue;
      const err = result.status === 'rejected' ? result.reason : result.value;
      console.warn(`[BotClient:${this.id}] Drive permission failed:`, formatFeishuApiError(err, 'drive'));
    }
    const meta = await drive.meta.batchQuery({
      data: { request_docs: [{ doc_token: fileToken, doc_type: 'file' }], with_url: true },
    }).catch(() => undefined);
    return meta?.data?.metas?.[0]?.url || `https://${this.domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/file/${fileToken}`;
  }

  async sendLocalFile(
    chatId: string,
    rawPath: string,
    replyToMessageId?: string,
  ): Promise<SendLocalFileResult> {
    const check = validateSendableFilePath(rawPath, this.blockedPathPatterns, this.maxOutboundFileBytes);
    if (!check.ok) {
      return { ok: false, error: check.reason };
    }

    const filePath = check.resolvedPath;
    if (check.size <= MAX_IM_FILE_UPLOAD_BYTES) {
      return this.sendImFile(chatId, filePath, check.isImage && check.size <= MAX_IMAGE_UPLOAD_BYTES, replyToMessageId);
    }

    const sizeMb = (check.size / (1024 * 1024)).toFixed(1);
    let fileToken: string;
    try {
      fileToken = await this.uploadToDrive(filePath, check.size);
    } catch (err) {
      const error = `超过飞书 IM 直传 30MB 上限，云空间上传失败：${formatFeishuApiError(err, 'drive')}`;
      if (path.extname(filePath).toLowerCase() !== '.mp4') return { ok: false, error };

      let compressed: CompressedVideo | undefined;
      try {
        compressed = await this.compressVideoForFeishu(filePath);
        const { size } = await fs.promises.stat(compressed.filePath);
        if (!size || size > MAX_IM_FILE_UPLOAD_BYTES) throw new Error('压制文件为空或仍超过 30MB');
        console.warn(`[BotClient:${this.id}] ${error}，视频已压制：${sizeMb}MB → ${(size / (1024 * 1024)).toFixed(1)}MB`);
        return await this.sendImFile(chatId, compressed.filePath, false, replyToMessageId);
      } catch (compressionErr) {
        return { ok: false, error: `${error}，视频压制失败：${formatFeishuApiError(compressionErr)}` };
      } finally {
        try {
          await compressed?.cleanup();
        } catch (cleanupErr) {
          console.warn(`[BotClient:${this.id}] Compressed video cleanup failed:`, formatFeishuApiError(cleanupErr));
        }
      }
    }

    try {
      const url = await this.shareDriveFile(chatId, fileToken);
      const ids = await this.sendMarkdownCard(chatId, [
        `**${path.basename(filePath)}**（${sizeMb} MB）`,
        '文件超过飞书 IM 30MB 直传上限，已无损上传至飞书云空间。',
        `[打开 / 下载原文件](${url})`,
      ].join('\n\n'), { replyToMessageId, template: 'blue' });
      return { ok: true, messageId: ids[0] };
    } catch (err) {
      return { ok: false, error: `原文件已上传，云空间链接发送失败：${formatFeishuApiError(err)}` };
    }
  }

  private async sendImFile(
    chatId: string, filePath: string, asImage: boolean, replyToMessageId?: string,
  ): Promise<SendLocalFileResult> {
    const send = async (msgType: string, content: Record<string, string>): Promise<SendLocalFileResult> => ({
      ok: true,
      messageId: await this.sendRawMessage(chatId, msgType, JSON.stringify(content), replyToMessageId),
    });

    try {
      if (asImage) {
        return await send('image', { image_key: await this.uploadImage(filePath) });
      }

      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.mp4' || ext === '.opus') {
        let cover: VideoCoverAndDuration | undefined;
        try {
          if (ext === '.opus') {
            const durationMs = await this.probeAudioDurationMs(filePath).catch(() => undefined);
            const fileKey = await this.uploadFile(filePath, 'opus', durationMs);
            return await send('audio', { file_key: fileKey });
          }

          cover = await this.extractVideoCoverAndDuration(filePath);
          if (cover.coverPath) {
            const imageKey = await this.uploadImage(cover.coverPath);
            const fileKey = await this.uploadFile(filePath, 'mp4', cover.durationMs);
            return await send('media', { file_key: fileKey, image_key: imageKey });
          }
        } catch (err) {
          console.warn(`[BotClient:${this.id}] Native ${ext} send failed, falling back to file:`, formatFeishuApiError(err));
        } finally {
          try {
            await cover?.cleanup?.();
          } catch (err) {
            console.warn(`[BotClient:${this.id}] Video cover cleanup failed:`, formatFeishuApiError(err));
          }
        }
      }

      const fileKey = await this.uploadFile(filePath, mapFeishuFileType(filePath));
      return await send('file', { file_key: fileKey });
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

export function createFeishuAgentMessenger(
  transport: BotClient, id: BotId, displayName: string, replyPrefix?: string,
): BotMessenger {
  const withPrefix = (text: string): string => {
    if (!replyPrefix) return text;
    const mention = /^\s*(<at\s+id="[^"]+"><\/at>)\s*/.exec(text);
    const body = mention ? text.slice(mention[0].length) : text;
    if (body.trimStart().startsWith(replyPrefix)) return text;
    return `${mention ? mention[1] + '\n' : ''}${replyPrefix}\n${body}`;
  };
  return {
    id,
    displayName,
    get openId() { return transport.openId; },
    channel: transport.channel,
    maxChunkChars: transport.maxChunkChars,
    supportsCardEdit: transport.supportsCardEdit,
    formatAtMentions: transport.formatAtMentions.bind(transport),
    sendText: (chatId, text, replyToMessageId) => transport.sendText(chatId, withPrefix(text), replyToMessageId),
    sendMarkdownCard: (chatId, markdown, opts) => transport.sendMarkdownCard(chatId, withPrefix(markdown), opts),
    updateMarkdownCard: (messageId, markdown, opts) => transport.updateMarkdownCard(messageId, withPrefix(markdown), opts),
    sendLocalFile: transport.sendLocalFile.bind(transport),
    addReaction: transport.addReaction.bind(transport),
    removeReaction: transport.removeReaction.bind(transport),
  };
}

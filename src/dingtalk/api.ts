import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const API_BASE = 'https://api.dingtalk.com';
const DOWNLOAD_OPERATION = 'messageFiles/download';

class DingTalkHttpError extends Error {
  constructor(operation: string, readonly status: number, message?: string) {
    super(message ?? `DingTalk ${operation} returned HTTP ${status}`);
  }
}

export async function withDingTalkRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      const error = err as NodeJS.ErrnoException | undefined;
      const cause = error?.cause as NodeJS.ErrnoException | undefined;
      const transient = err instanceof DingTalkHttpError
        ? err.status >= 500
        : /ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|TimeoutError/.test(
          [error?.name, error?.message, error?.code, cause?.message, cause?.code].join(' '),
        );
      if (!transient || attempt === 3) throw err;
      await delay(attempt * 150);
    }
  }
}

interface DingTalkResult {
  errcode?: number;
  code?: string | number;
  message?: string;
  success?: boolean;
}

async function request<T extends DingTalkResult>(
  fetchImpl: typeof fetch, url: string, operation: string, init: RequestInit, timeoutMs = 15_000,
): Promise<T> {
  return withDingTalkRetry(async () => {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const isDownload = operation === DOWNLOAD_OPERATION;
    if (!response.ok && !isDownload) {
      await response.body?.cancel();
      throw new DingTalkHttpError(operation, response.status);
    }
    const raw = await response.text();
    let data: T;
    try {
      data = (JSON.parse(raw.trim() || '{}') ?? {}) as T;
    } catch {
      if (!response.ok) throw new DingTalkHttpError(operation, response.status);
      throw new Error(`DingTalk ${operation} returned invalid JSON`);
    }
    if (isDownload && !response.ok) {
      const token = new Headers(init.headers).get('x-acs-dingtalk-access-token');
      throw downloadError(data, token, response.status);
    }
    // The download caller handles business errors alongside missing URLs.
    if (!isDownload && (data.errcode || data.success === false)) {
      throw new Error(`DingTalk ${operation} failed (${data.errcode ?? data.code ?? 'unknown error'})`);
    }
    return data;
  });
}

function jsonRequest<T extends DingTalkResult>(
  fetchImpl: typeof fetch, url: string, operation: string, body: object,
  accessToken?: string, method = 'POST',
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (accessToken) headers['x-acs-dingtalk-access-token'] = accessToken;
  return request(fetchImpl, url, operation, { method, headers, body: JSON.stringify(body) });
}

export class DingTalkTokenCache {
  private cached?: { token: string; refreshAt: number };
  private pending?: Promise<string>;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getAccessToken(): Promise<string> {
    if (this.cached && Date.now() < this.cached.refreshAt) return this.cached.token;
    this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async refresh(): Promise<string> {
    const startedAt = Date.now();
    const result = await jsonRequest<DingTalkResult & { accessToken?: string; expireIn?: number }>(
      this.fetchImpl, `${API_BASE}/v1.0/oauth2/accessToken`, 'accessToken',
      { appKey: this.clientId, appSecret: this.clientSecret },
    );
    if (!result.accessToken || !result.expireIn) {
      throw new Error('DingTalk accessToken response is missing accessToken or expireIn');
    }
    this.cached = { token: result.accessToken, refreshAt: startedAt + (result.expireIn - 300) * 1000 };
    return result.accessToken;
  }
}

export function sendSessionWebhookMarkdown(
  webhookUrl: string, title: string, markdown: string, atUserIds?: string[], fetchImpl = fetch,
) {
  return jsonRequest(fetchImpl, webhookUrl, 'sessionWebhook', {
    msgtype: 'markdown',
    markdown: { title, text: markdown },
    ...(atUserIds?.length ? { at: { atUserIds, isAtAll: false } } : {}),
  });
}

export function sendSessionWebhookText(
  webhookUrl: string, content: string, opts?: { atUserIds?: string[]; isAtAll?: boolean }, fetchImpl = fetch,
) {
  const atUserIds = opts?.atUserIds ?? [];
  const isAtAll = Boolean(opts?.isAtAll);
  return jsonRequest(fetchImpl, webhookUrl, 'sessionWebhook', {
    msgtype: 'text',
    text: { content },
    ...(atUserIds.length || isAtAll ? { at: { atUserIds, isAtAll } } : {}),
  });
}

interface RobotMessage {
  robotCode: string;
  msgKey: string;
  msgParam: string;
}

type RobotResult = DingTalkResult & { processQueryKey?: string; messageId?: string };

export function sendGroupRobotMessage(
  accessToken: string, opts: RobotMessage & { openConversationId: string }, fetchImpl = fetch,
) {
  return jsonRequest<RobotResult>(
    fetchImpl, `${API_BASE}/v1.0/robot/groupMessages/send`, 'groupMessages/send', opts, accessToken,
  );
}

export function sendOtoRobotMessage(
  accessToken: string, opts: RobotMessage & { userIds: string[] }, fetchImpl = fetch,
) {
  return jsonRequest<RobotResult>(
    fetchImpl, `${API_BASE}/v1.0/robot/oToMessages/batchSend`, 'oToMessages/batchSend', opts, accessToken,
  );
}

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const HTTP_DOWNLOAD_DOMAINS = [
  'dingtalk.com', 'dingtalk.io', 'dingtalkapps.com', 'aliyuncs.com', 'alicdn.com', 'taobaocdn.com',
];
const localAddresses = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
] as const) localAddresses.addSubnet(network, prefix);
localAddresses.addAddress('::', 'ipv6');
localAddresses.addAddress('::1', 'ipv6');
localAddresses.addSubnet('fc00::', 7, 'ipv6');
localAddresses.addSubnet('fe80::', 10, 'ipv6');

function trustedDownloadUrl(url: URL): boolean {
  if (url.username || url.password || !url.hostname) return false;
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol === 'http:') {
    return HTTP_DOWNLOAD_DOMAINS.some((domain) => host === domain || host.endsWith('.' + domain));
  }
  if (url.protocol !== 'https:' || /(^|\.)(localhost|local)$/.test(host)) return false;
  // URL normalizes abbreviated IPv4 and brackets IPv6, including IPv4-mapped addresses.
  if (host.startsWith('[')) return !localAddresses.check(host.slice(1, -1), 'ipv6');
  return !isIP(host) || !localAddresses.check(host);
}

interface DownloadResult extends DingTalkResult {
  downloadUrl?: string;
  result?: { downloadUrl?: string };
}

function downloadErrorCode(data: DingTalkResult) {
  const code = String(data.code ?? '').trim();
  return data.errcode || (['', '0', 'ok', 'OK'].includes(code) ? '' : code);
}

function downloadError(data: DownloadResult, accessToken: string | null, status?: number): Error {
  const reason = data.downloadUrl || data.result?.downloadUrl ? '钉钉获取下载链接失败' : '钉钉未返回 downloadUrl';
  const keys = Object.keys(data).filter((key) => /^[\w.-]+$/.test(key) && !(accessToken && key.includes(accessToken)));
  const summary = 'keys: ' + (keys.join(', ').slice(0, 200) || '[]');
  console.warn(`${reason} (${summary})`);
  let detail = [downloadErrorCode(data), data.message].filter(Boolean).join(' ');
  if (accessToken) {
    detail = detail.replaceAll(accessToken, '[redacted]').replaceAll(encodeURIComponent(accessToken), '[redacted]');
  }
  detail = detail.replace(/\b[a-z][\w+.-]*:\/\/\S+|\?\S+|(?:access[_-]?token|signature)\s*[:=]\s*\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 200);
  if (status) return new DingTalkHttpError(DOWNLOAD_OPERATION, status, `${reason} (HTTP ${status}, ${detail || summary})`);
  return new Error(`${reason} (${detail || summary})`);
}

function checkedDownloadUrl(data: DownloadResult, accessToken: string): string {
  const downloadUrl = data.downloadUrl || data.result?.downloadUrl;
  if (typeof downloadUrl !== 'string' || !downloadUrl.trim() || downloadErrorCode(data) || data.success === false) {
    throw downloadError(data, accessToken);
  }
  const url = URL.canParse(downloadUrl) ? new URL(downloadUrl) : undefined;
  if (!url || !/^https?:\/\//i.test(downloadUrl) || !trustedDownloadUrl(url)) {
    const origin = url && !(accessToken && url.hostname.includes(accessToken.toLowerCase()))
      ? `${url.protocol}//${url.hostname}` : 'URL 格式无效';
    const reason = `钉钉返回的下载链接不受信任 (${origin})`;
    console.warn(reason);
    throw new Error(reason);
  }
  return downloadUrl;
}

function dispositionFileName(header: string | null): string | undefined {
  if (!header) return;
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      // Fall back to the plain filename for malformed percent escapes.
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  return (plain?.[1] ?? plain?.[2])?.trim();
}

async function readDownload(response: Response): Promise<Buffer> {
  const tooLarge = '文件超过 50 MB 上限';
  if (Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
    await response.body?.cancel();
    throw new Error(tooLarge);
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_DOWNLOAD_BYTES) {
          await reader.cancel();
          throw new Error(tooLarge);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (!size) throw new Error('钉钉返回的文件为空');
  return Buffer.concat(chunks, size);
}

export async function downloadDingTalkRobotFile(
  accessToken: string, opts: { downloadCode: string; robotCode: string }, fetchImpl = fetch,
): Promise<{ buffer: Buffer; contentType?: string; fileName?: string }> {
  const data = await jsonRequest<DownloadResult>(
    fetchImpl, API_BASE + '/v1.0/robot/' + DOWNLOAD_OPERATION, DOWNLOAD_OPERATION, opts, accessToken,
  );
  const downloadUrl = checkedDownloadUrl(data, accessToken);

  return withDingTalkRetry(async () => {
    // The signed URL is sufficient. Never forward the robot token or follow an unchecked redirect.
    const response = await fetchImpl(downloadUrl, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DingTalkHttpError('file download', response.status);
    }
    return {
      buffer: await readDownload(response),
      contentType: response.headers.get('content-type') ?? undefined,
      fileName: dispositionFileName(response.headers.get('content-disposition')),
    };
  });
}

export async function uploadDingTalkMedia(
  accessToken: string, filePath: string, mediaType: 'image' | 'file', fetchImpl = fetch,
): Promise<string> {
  const form = new FormData();
  form.append('media', new Blob([new Uint8Array(await fs.readFile(filePath))]), path.basename(filePath));
  const query = `access_token=${encodeURIComponent(accessToken)}&type=${mediaType}`;
  const result = await request<DingTalkResult & { media_id?: string }>(
    fetchImpl, `https://oapi.dingtalk.com/media/upload?${query}`, 'media/upload', { method: 'POST', body: form }, 60_000,
  );
  if (!result.media_id) throw new Error('DingTalk media/upload response is missing media_id');
  return result.media_id;
}

type DeliverOptions = {
  robotCode: string;
  cardTemplateId: string;
  contentKey: string;
  initialContent: string;
} & (
  | { conversationType: '2'; openConversationId: string; atUserIds?: Record<string, string> }
  | { conversationType: '1'; userId: string }
);

export async function createAndDeliverAiCard(
  accessToken: string, opts: DeliverOptions, fetchImpl = fetch,
): Promise<string> {
  const outTrackId = randomUUID();
  const space = opts.conversationType === '2' ? {
    openSpaceId: `dtv1.card//IM_GROUP.${opts.openConversationId}`,
    imGroupOpenSpaceModel: { supportForward: true },
    imGroupOpenDeliverModel: {
      robotCode: opts.robotCode,
      ...(opts.atUserIds && Object.keys(opts.atUserIds).length > 0 ? { atUserIds: opts.atUserIds } : {}),
    },
  } : {
    openSpaceId: `dtv1.card//IM_ROBOT.${opts.userId}`,
    imRobotOpenSpaceModel: { supportForward: true },
    imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: opts.robotCode },
  };
  await jsonRequest(fetchImpl, `${API_BASE}/v1.0/card/instances/createAndDeliver`, 'card createAndDeliver', {
    cardTemplateId: opts.cardTemplateId,
    outTrackId,
    callbackType: 'STREAM',
    cardData: {
      cardParamMap: {
        [opts.contentKey]: opts.initialContent,
        config: JSON.stringify({ autoLayout: true }),
        flowStatus: '1',
      },
    },
    ...space,
  }, accessToken);
  return outTrackId;
}

export function updateAiCardData(
  accessToken: string,
  opts: { outTrackId: string; cardParamMap: Record<string, string> },
  fetchImpl = fetch,
) {
  return jsonRequest(fetchImpl, `${API_BASE}/v1.0/card/instances`, 'card update', {
    outTrackId: opts.outTrackId,
    cardData: { cardParamMap: opts.cardParamMap },
    cardUpdateOptions: { updateCardDataByKey: true },
  }, accessToken, 'PUT');
}

export function streamAiCard(
  accessToken: string,
  opts: { outTrackId: string; key: string; content: string; isFinalize: boolean; isError: boolean },
  fetchImpl = fetch,
) {
  return jsonRequest(fetchImpl, `${API_BASE}/v1.0/card/streaming`, 'card streaming', {
    ...opts,
    guid: randomUUID(),
    isFull: true,
  }, accessToken, 'PUT');
}

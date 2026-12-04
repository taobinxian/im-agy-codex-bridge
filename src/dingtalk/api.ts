import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const API_BASE = 'https://api.dingtalk.com';

class DingTalkHttpError extends Error {
  constructor(operation: string, readonly status: number) {
    super(`DingTalk ${operation} returned HTTP ${status}`);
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
  code?: string;
  success?: boolean;
}

async function request<T extends DingTalkResult>(
  fetchImpl: typeof fetch, url: string, operation: string, init: RequestInit, timeoutMs = 15_000,
): Promise<T> {
  return withDingTalkRetry(async () => {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new DingTalkHttpError(operation, response.status);
    }
    const raw = await response.text();
    let data: T;
    try {
      data = raw.trim() ? JSON.parse(raw) as T : {} as T;
    } catch {
      throw new Error(`DingTalk ${operation} returned invalid JSON`);
    }
    if (data.errcode || data.success === false) {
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

import { randomBytes } from 'node:crypto';

export const DEFAULT_WEIXIN_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const DEFAULT_WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const ILINK_APP_ID = 'bot';
export const ILINK_CHANNEL_VERSION = '2.4.10';
export const ILINK_CLIENT_VERSION = String(((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff));
export const SESSION_EXPIRED_ERRCODE = -14;

const baseInfo = { channel_version: ILINK_CHANNEL_VERSION, bot_agent: 'im-agy-codex-bridge/1.2.0' };

export interface WeixinApiOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
  longPollTimeoutMs?: number;
}

export interface WeixinMedia {
  encrypt_query_param: string;
  aes_key: string;
  encrypt_type: 1;
}

export interface WeixinMessageItem {
  type: number;
  text_item?: { text?: string };
  voice_item?: { text?: string };
  ref_msg?: { title?: string; message_item?: WeixinMessageItem; svr_id?: string };
  image_item?: { media: WeixinMedia; mid_size: number };
  video_item?: { media: WeixinMedia; video_size: number };
  file_item?: { media: WeixinMedia; file_name: string; len: string };
}

export interface WeixinMessage {
  message_id?: string | number;
  msg_id?: string | number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  message_type?: number;
  message_state?: number;
  item_list?: WeixinMessageItem[];
  context_token?: string;
}

interface ApiResult {
  ret?: number;
  errcode?: number;
}

interface UpdatesResult extends ApiResult {
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

interface QrStatus {
  status: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

// Consume whole JSON string tokens, so an escaped quote inside a value cannot start a key.
export function parseWeixinApiJson<T>(rawText: string): T {
  const losslessIds = rawText.replace(/("(?:[^"\\]|\\.)*")(\s*:\s*(-?\d+)(?=\s*[,}]))?/g,
    (match: string, key: string, property?: string, integer?: string) => {
      if (!property || integer === undefined || !['message_id', 'msg_id', 'svr_id'].includes(JSON.parse(key) as string)) {
        return match;
      }
      return match.slice(0, -integer.length) + JSON.stringify(integer);
    });
  return JSON.parse(losslessIds) as T;
}

async function request<T>(
  opts: WeixinApiOptions,
  endpoint: string,
  { body, timeoutMs = 15_000, signal }: { body?: object; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': ILINK_CLIENT_VERSION,
  };
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);

  try {
    const url = new URL(endpoint, opts.baseUrl.replace(/\/+$/, '') + '/');
    const response = await (opts.fetchImpl ?? fetch)(url.toString(), {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const method = endpoint.split('?')[0];
    if (!response.ok) throw new Error(`WeChat ${method} returned HTTP ${response.status}`);
    const raw = await response.text();
    try {
      return parseWeixinApiJson<T>(raw);
    } catch {
      throw new Error(`WeChat ${method} returned invalid JSON`);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function post<T>(
  opts: WeixinApiOptions,
  method: string,
  body: object = {},
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<T> {
  return request(opts, `ilink/bot/${method}`, {
    body: { ...body, base_info: baseInfo },
    timeoutMs,
    signal,
  });
}

export function fetchWeixinQrCode(baseUrl: string, botType = '3', fetchImpl?: typeof fetch) {
  return request<{ qrcode: string; qrcode_img_content: string }>(
    { baseUrl, fetchImpl },
    `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    { body: { local_token_list: [] } },
  );
}

export async function pollWeixinQrStatus(
  baseUrl: string, qrcode: string, verifyCode?: string, fetchImpl?: typeof fetch,
): Promise<QrStatus> {
  let query = `qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) query += `&verify_code=${encodeURIComponent(verifyCode)}`;
  try {
    return await request({ baseUrl, fetchImpl }, `ilink/bot/get_qrcode_status?${query}`, { timeoutMs: 35_000 });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return { status: 'wait' };
    throw err;
  }
}

export async function getWeixinUpdates(
  opts: WeixinApiOptions, getUpdatesBuf: string, abortSignal?: AbortSignal,
): Promise<UpdatesResult> {
  try {
    return await post(opts, 'getupdates', { get_updates_buf: getUpdatesBuf }, opts.longPollTimeoutMs ?? 35_000, abortSignal);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
    }
    throw err;
  }
}

export async function sendWeixinMessage(opts: WeixinApiOptions, body: { msg: WeixinMessage }) {
  const result = await post<ApiResult & { message_id?: string }>(opts, 'sendmessage', body);
  if (result.ret) throw new Error(`WeChat sendmessage failed (ret=${result.ret})`);
  return result;
}

export function getWeixinConfig(opts: WeixinApiOptions, ilinkUserId: string, contextToken?: string) {
  return post<ApiResult & { typing_ticket?: string }>(opts, 'getconfig', {
    ilink_user_id: ilinkUserId,
    context_token: contextToken,
  }, 10_000);
}

export async function sendWeixinTyping(opts: WeixinApiOptions, req: {
  ilink_user_id: string; typing_ticket: string; status: 1 | 2;
}) {
  const result = await post<ApiResult>(opts, 'sendtyping', req, 10_000);
  if (result.ret) throw new Error(`WeChat sendtyping failed (ret=${result.ret})`);
  return result;
}

export const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3 } as const;
export type UploadMediaType = (typeof UploadMediaType)[keyof typeof UploadMediaType];

export interface WeixinUploadRequest {
  filekey: string;
  media_type: UploadMediaType;
  to_user_id: string;
  rawsize: number;
  rawfilemd5: string;
  filesize: number;
  no_need_thumb: boolean;
  aeskey: string;
}

export function getWeixinUploadUrl(opts: WeixinApiOptions, req: WeixinUploadRequest) {
  return post<{ upload_full_url?: string; upload_param?: string }>(opts, 'getuploadurl', req);
}

export async function notifyWeixinStart(opts: WeixinApiOptions): Promise<void> {
  await post(opts, 'msg/notifystart', {}, 3_000).catch(() => undefined);
}

export async function notifyWeixinStop(opts: WeixinApiOptions): Promise<void> {
  await post(opts, 'msg/notifystop', {}, 3_000).catch(() => undefined);
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import type { ChannelKind } from './channels/types.js';
import { DEFAULT_WEIXIN_BASE_URL, DEFAULT_WEIXIN_CDN_BASE_URL } from './weixin/api.js';

export type BotId = 'agy' | 'codex';
export type FeishuDomain = 'feishu' | 'lark';
export type SessionScope = 'chat' | 'thread';
export type CodexPermissionMode = 'approve-all' | 'approve-reads';
export type AgyMode = 'auto' | 'accept-edits' | 'plan';
export type ProgressStyle = 'friendly' | 'technical';

export interface BotAppConfig {
  id: BotId;
  name: string;
  appId: string;
  appSecret: string;
  openIdOverride?: string;
}

export interface TelegramBotAppConfig {
  id: BotId;
  name: string;
  token: string;
}

export interface TelegramConfig {
  agyBot: TelegramBotAppConfig;
  codexBot: TelegramBotAppConfig;
  allowedChatIds: Set<string>;
  allowedUserIds: Set<string>;
  proxyUrl?: string;
  apiBaseUrl: string;
}

export interface DingTalkBotAppConfig {
  id: BotId;
  name: string;
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  cardTemplateId?: string;
}

export interface DingTalkConfig {
  agyBot?: DingTalkBotAppConfig;
  codexBot?: DingTalkBotAppConfig;
  singleBotMode: boolean;
  defaultBotId: BotId;
  agyBotName: string;
  codexBotName: string;
  cardContentKey: string;
  allowedChatIds: Set<string>;
  allowedUserIds: Set<string>;
}

export interface WeixinBotConfig {
  id: BotId;
  name: string;
  token: string;
  baseUrl: string;
  cdnBaseUrl: string;
  accountId?: string;
  userId?: string;
  syncBufFile: string;
  credentialFile?: string;
}

export interface WeixinConfig {
  agyBot: WeixinBotConfig;
  codexBot?: WeixinBotConfig;
  singleBotMode: boolean;
  agyBotName: string;
  codexBotName: string;
  allowedUserIds: Set<string>;
}

export interface WeixinCredentials {
  botToken: string;
  accountId?: string;
  baseUrl?: string;
  userId?: string;
  updatedAt?: string;
}

export interface WeComBotAppConfig {
  id: BotId;
  name: string;
  botId: string;
  secret: string;
}

export interface WeComConfig {
  agyBot?: WeComBotAppConfig;
  codexBot?: WeComBotAppConfig;
  singleBotMode: boolean;
  defaultBotId: BotId;
  agyBotName: string;
  codexBotName: string;
  enableRelay: boolean;
  wsUrl?: string;
  allowedChatIds: Set<string>;
  allowedUserIds: Set<string>;
}

export interface AppConfig {
  feishuEnabled: boolean;
  feishuSingleBotMode?: boolean;
  feishuDefaultBotId?: BotId;
  telegramEnabled: boolean;
  dingtalkEnabled: boolean;
  weixinEnabled: boolean;
  wecomEnabled: boolean;
  agyBot: BotAppConfig;
  codexBot: BotAppConfig;
  feishuDomain: FeishuDomain;
  telegram?: TelegramConfig;
  dingtalk?: DingTalkConfig;
  weixin?: WeixinConfig;
  wecom?: WeComConfig;
  defaultCwd: string;
  allowedChatIds: Set<string>;
  allowedUserUnionIds: Set<string>;
  groupName: string;
  userArchiveDir?: string;
  userArchiveSenderIds?: Set<string>;
  userArchiveTimezone?: string;
  ownerOpenId?: string;
  ownerMobile?: string;
  ownerEmail?: string;
  agyBin: string;
  agyModel?: string;
  agyProject?: string;
  agyMode: AgyMode;
  agySkipPermissions: boolean;
  acpxBin: string;
  codexModel?: string;
  codexReasoningEffort?: string;
  codexPermissions: CodexPermissionMode;
  codexSessionMaxMb?: number;
  sessionScope: SessionScope;
  progressStyle?: ProgressStyle;
  feishuLongTaskCardIntervalSec?: number;
  taskTimeoutSec: number;
  idleTimeoutSec: number;
  maxBotHops: number;
  maxConcurrentRuns?: number;
  mergeInterruptWindowSec?: number;
  sameSenderAutoParallel?: boolean;
  blockedPathPatterns: string[];
  stateFile: string;
}

function resolveBinaryPath(
  envValue: string | undefined,
  binName: string,
  extraDirs: string[],
): string {
  const configured = envValue?.trim();
  if (configured) {
    if (configured.startsWith('~/')) {
      return path.join(os.homedir(), configured.slice(2));
    }
    return configured;
  }

  const pathDirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...extraDirs])];

  for (const dir of searchDirs) {
    const candidate = path.join(dir, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

  return binName;
}

function expandHomeDir(rawPath: string): string {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function parseCsvSet(value: string | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function loadDingTalkConfig(): DingTalkConfig | undefined {
  const agyBotName = process.env.DINGTALK_AGY_BOT_NAME?.trim() || 'Antigravity';
  const codexBotName = process.env.DINGTALK_CODEX_BOT_NAME?.trim() || 'Codex';
  const readBot = (id: BotId, name: string): DingTalkBotAppConfig | undefined => {
    const prefix = `DINGTALK_${id.toUpperCase()}`;
    const clientId = process.env[`${prefix}_CLIENT_ID`]?.trim();
    const clientSecret = process.env[`${prefix}_CLIENT_SECRET`]?.trim();
    if (!clientId && !clientSecret) return undefined;
    if (!clientId || !clientSecret) {
      throw new Error(`Incomplete DingTalk configuration in .env: missing ${prefix}_${clientId ? 'CLIENT_SECRET' : 'CLIENT_ID'}.`);
    }
    return {
      id,
      name,
      clientId,
      clientSecret,
      robotCode: process.env[`${prefix}_ROBOT_CODE`]?.trim() || clientId,
      cardTemplateId: process.env[`${prefix}_CARD_TEMPLATE_ID`]?.trim() || undefined,
    };
  };
  const agyBot = readBot('agy', agyBotName);
  const codexBot = readBot('codex', codexBotName);
  if (!agyBot && !codexBot) return undefined;
  if (agyBot && codexBot && agyBot.clientId === codexBot.clientId) {
    throw new Error('DINGTALK_AGY_CLIENT_ID and DINGTALK_CODEX_CLIENT_ID must be distinct DingTalk apps.');
  }
  return {
    agyBot, codexBot, agyBotName, codexBotName,
    singleBotMode: !agyBot || !codexBot,
    defaultBotId: agyBot ? 'agy' : 'codex',
    cardContentKey: process.env.DINGTALK_CARD_CONTENT_KEY?.trim() || 'content',
    allowedChatIds: parseCsvSet(process.env.DINGTALK_ALLOWED_CHAT_IDS),
    allowedUserIds: parseCsvSet(process.env.DINGTALK_ALLOWED_USER_IDS),
  };
}

export function resolveWeixinCredentialFile(id: BotId, override?: string): string {
  const prefix = id === 'agy' ? 'WEIXIN' : 'WEIXIN_CODEX';
  const fallback = id === 'agy' ? './data/weixin-bot.json' : './data/weixin-codex-bot.json';
  return path.resolve(expandHomeDir((override ?? process.env[`${prefix}_CREDENTIAL_FILE`])?.trim() || fallback));
}

function readWeixinCredentials(file: string): Partial<WeixinCredentials> {
  try {
    const json: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const { botToken, accountId, baseUrl, userId } = json as Record<string, unknown>;
      return {
        botToken: typeof botToken === 'string' ? botToken.trim() : undefined,
        accountId: typeof accountId === 'string' ? accountId : undefined,
        baseUrl: typeof baseUrl === 'string' ? baseUrl.trim() : undefined,
        userId: typeof userId === 'string' ? userId : undefined,
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
  }
  throw new Error(`Cannot read WeChat credentials from ${file}. Run "npm run weixin-login" to pair again.`);
}

function loadWeixinConfig(): WeixinConfig | undefined {
  const flag = process.env.WEIXIN_ENABLED;
  if (!parseBoolean(flag, true)) return undefined;

  const agyBotName = process.env.WEIXIN_AGY_BOT_NAME?.trim() || 'Antigravity';
  const codexBotName = process.env.WEIXIN_CODEX_BOT_NAME?.trim() || 'Codex';
  const readBot = (id: BotId, name: string): WeixinBotConfig | undefined => {
    const prefix = id === 'agy' ? 'WEIXIN' : 'WEIXIN_CODEX';
    const credentialFile = resolveWeixinCredentialFile(id);
    const credentials = readWeixinCredentials(credentialFile);
    const token = process.env[`${prefix}_BOT_TOKEN`]?.trim() || credentials.botToken;
    if (!token) return undefined;
    const syncBufFile = process.env[`${prefix}_SYNC_BUF_FILE`]?.trim() ||
      (id === 'agy' ? './data/weixin-sync-buf.json' : './data/weixin-codex-sync-buf.json');
    return {
      id, name, token, credentialFile,
      accountId: credentials.accountId,
      userId: credentials.userId,
      baseUrl: process.env.WEIXIN_BASE_URL?.trim() || credentials.baseUrl || DEFAULT_WEIXIN_BASE_URL,
      cdnBaseUrl: process.env.WEIXIN_CDN_BASE_URL?.trim() || DEFAULT_WEIXIN_CDN_BASE_URL,
      syncBufFile: path.resolve(expandHomeDir(syncBufFile)),
    };
  };

  const agyBot = readBot('agy', agyBotName);
  if (!agyBot) {
    if (parseBoolean(flag, false)) {
      throw new Error('WEIXIN_ENABLED is true but no WeChat bot token is configured. Run "npm run weixin-login".');
    }
    return undefined;
  }
  const codexBot = readBot('codex', codexBotName);
  if (codexBot?.token === agyBot.token) {
    throw new Error('Antigravity and Codex must use distinct WeChat bot tokens.');
  }
  if (codexBot?.syncBufFile === agyBot.syncBufFile) {
    throw new Error('WEIXIN_SYNC_BUF_FILE and WEIXIN_CODEX_SYNC_BUF_FILE must be distinct.');
  }
  return {
    agyBot, codexBot, agyBotName, codexBotName,
    singleBotMode: !codexBot,
    allowedUserIds: parseCsvSet(process.env.WEIXIN_ALLOWED_USER_IDS),
  };
}

function loadWeComConfig(): WeComConfig | undefined {
  const agyBotName = process.env.WECOM_AGY_BOT_NAME?.trim() || 'Antigravity';
  const codexBotName = process.env.WECOM_CODEX_BOT_NAME?.trim() || 'Codex';
  const readBot = (id: BotId, name: string): WeComBotAppConfig | undefined => {
    const prefix = `WECOM_${id.toUpperCase()}_BOT`;
    const botId = process.env[`${prefix}_ID`]?.trim();
    const secret = process.env[`${prefix}_SECRET`]?.trim();
    if (!botId && !secret) return undefined;
    if (!botId || !secret) {
      throw new Error(`Incomplete WeCom configuration in .env: missing ${prefix}_${botId ? 'SECRET' : 'ID'}.`);
    }
    return { id, name, botId, secret };
  };
  const agyBot = readBot('agy', agyBotName);
  const codexBot = readBot('codex', codexBotName);
  if (!agyBot && !codexBot) return undefined;
  if (agyBot && codexBot && agyBot.botId === codexBot.botId) {
    throw new Error('Duplicate WeCom botId: WECOM_AGY_BOT_ID and WECOM_CODEX_BOT_ID must be distinct.');
  }
  return {
    agyBot, codexBot, agyBotName, codexBotName,
    singleBotMode: !agyBot || !codexBot,
    defaultBotId: agyBot ? 'agy' : 'codex',
    enableRelay: parseBoolean(process.env.WECOM_ENABLE_RELAY, false),
    wsUrl: process.env.WECOM_WS_URL?.trim() || undefined,
    allowedChatIds: parseCsvSet(process.env.WECOM_ALLOWED_CHAT_IDS),
    allowedUserIds: parseCsvSet(process.env.WECOM_ALLOWED_USER_IDS),
  };
}

export interface LoadConfigOptions {
  requireBothApps?: boolean;
  requireChannel?: ChannelKind | 'any';
  envFile?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  dotenv.config({ path: options.envFile });

  const agyAppId = (process.env.AGY_FEISHU_APP_ID ?? '').trim();
  const agyAppSecret = (process.env.AGY_FEISHU_APP_SECRET ?? '').trim();
  const codexAppId = (process.env.CODEX_FEISHU_APP_ID ?? '').trim();
  const codexAppSecret = (process.env.CODEX_FEISHU_APP_SECRET ?? '').trim();

  for (const [agent, appId, appSecret] of [['AGY', agyAppId, agyAppSecret], ['CODEX', codexAppId, codexAppSecret]]) {
    if (Boolean(appId) !== Boolean(appSecret)) {
      throw new Error(`Incomplete Feishu configuration in .env: missing ${agent}_FEISHU_APP_${appId ? 'SECRET' : 'ID'}.`);
    }
  }
  if (agyAppId && agyAppId === codexAppId) {
    throw new Error(
      'AGY_FEISHU_APP_ID and CODEX_FEISHU_APP_ID must be two distinct Feishu apps so both bots can coexist and @mention each other.',
    );
  }
  const hasAgy = Boolean(agyAppId);
  const hasCodex = Boolean(codexAppId);
  const feishuEnabled = hasAgy || hasCodex;

  const tgAgyToken = (process.env.TELEGRAM_AGY_BOT_TOKEN ?? '').trim();
  const tgCodexToken = (process.env.TELEGRAM_CODEX_BOT_TOKEN ?? '').trim();
  const tgMissing: string[] = [];
  if (!tgAgyToken) tgMissing.push('TELEGRAM_AGY_BOT_TOKEN');
  if (!tgCodexToken) tgMissing.push('TELEGRAM_CODEX_BOT_TOKEN');
  const telegramHasAny = Boolean(tgAgyToken || tgCodexToken);
  const telegramEnabled = tgMissing.length === 0;
  const dingtalk = loadDingTalkConfig();
  const weixin = loadWeixinConfig();
  const wecom = loadWeComConfig();

  if (options.requireBothApps !== false) {
    const reqChannel = options.requireChannel ?? 'any';

    if (reqChannel === 'feishu') {
      if (!feishuEnabled) {
        throw new Error(
          'Missing required Feishu credentials in .env: set AGY_FEISHU_APP_ID and AGY_FEISHU_APP_SECRET, or CODEX_FEISHU_APP_ID and CODEX_FEISHU_APP_SECRET, or both pairs.',
        );
      }
    } else {
      if (telegramHasAny && !telegramEnabled) {
        throw new Error(
          `Incomplete Telegram configuration in .env: missing ${tgMissing.join(', ')}.`,
        );
      }
      if (telegramEnabled && tgAgyToken === tgCodexToken) {
        throw new Error(
          'TELEGRAM_AGY_BOT_TOKEN and TELEGRAM_CODEX_BOT_TOKEN must be two distinct Telegram bot tokens.',
        );
      }
      if (reqChannel === 'telegram' && !telegramEnabled) {
        throw new Error(
          `Missing required Telegram credentials in .env: ${tgMissing.join(', ')}.`,
        );
      }
      if (reqChannel === 'dingtalk' && !dingtalk) {
        throw new Error('Missing required DingTalk credentials. Set DINGTALK_AGY_CLIENT_ID and DINGTALK_AGY_CLIENT_SECRET, or DINGTALK_CODEX_CLIENT_ID and DINGTALK_CODEX_CLIENT_SECRET, or both pairs in .env.');
      }
      if (reqChannel === 'weixin' && !weixin) {
        throw new Error('WeChat is not configured or is disabled. Run "npm run weixin-login" and enable WeChat.');
      }
      if (reqChannel === 'wecom' && !wecom) {
        throw new Error('Missing required WeCom credentials. Set WECOM_AGY_BOT_ID/SECRET or WECOM_CODEX_BOT_ID/SECRET in .env.');
      }
      if (!feishuEnabled && !telegramEnabled && !dingtalk && !weixin && !wecom) {
        throw new Error(
          'No messaging channel is configured. Configure Feishu/Lark, Telegram, DingTalk, WeChat, or WeCom with "npm run setup" or "npm run weixin-login".',
        );
      }
    }
  }

  const tgApiBaseRaw = (process.env.TELEGRAM_API_BASE_URL ?? 'https://api.telegram.org').trim();
  const tgApiBaseUrl = (tgApiBaseRaw || 'https://api.telegram.org').replace(/\/+$/, '');
  const tgProxyUrl =
    process.env.TELEGRAM_PROXY_URL?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    undefined;

  const telegramConfig: TelegramConfig | undefined = telegramEnabled
    ? {
        agyBot: {
          id: 'agy',
          name: (process.env.TELEGRAM_AGY_BOT_NAME ?? 'Antigravity').trim() || 'Antigravity',
          token: tgAgyToken,
        },
        codexBot: {
          id: 'codex',
          name: (process.env.TELEGRAM_CODEX_BOT_NAME ?? 'Codex').trim() || 'Codex',
          token: tgCodexToken,
        },
        allowedChatIds: parseCsvSet(process.env.TELEGRAM_ALLOWED_CHAT_IDS),
        allowedUserIds: parseCsvSet(process.env.TELEGRAM_ALLOWED_USER_IDS),
        proxyUrl: tgProxyUrl,
        apiBaseUrl: tgApiBaseUrl,
      }
    : undefined;

  const domainRaw = (process.env.FEISHU_DOMAIN ?? 'feishu').trim().toLowerCase();
  const feishuDomain: FeishuDomain = domainRaw === 'lark' ? 'lark' : 'feishu';

  const agyModeRaw = (process.env.AGY_MODE ?? 'auto').trim().toLowerCase();
  const agyMode: AgyMode =
    agyModeRaw === 'accept-edits' || agyModeRaw === 'plan' ? agyModeRaw : 'auto';

  const codexPermRaw = (process.env.CODEX_PERMISSIONS ?? 'approve-all').trim().toLowerCase();
  const codexPermissions: CodexPermissionMode =
    codexPermRaw === 'approve-reads' ? 'approve-reads' : 'approve-all';
  const codexSessionMaxMb = Number(process.env.CODEX_SESSION_MAX_MB?.trim() || '32');

  const scopeRaw = (process.env.SESSION_SCOPE ?? 'chat').trim().toLowerCase();
  const sessionScope: SessionScope = scopeRaw === 'thread' ? 'thread' : 'chat';

  const rawDefaultCwd = (process.env.DEFAULT_CWD ?? '').trim();
  const defaultCwd = path.resolve(rawDefaultCwd ? expandHomeDir(rawDefaultCwd) : os.homedir());
  const ownerOpenId = process.env.OWNER_OPEN_ID?.trim() || undefined;
  const archiveDir = process.env.USER_ARCHIVE_DIR?.trim();
  const userArchiveSenderIds = parseCsvSet(process.env.USER_ARCHIVE_SENDER_IDS);
  if (!userArchiveSenderIds.size && ownerOpenId) userArchiveSenderIds.add(ownerOpenId);
  const stateFileRaw = (process.env.STATE_FILE ?? './data/state.json').trim();
  const stateFile = path.resolve(expandHomeDir(stateFileRaw));
  const weixinFiles = [
    resolveWeixinCredentialFile('agy'), resolveWeixinCredentialFile('codex'),
    weixin?.agyBot.syncBufFile, weixin?.codexBot?.syncBufFile,
  ];

  return {
    feishuEnabled,
    feishuSingleBotMode: hasAgy !== hasCodex,
    feishuDefaultBotId: hasAgy ? 'agy' : hasCodex ? 'codex' : undefined,
    telegramEnabled,
    dingtalkEnabled: Boolean(dingtalk),
    weixinEnabled: Boolean(weixin),
    wecomEnabled: Boolean(wecom),
    dingtalk,
    weixin,
    wecom,
    agyBot: {
      id: 'agy',
      name: (process.env.AGY_BOT_NAME ?? 'Antigravity').trim() || 'Antigravity',
      appId: agyAppId,
      appSecret: agyAppSecret,
      openIdOverride: process.env.AGY_BOT_OPEN_ID?.trim() || undefined,
    },
    codexBot: {
      id: 'codex',
      name: (process.env.CODEX_BOT_NAME ?? 'Codex').trim() || 'Codex',
      appId: codexAppId,
      appSecret: codexAppSecret,
      openIdOverride: process.env.CODEX_BOT_OPEN_ID?.trim() || undefined,
    },
    feishuDomain,
    telegram: telegramConfig,
    defaultCwd,
    allowedChatIds: parseCsvSet(process.env.ALLOWED_CHAT_IDS),
    allowedUserUnionIds: parseCsvSet(process.env.ALLOWED_USER_UNION_IDS),
    groupName: (process.env.GROUP_NAME ?? 'Antigravity × Codex Collaboration').trim() || 'Antigravity × Codex Collaboration',
    ownerOpenId,
    userArchiveDir: archiveDir ? path.resolve(expandHomeDir(archiveDir)) : undefined,
    userArchiveSenderIds,
    userArchiveTimezone: process.env.USER_ARCHIVE_TIMEZONE?.trim() || 'Asia/Shanghai',
    ownerMobile: process.env.OWNER_MOBILE?.trim() || undefined,
    ownerEmail: process.env.OWNER_EMAIL?.trim() || undefined,
    agyBin: resolveBinaryPath(process.env.AGY_BIN, 'agy', ['/opt/homebrew/bin', '/usr/local/bin']),
    agyModel: process.env.AGY_MODEL?.trim() || undefined,
    agyProject: process.env.AGY_PROJECT?.trim() || undefined,
    agyMode,
    agySkipPermissions: parseBoolean(process.env.AGY_SKIP_PERMISSIONS, true),
    acpxBin: resolveBinaryPath(process.env.ACPX_BIN, 'acpx', [
      '/opt/homebrew/opt/node/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ]),
    codexModel: process.env.CODEX_MODEL?.trim() || undefined,
    codexReasoningEffort: process.env.CODEX_REASONING_EFFORT?.trim() || undefined,
    codexPermissions,
    codexSessionMaxMb: Number.isFinite(codexSessionMaxMb) && codexSessionMaxMb >= 0 ? codexSessionMaxMb : 32,
    sessionScope,
    progressStyle: process.env.PROGRESS_STYLE?.trim().toLowerCase() === 'technical' ? 'technical' : 'friendly',
    feishuLongTaskCardIntervalSec: parseNonNegativeInt(process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC, 300),
    taskTimeoutSec: parseNonNegativeInt(process.env.TASK_TIMEOUT_SEC, 0),
    idleTimeoutSec: parsePositiveInt(process.env.IDLE_TIMEOUT_SEC, 900),
    maxBotHops: parsePositiveInt(process.env.MAX_BOT_HOPS, 6),
    maxConcurrentRuns: parsePositiveInt(process.env.MAX_CONCURRENT_RUNS, 3),
    mergeInterruptWindowSec: parseNonNegativeInt(process.env.MERGE_INTERRUPT_WINDOW_SEC, 15),
    sameSenderAutoParallel: parseBoolean(process.env.SAME_SENDER_AUTO_PARALLEL, false),
    blockedPathPatterns: [
      ...parseCsvSet(process.env.BLOCKED_PATH_PATTERNS),
      ...weixinFiles.filter((file): file is string => Boolean(file))
        .filter((file) => !/(?:^|\/)weixin-(?:codex-)?(?:bot|sync-buf)\.json$/i.test(file))
        .map((file) => `/^${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$/i`),
    ],
    stateFile,
  };
}

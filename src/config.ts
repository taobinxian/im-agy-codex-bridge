import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';

export type BotId = 'agy' | 'codex';
export type FeishuDomain = 'feishu' | 'lark';
export type SessionScope = 'chat' | 'thread';
export type CodexPermissionMode = 'approve-all' | 'approve-reads';
export type AgyMode = 'auto' | 'accept-edits' | 'plan';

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

export interface AppConfig {
  feishuEnabled: boolean;
  telegramEnabled: boolean;
  agyBot: BotAppConfig;
  codexBot: BotAppConfig;
  feishuDomain: FeishuDomain;
  telegram?: TelegramConfig;
  defaultCwd: string;
  allowedChatIds: Set<string>;
  allowedUserUnionIds: Set<string>;
  groupName: string;
  ownerOpenId?: string;
  ownerMobile?: string;
  ownerEmail?: string;
  agyBin: string;
  agyModel?: string;
  agyMode: AgyMode;
  agySkipPermissions: boolean;
  acpxBin: string;
  codexModel?: string;
  codexReasoningEffort?: string;
  codexPermissions: CodexPermissionMode;
  sessionScope: SessionScope;
  taskTimeoutSec: number;
  idleTimeoutSec: number;
  maxBotHops: number;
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

export interface LoadConfigOptions {
  requireBothApps?: boolean;
  requireChannel?: 'feishu' | 'telegram' | 'any';
  envFile?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  dotenv.config({ path: options.envFile });

  const agyAppId = (process.env.AGY_FEISHU_APP_ID ?? '').trim();
  const agyAppSecret = (process.env.AGY_FEISHU_APP_SECRET ?? '').trim();
  const codexAppId = (process.env.CODEX_FEISHU_APP_ID ?? '').trim();
  const codexAppSecret = (process.env.CODEX_FEISHU_APP_SECRET ?? '').trim();

  const feishuMissing: string[] = [];
  if (!agyAppId) feishuMissing.push('AGY_FEISHU_APP_ID');
  if (!agyAppSecret) feishuMissing.push('AGY_FEISHU_APP_SECRET');
  if (!codexAppId) feishuMissing.push('CODEX_FEISHU_APP_ID');
  if (!codexAppSecret) feishuMissing.push('CODEX_FEISHU_APP_SECRET');
  const feishuHasAny = Boolean(agyAppId || agyAppSecret || codexAppId || codexAppSecret);
  const feishuEnabled = feishuMissing.length === 0;

  const tgAgyToken = (process.env.TELEGRAM_AGY_BOT_TOKEN ?? '').trim();
  const tgCodexToken = (process.env.TELEGRAM_CODEX_BOT_TOKEN ?? '').trim();
  const tgMissing: string[] = [];
  if (!tgAgyToken) tgMissing.push('TELEGRAM_AGY_BOT_TOKEN');
  if (!tgCodexToken) tgMissing.push('TELEGRAM_CODEX_BOT_TOKEN');
  const telegramHasAny = Boolean(tgAgyToken || tgCodexToken);
  const telegramEnabled = tgMissing.length === 0;

  if (options.requireBothApps !== false) {
    const reqChannel = options.requireChannel ?? 'any';

    if (reqChannel === 'feishu') {
      if (!feishuEnabled) {
        throw new Error(
          `Missing required Feishu credentials in .env: ${feishuMissing.join(', ')}. Copy .env.example to .env and fill them in.`,
        );
      }
      if (agyAppId === codexAppId) {
        throw new Error(
          'AGY_FEISHU_APP_ID and CODEX_FEISHU_APP_ID must be two distinct Feishu apps so both bots can coexist and @mention each other.',
        );
      }
    } else {
      if (feishuHasAny && !feishuEnabled) {
        throw new Error(
          `Incomplete Feishu configuration in .env: missing ${feishuMissing.join(', ')}.`,
        );
      }
      if (feishuEnabled && agyAppId === codexAppId) {
        throw new Error(
          'AGY_FEISHU_APP_ID and CODEX_FEISHU_APP_ID must be two distinct Feishu apps so both bots can coexist and @mention each other.',
        );
      }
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
      if (!feishuEnabled && !telegramEnabled) {
        throw new Error(
          'No messaging channel is configured in .env. Configure Feishu (AGY_FEISHU_APP_ID/SECRET + CODEX_FEISHU_APP_ID/SECRET) and/or Telegram (TELEGRAM_AGY_BOT_TOKEN + TELEGRAM_CODEX_BOT_TOKEN), or run "npm run setup".',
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

  const scopeRaw = (process.env.SESSION_SCOPE ?? 'chat').trim().toLowerCase();
  const sessionScope: SessionScope = scopeRaw === 'thread' ? 'thread' : 'chat';

  const rawDefaultCwd = (process.env.DEFAULT_CWD ?? '').trim();
  const defaultCwd = path.resolve(rawDefaultCwd ? expandHomeDir(rawDefaultCwd) : os.homedir());
  const stateFileRaw = (process.env.STATE_FILE ?? './data/state.json').trim();
  const stateFile = path.resolve(expandHomeDir(stateFileRaw));

  return {
    feishuEnabled,
    telegramEnabled,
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
    ownerOpenId: process.env.OWNER_OPEN_ID?.trim() || undefined,
    ownerMobile: process.env.OWNER_MOBILE?.trim() || undefined,
    ownerEmail: process.env.OWNER_EMAIL?.trim() || undefined,
    agyBin: resolveBinaryPath(process.env.AGY_BIN, 'agy', ['/opt/homebrew/bin', '/usr/local/bin']),
    agyModel: process.env.AGY_MODEL?.trim() || undefined,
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
    sessionScope,
    taskTimeoutSec: parseNonNegativeInt(process.env.TASK_TIMEOUT_SEC, 0),
    idleTimeoutSec: parsePositiveInt(process.env.IDLE_TIMEOUT_SEC, 900),
    maxBotHops: parsePositiveInt(process.env.MAX_BOT_HOPS, 6),
    blockedPathPatterns: [...parseCsvSet(process.env.BLOCKED_PATH_PATTERNS)],
    stateFile,
  };
}

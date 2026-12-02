import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotId } from './config.js';

export interface PeerTarget {
  id: BotId;
  names: string[];
}

export interface PeerMentionResult {
  targets: BotId[];
  cleanedText: string;
}

export interface AtReplacement {
  names: string[];
  openId?: string;
  username?: string;
  displayName: string;
}

export interface FileDirective {
  path: string;
  kind: 'auto' | 'image';
}

export interface ExtractedFilesResult {
  files: FileDirective[];
  cleanedText: string;
}

export type FileValidationResult =
  | {
      ok: true;
      resolvedPath: string;
      size: number;
      isImage: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

export type SlashCommand =
  | { kind: 'help' }
  | { kind: 'status' }
  | { kind: 'projects' }
  | { kind: 'cwd'; arg?: string }
  | { kind: 'reset' }
  | { kind: 'stop' };

interface TextSegment {
  isCode: boolean;
  text: string;
}

const MAX_FEISHU_FILE_BYTES = 30 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.tiff', '.heic']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits markdown-ish text into code spans (fenced ``` blocks or inline `...`)
 * and plain prose segments so @Bot detection and <at> formatting never touch code.
 */
function splitCodeSpans(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const codePattern = /```[\s\S]*?```|`[^`\n]+`/g;
  let lastIndex = 0;

  for (const match of text.matchAll(codePattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ isCode: false, text: text.slice(lastIndex, idx) });
    }
    segments.push({ isCode: true, text: match[0] });
    lastIndex = idx + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ isCode: false, text: text.slice(lastIndex) });
  }

  return segments;
}

/**
 * Masks fenced code blocks and inline backticks with spaces while preserving line structure.
 */
export function stripCodeSpans(text: string): string {
  return splitCodeSpans(text)
    .map((seg) => (seg.isCode ? seg.text.replace(/[^\n]/g, ' ') : seg.text))
    .join('');
}

function buildMentionRegex(names: string[]): RegExp | null {
  const cleanNames = [...new Set(names.map((n) => n.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (cleanNames.length === 0) return null;
  const alternation = cleanNames.map(escapeRegExp).join('|');
  // Boundary-aware @Name matching outside identifiers/emails.
  return new RegExp(
    `(^|[\\s\\p{P}])@(${alternation})(?=$|[\\s\\p{P}:：,，.。!！?？;；、])`,
    'giu',
  );
}

/**
 * Detects @PeerBot mentions outside code blocks / inline backticks.
 */
export function extractPeerMentions(text: string, targets: PeerTarget[]): PeerMentionResult {
  const plainText = stripCodeSpans(text);
  const matchedIds: BotId[] = [];
  let cleanedText = text;

  for (const target of targets) {
    const regex = buildMentionRegex(target.names);
    if (!regex) continue;

    if (regex.test(plainText)) {
      matchedIds.push(target.id);
      cleanedText = splitCodeSpans(cleanedText)
        .map((seg) => {
          if (seg.isCode) return seg.text;
          return seg.text.replace(regex, '$1');
        })
        .join('');
    }
  }

  return {
    targets: matchedIds,
    cleanedText: cleanedText.replace(/[ \t]{2,}/g, ' ').trim(),
  };
}

/**
 * Converts @BotName mentions outside code spans into Feishu plain-text <at user_id="...">Display</at> tags.
 */
export function formatFeishuAtMentions(text: string, replacements: AtReplacement[]): string {
  const segments = splitCodeSpans(text);
  return segments
    .map((seg) => {
      if (seg.isCode) return seg.text;
      let out = seg.text;
      for (const item of replacements) {
        if (!item.openId) continue;
        const regex = buildMentionRegex(item.names);
        if (!regex) continue;
        out = out.replace(regex, `$1<at user_id="${item.openId}">${item.displayName}</at>`);
      }
      return out;
    })
    .join('');
}

/**
 * Converts @BotName mentions outside code spans into Feishu Card 2.0 <at id="..."></at> tags.
 */
export function formatFeishuCardAtMentions(text: string, replacements: AtReplacement[]): string {
  const segments = splitCodeSpans(text);
  return segments
    .map((seg) => {
      if (seg.isCode) return seg.text;
      let out = seg.text;
      for (const item of replacements) {
        if (!item.openId) continue;
        const regex = buildMentionRegex(item.names);
        if (!regex) continue;
        out = out.replace(regex, `$1<at id="${item.openId}"></at>`);
      }
      return out;
    })
    .join('');
}

/**
 * Converts @BotName mentions outside code spans into Telegram @username (or @DisplayName) mentions.
 */
export function formatTelegramAtMentions(text: string, replacements: AtReplacement[]): string {
  const segments = splitCodeSpans(text);
  return segments
    .map((seg) => {
      if (seg.isCode) return seg.text;
      let out = seg.text;
      for (const item of replacements) {
        const handle = item.username?.replace(/^@+/, '') || item.displayName;
        if (!handle) continue;
        const regex = buildMentionRegex(item.names);
        if (!regex) continue;
        out = out.replace(regex, `$1@${handle}`);
      }
      return out;
    })
    .join('');
}

/**
 * Extracts [SEND_FILE:/path/to/file] and [SEND_IMAGE:/path/to/img] directives outside code spans.
 */
export function extractFileDirectives(text: string): ExtractedFilesResult {
  const files: FileDirective[] = [];
  const seen = new Set<string>();
  const directiveRegex = /\[(SEND_FILE|SEND_IMAGE)\s*:\s*([^\]\n]+)\]/gi;

  const cleanedSegments = splitCodeSpans(text).map((seg) => {
    if (seg.isCode) return seg.text;
    return seg.text.replace(directiveRegex, (_full, kindRaw: string, pathRaw: string) => {
      const cleanedPath = pathRaw.trim().replace(/^["']|["']$/g, '').trim();
      if (cleanedPath) {
        const kind: 'auto' | 'image' = kindRaw.toUpperCase() === 'SEND_IMAGE' ? 'image' : 'auto';
        const key = `${kind}:${cleanedPath}`;
        if (!seen.has(key)) {
          seen.add(key);
          files.push({ path: cleanedPath, kind });
        }
      }
      return '';
    });
  });

  const cleanedText = cleanedSegments
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { files, cleanedText };
}

/**
 * Validates that a local path is safe and eligible to upload to Feishu (<= 30 MB, non-sensitive).
 */
export function validateSendableFilePath(
  rawPath: string,
  extraBlockedPatterns: string[] = [],
): FileValidationResult {
  let candidate = rawPath.trim().replace(/^["']|["']$/g, '').trim();
  if (!candidate) {
    return { ok: false, reason: '文件路径为空' };
  }
  if (candidate.startsWith('~/')) {
    candidate = path.join(os.homedir(), candidate.slice(2));
  }
  const resolvedPath = path.resolve(candidate);
  const normalizedSlash = resolvedPath.replace(/\\/g, '/');
  const normalizedLower = normalizedSlash.toLowerCase();
  const baseName = path.basename(resolvedPath).toLowerCase();

  const blockedPatterns = [
    /(^|\/)\.env($|\.)/i,
    /clientsecret/i,
    /(^|\/)\.ssh(\/|$)/i,
    /(^|\/)\.gnupg(\/|$)/i,
    /(^|\/)\.aws(\/|$)/i,
    /(^|\/)\.npmrc$/i,
    /(^|\/)\.pypirc$/i,
    /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
    /\.openclaw\/openclaw\.json$/i,
    /\.hermes\/\.env$/i,
  ];
  const matchesExtra = extraBlockedPatterns.some((rawPattern) => {
    const pattern = rawPattern.trim();
    if (!pattern) return false;
    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
      const lastSlash = pattern.lastIndexOf('/');
      const body = pattern.slice(1, lastSlash);
      const flags = pattern.slice(lastSlash + 1) || 'i';
      try {
        return new RegExp(body, flags).test(normalizedSlash);
      } catch {
        // Fall through to substring check on invalid regex syntax.
      }
    }
    return normalizedLower.includes(pattern.replace(/\\/g, '/').toLowerCase());
  });

  if (
    blockedPatterns.some((re) => re.test(normalizedSlash)) ||
    matchesExtra ||
    baseName === '.env' ||
    baseName.startsWith('.env.')
  ) {
    return { ok: false, reason: `安全策略拦截：禁止外发敏感文件 (${path.basename(resolvedPath)})` };
  }

  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, reason: `文件不存在：${resolvedPath}` };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    return { ok: false, reason: `无法读取文件信息：${err instanceof Error ? err.message : String(err)}` };
  }

  if (!stat.isFile()) {
    return { ok: false, reason: `路径不是普通文件：${resolvedPath}` };
  }
  if (stat.size <= 0) {
    return { ok: false, reason: `空文件无法上传到飞书：${path.basename(resolvedPath)}` };
  }
  if (stat.size > MAX_FEISHU_FILE_BYTES) {
    const mb = (stat.size / (1024 * 1024)).toFixed(1);
    return { ok: false, reason: `文件超过飞书 30MB 上限（当前 ${mb}MB）：${path.basename(resolvedPath)}` };
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  return {
    ok: true,
    resolvedPath,
    size: stat.size,
    isImage: IMAGE_EXTENSIONS.has(ext),
  };
}

function getUnclosedFenceHeader(chunk: string): string | null {
  let openHeader: string | null = null;
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      if (openHeader === null) {
        openHeader = trimmed;
      } else {
        openHeader = null;
      }
    }
  }
  return openHeader;
}

/**
 * Splits long replies into chunks under maxChars, preferring newline boundaries
 * and closing/re-opening any fenced code block split mid-way.
 */
export function chunkMessage(text: string, maxChars = 9000): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxChars) {
    const budget = Math.max(200, maxChars - 16);
    const window = remaining.slice(0, budget);
    let splitAt = window.lastIndexOf('\n');
    if (splitAt < Math.floor(budget * 0.4)) {
      splitAt = window.lastIndexOf(' ');
    }
    if (splitAt < Math.floor(budget * 0.4)) {
      splitAt = budget;
    }
    let piece = remaining.slice(0, splitAt).trimEnd();
    let rest = remaining.slice(splitAt).trimStart();

    const openFence = getUnclosedFenceHeader(piece);
    if (openFence !== null) {
      piece = `${piece}\n\`\`\``;
      rest = `${openFence}\n${rest}`;
    }

    chunks.push(piece);
    remaining = rest;
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Parses group/DM slash commands, stripping optional Telegram @bot_username suffix.
 */
export function parseSlashCommand(text: string): SlashCommand | null {
  const normalized = text.trim();
  if (!normalized.startsWith('/')) return null;

  const firstSpace = normalized.search(/\s/);
  const rawCmd = (firstSpace === -1 ? normalized : normalized.slice(0, firstSpace)).toLowerCase();
  const cmd = rawCmd.replace(/@[a-z0-9_]+$/i, '');
  const arg = firstSpace === -1 ? '' : normalized.slice(firstSpace + 1).trim();

  switch (cmd) {
    case '/help':
      return { kind: 'help' };
    case '/status':
      return { kind: 'status' };
    case '/projects':
      return { kind: 'projects' };
    case '/cwd':
      return { kind: 'cwd', arg: arg || undefined };
    case '/reset':
      return { kind: 'reset' };
    case '/stop':
      return { kind: 'stop' };
    default:
      return null;
  }
}

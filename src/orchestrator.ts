import fs from 'node:fs';
import path from 'node:path';
import type {
  BotMessenger,
  ChannelKind,
  IncomingMessage,
  MarkdownCardOptions,
  SendLocalFileResult,
  SendMarkdownCardOptions,
} from './channels/types.js';
import type { AppConfig, BotId, ProgressStyle } from './config.js';
import {
  chunkMessage,
  extractAtUserDirectives,
  extractFileDirectives,
  extractPeerMentions,
  formatFeishuCardAtMentions,
  parseSlashCommand,
  prependFeishuMentions,
  stripCodeSpans,
  type AtReplacement,
  type PeerTarget,
} from './mentions.js';
import {
  APPEND_ONLY_INITIAL_PROGRESS,
  AppendOnlyProgressLog,
  describeFriendlyAction,
  formatElapsedDuration,
  renderFriendlyErrorCard,
  renderFriendlyProgressBody,
} from './progress.js';
import { extractRoleDirective, formatRoleCardTitle, logStarshipRole, ROLES, type RoleCode } from './roles.js';
import type { BridgeScheduler, ScheduledTurn } from './scheduler.js';
import { AgyRunAbortedError, AgyRunner, type AgyRunInput, type AgyRunResult } from './runners/agy-runner.js';
import { buildCodexSessionName, CodexRunner, type CodexRunInput, type CodexRunResult } from './runners/codex-runner.js';
import type { ProgressStep, RunnerProgress } from './runners/process-utils.js';
import { listCodexProjectRoots, type RecentMessage, StateStore } from './state.js';
import { archiveUserUtterance } from './user-utterance-archive.js';

export type { BotMessenger, MarkdownCardOptions, SendLocalFileResult, SendMarkdownCardOptions };

export interface AgyRunnerLike {
  run(input: AgyRunInput): Promise<AgyRunResult>;
}

export interface CodexRunnerLike {
  run(input: CodexRunInput): Promise<CodexRunResult>;
  closeSession(cwd: string, sessionName: string): Promise<void>;
}

export interface OrchestratorDeps {
  config: AppConfig;
  stateStore: StateStore;
  scheduler?: BridgeScheduler;
  agyBot: BotMessenger;
  codexBot: BotMessenger;
  agyRunner?: AgyRunnerLike;
  codexRunner?: CodexRunnerLike;
  listProjects?: () => Promise<string[]>;
  dedupTtlMs?: number;
  staleControlMaxAgeMs?: number;
  maxConcurrentRuns?: number;
  progressPatchIntervalMs?: number;
  maxProgressPatches?: number;
  maxProgressCards?: number;
  longTaskCardIntervalMs?: number;
  maxLongTaskCards?: number;
  finalNewMessageAfterSec?: number;
  singleBotMode?: boolean;
  defaultBotId?: BotId;
  disableRelay?: boolean;
}

export interface ParallelDispatchInput {
  chatType: 'p2p' | 'group';
  senderRole: 'user' | BotId;
  prompt: string;
  activeSenderKey?: string;
  incomingSenderKey?: string;
  sameSenderAutoParallel?: boolean;
  recentMessages?: readonly RecentMessage[];
  activePrompt?: string;
  elapsedMs?: number;
}

export interface ParallelDispatchDecision {
  parallel: boolean;
  reason?: 'different-sender' | 'explicit-new-topic' | 'independent-prompt';
}

const MEDIA_OR_URL = /https?:\/\/\S+|\[(?:飞书|钉钉|企业微信|企微|微信|Telegram)?(?:图片|视频|语音|文件|附件)(?:\]|下载失败)/i;
const MATERIAL_REFERENCE = /文件|图片|材料|资料|附件|链接|宣传册|方案|文档|截图|视频|语音|PDF/i;
const TOPIC_STOP_WORDS = new Set([
  '帮我', '请帮', '请你', '一下', '一个', '需要', '任务', '处理', '进行', '分析', '整理', '输出', '给我', '然后', '可以', '列出', '分别', '给出', '并且',
  'the', 'and', 'for', 'with', 'please', 'this', 'that', 'from', 'to', 'of', 'in', 'on', 'is', 'it', 'an', 'as',
]);

function topicTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/(?=(\p{Script=Han}{2}))|[a-z][a-z0-9]+/gu)) {
    const token = match[1] ?? match[0];
    if (!TOPIC_STOP_WORDS.has(token)) tokens.add(token);
  }
  return tokens;
}

export function shouldDispatchParallelWorker(input: ParallelDispatchInput): ParallelDispatchDecision {
  const { chatType, senderRole, prompt, activeSenderKey, incomingSenderKey } = input;
  if (senderRole !== 'user') return { parallel: false };
  if (chatType === 'group' && activeSenderKey && incomingSenderKey && activeSenderKey !== incomingSenderKey) {
    return { parallel: true, reason: 'different-sender' };
  }

  const text = prompt.trim();
  if (activeSenderKey && incomingSenderKey && activeSenderKey !== incomingSenderKey) return { parallel: false };
  if (/^(?:另开一个|新开一个|新开会话|并行处理|并行跑|另一件事|换个话题|无关上一个|独立任务|\/parallel(?:\s|$))/i.test(text)) {
    return { parallel: true, reason: 'explicit-new-topic' };
  }
  if (!input.sameSenderAutoParallel) return { parallel: false };

  const { activePrompt = '', elapsedMs = 0, recentMessages = [] } = input;
  if (elapsedMs <= 20_000 || text.length < 35) return { parallel: false };
  if (
    (MEDIA_OR_URL.test(text) && (elapsedMs <= 30_000 || MATERIAL_REFERENCE.test(activePrompt))) ||
    (MEDIA_OR_URL.test(activePrompt) && (elapsedMs <= 30_000 || MATERIAL_REFERENCE.test(text)))
  ) return { parallel: false };
  if (
    /^(?:继续|好的|好|行|嗯|ok|yes|no|可以|做吧|开工|确认|同意|开始|重试|再试一次|选\s*[A-Za-z0-9一二三四五]|[A-Da-d1-4]|最[直干简]|都需要|都要|都要做|全部|算了|取消|停|等等)[。！!？?\s]*$/i.test(text) ||
    /(?:接着|继续|刚才|刚刚|上面那个|上面的|上一条|上图|这张图|这个图|原图|前面那个|再改|顺手|顺便|还要|补充|再加|突出|重点|用图片|发出来|发群里|这个|这几个|这些|那些|是不是|大屏|这份|那份|它|国外|同类|还有|同时|一并|顺带|为什么|怎么|能不能|可以吗|修改|改一下|换一下|加上|改成|去掉|换成|啥进度|好了吗|做完了吗|完事了吗)/.test(text)
  ) {
    return { parallel: false };
  }
  const previous = topicTokens([activePrompt, ...recentMessages.map((message) => message.text)].join('\n'));
  for (const token of topicTokens(text)) {
    if (previous.has(token)) return { parallel: false };
  }
  return { parallel: true, reason: 'independent-prompt' };
}

interface QueuedTurn extends BotTurnParams {
  queuedAt: number;
  finishScheduled?: (messageId?: string) => void;
  // A short instruction like “做一张图” inherits the topic for matching, never for re-execution.
  parentPrompt?: string;
}

interface ActiveTurnHandle extends QueuedTurn {
  bot: BotMessenger;
  abortReason?: 'user-stop' | 'merge-restart' | 'shutdown';
  hasSubstantiveProgress: boolean;
  progressMsgId?: string;
  startedAt: number;
  promptExcerpt: string;
  statusLine: string;
  lastToolEvent?: string;
  focusText?: string;
  activeStep?: string;
  controller: AbortController;
}

interface BotTurnParams {
  targetBot: BotId;
  sessionKey: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  orgCorpId?: string;
  prompt: string;
  senderName: string;
  senderUserId?: string;
  senderOpenId?: string;
  senderKey?: string;
  inboundMentionUserIds?: string[];
  inboundMentions?: IncomingMessage['mentions'];
  defaultRoleCode?: RoleCode;
  defaultCardTitle?: string;
  turnSource?: 'chat' | 'cron';
  senderRole: 'user' | BotId;
  replyToMessageId?: string;
  replyParentId?: string;
  replyRootId?: string;
  queueKeyOverride?: string;
  ephemeralSession?: boolean;
  overrideAgyConversationId?: string;
  overrideCodexSessionKey?: string;
  overrideCodexEpoch?: number;
  hopCount: number;
}

function sameUser(a: BotTurnParams, b: BotTurnParams): boolean {
  return a.senderRole === 'user' && b.senderRole === 'user' &&
    (a.senderKey && b.senderKey ? a.senderKey === b.senderKey : a.chatType === 'p2p');
}

function mergeSupplement(turn: BotTurnParams, incoming: BotTurnParams, early = false): void {
  const label = early ? '以下是用户在任务刚启动时连续发来的同一件事的补充要求，请合并一并处理' : '用户追加补充';
  turn.prompt += `\n\n[${label}]\n${incoming.prompt}`;
  turn.inboundMentionUserIds = [...new Set([...(turn.inboundMentionUserIds ?? []), ...(incoming.inboundMentionUserIds ?? [])])];
  turn.inboundMentions = [...(turn.inboundMentions ?? []), ...(incoming.inboundMentions ?? [])];
  turn.replyToMessageId = incoming.replyToMessageId ?? turn.replyToMessageId;
  turn.senderOpenId = incoming.senderOpenId ?? turn.senderOpenId;
}

const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000;
const SLASH_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PROGRESS_PATCH_INTERVAL_MS = 5000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_STREAM_PREVIEW_CHARS = 6000;

export class Orchestrator {
  private readonly config: AppConfig;
  private readonly channel: ChannelKind;
  private readonly singleBotMode: boolean;
  private readonly defaultBotId: BotId;
  private readonly disableRelay: boolean;
  private readonly scheduler?: BridgeScheduler;
  private readonly stateStore: StateStore;
  private readonly bots: Record<BotId, BotMessenger>;
  private readonly agyRunner: AgyRunnerLike;
  private readonly codexRunner: CodexRunnerLike;
  private readonly listProjects: () => Promise<string[]>;
  private readonly dedupTtlMs: number;
  private readonly staleControlMaxAgeMs: number;
  private readonly maxConcurrentRuns: number;
  private readonly progressPatchIntervalMs: number;
  private readonly progressStyle: ProgressStyle;
  private readonly maxProgressPatches: number;
  private readonly maxProgressCards: number;
  private readonly longTaskCardIntervalMs: number;
  private readonly maxLongTaskCards: number;
  private readonly finalNewMessageAfterSec: number;

  private readonly seenMessageIds = new Map<string, number>();
  // The head is the running turn. Restarting it never changes the queue length.
  private readonly queues = new Map<string, QueuedTurn[]>();
  private parallelWorkerSeq = 0;
  private readonly activeTurns = new Map<string, ActiveTurnHandle>();
  private shuttingDown = false;

  constructor(deps: OrchestratorDeps) {
    this.config = deps.config;
    this.progressStyle = this.config.progressStyle ?? 'friendly';
    this.channel = deps.agyBot.channel ?? deps.codexBot.channel ?? 'feishu';
    this.singleBotMode = Boolean(deps.singleBotMode);
    this.defaultBotId = deps.defaultBotId ?? 'agy';
    this.disableRelay = deps.disableRelay ?? false;
    this.stateStore = deps.stateStore;
    this.bots = {
      agy: deps.agyBot,
      codex: deps.codexBot,
    };
    this.scheduler = deps.scheduler;
    this.scheduler?.register(this.channel, this.bots, this);
    this.agyRunner = deps.agyRunner ?? new AgyRunner(deps.config);
    this.codexRunner = deps.codexRunner ?? new CodexRunner(deps.config);
    this.listProjects = deps.listProjects ?? listCodexProjectRoots;
    this.dedupTtlMs = deps.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
    this.staleControlMaxAgeMs = deps.staleControlMaxAgeMs ?? 120_000;
    this.maxConcurrentRuns = deps.maxConcurrentRuns ?? deps.config.maxConcurrentRuns ?? 3;
    this.progressPatchIntervalMs =
      deps.progressPatchIntervalMs ?? DEFAULT_PROGRESS_PATCH_INTERVAL_MS;
    this.maxProgressPatches =
      deps.maxProgressPatches ?? (this.channel === 'telegram' ? 30 : 15);
    this.maxProgressCards =
      deps.maxProgressCards ?? (this.channel === 'telegram' ? 3 : 5);
    this.longTaskCardIntervalMs = deps.longTaskCardIntervalMs !== undefined
      ? Math.max(0, deps.longTaskCardIntervalMs)
      : (this.channel === 'feishu' && this.maxProgressCards > 1 ? (this.config.feishuLongTaskCardIntervalSec ?? 300) * 1000 : 0);
    this.maxLongTaskCards = deps.maxLongTaskCards ?? 24;
    this.finalNewMessageAfterSec =
      deps.finalNewMessageAfterSec ?? (this.channel === 'telegram' ? 0 : 15);
  }

  getSessionKey(msg: Pick<IncomingMessage, 'channel' | 'chatId' | 'rootId' | 'threadId'>): string {
    const channel = msg.channel ?? this.channel;
    if (channel === 'wecom') return `wc:${msg.chatId}`;
    const prefix = { feishu: '', telegram: 'tg:', dingtalk: 'dt:', weixin: 'wx:' }[channel];
    const base = prefix + msg.chatId;
    if (this.config.sessionScope === 'thread') {
      const thread = msg.threadId || msg.rootId;
      if (thread) {
        return `${base}::${thread}`;
      }
    }
    return base;
  }

  private markAndCheckDuplicate(key: string): boolean {
    const now = Date.now();
    for (const [id, expiresAt] of this.seenMessageIds.entries()) {
      if (expiresAt <= now) {
        this.seenMessageIds.delete(id);
      }
    }
    const existing = this.seenMessageIds.get(key);
    if (existing && existing > now) {
      return true;
    }
    const ttlMs = key.startsWith('slash:') ? Math.max(SLASH_DEDUP_TTL_MS, this.dedupTtlMs) : this.dedupTtlMs;
    this.seenMessageIds.set(key, now + ttlMs);
    return false;
  }

  private markSentMessageIds(ids: string[]): void {
    const expiresAt = Date.now() + this.dedupTtlMs;
    for (const id of ids) {
      if (id) {
        this.seenMessageIds.set(`msg:${id}`, expiresAt);
      }
    }
  }

  private isAllowed(msg: IncomingMessage): boolean {
    if (this.channel === 'dingtalk') {
      const dt = this.config.dingtalk;
      if (!dt) return false;
      const userId = msg.senderUserId ?? msg.senderUnionId ?? msg.senderOpenId ?? '';
      return (dt.allowedChatIds.size === 0 || dt.allowedChatIds.has(msg.chatId)) &&
        (dt.allowedUserIds.size === 0 || dt.allowedUserIds.has(userId));
    }
    if (this.channel === 'weixin') {
      const wx = this.config.weixin;
      if (!wx) return false;
      const userId = msg.senderUserId ?? msg.senderOpenId ?? msg.chatId;
      return wx.allowedUserIds.size === 0 || wx.allowedUserIds.has(userId);
    }
    if (this.channel === 'wecom') {
      const wc = this.config.wecom;
      if (!wc) return false;
      const userId = msg.senderUserId ?? msg.senderOpenId ?? '';
      return (wc.allowedChatIds.size === 0 || wc.allowedChatIds.has(msg.chatId)) &&
        (wc.allowedUserIds.size === 0 || wc.allowedUserIds.has(userId));
    }
    if (this.channel === 'telegram') {
      const tg = this.config.telegram;
      if (!tg) return false;
      if (tg.allowedChatIds.size > 0 && !tg.allowedChatIds.has(msg.chatId)) {
        return false;
      }
      if (msg.senderType === 'user' && tg.allowedUserIds.size > 0) {
        const uid = msg.senderUserId ?? msg.senderOpenId;
        if (!uid || !tg.allowedUserIds.has(uid)) {
          return false;
        }
      }
      return true;
    }

    if (this.config.allowedChatIds.size > 0 && !this.config.allowedChatIds.has(msg.chatId)) {
      return false;
    }
    if (msg.senderType === 'user' && this.config.allowedUserUnionIds.size > 0) {
      if (!msg.senderUnionId || !this.config.allowedUserUnionIds.has(msg.senderUnionId)) {
        return false;
      }
    }
    return true;
  }

  private getPeerNames(botId: BotId): string[] {
    const bot = this.bots[botId];
    const botKey = botId === 'agy' ? 'agyBot' : 'codexBot';
    const configuredName = this.channel === 'dingtalk' || this.channel === 'weixin' || this.channel === 'wecom'
      ? this.config[this.channel]?.[botId === 'agy' ? 'agyBotName' : 'codexBotName']
      : this.channel === 'feishu'
        ? this.config[botKey].name
        : this.config[this.channel]?.[botKey].name;
    const aliases = botId === 'agy' ? ['Antigravity', 'agy'] : ['Codex', 'codex'];
    return [
      ...new Set(
        [configuredName, bot.displayName, bot.username, ...aliases].filter(
          (v): v is string => Boolean(v),
        ),
      ),
    ];
  }

  private getAtReplacements(): AtReplacement[] {
    const items: AtReplacement[] = [];
    for (const botId of ['agy', 'codex'] as const) {
      const bot = this.bots[botId];
      if (bot.openId || bot.username || this.channel === 'dingtalk' || this.channel === 'weixin' || this.channel === 'wecom') {
        items.push({
          names: this.getPeerNames(botId),
          openId: bot.openId,
          username: bot.username,
          displayName: bot.displayName,
        });
      }
    }
    return items;
  }

  async handleIncomingMessage(msg: IncomingMessage): Promise<void> {
    if (this.shuttingDown || !this.isAllowed(msg)) {
      return;
    }

    if (msg.senderType !== 'user') {
      return;
    }

    if (
      msg.senderOpenId &&
      (msg.senderOpenId === this.bots.agy.openId || msg.senderOpenId === this.bots.codex.openId)
    ) {
      return;
    }

    if (!msg.text.trim()) {
      return;
    }

    const sessionKey = this.getSessionKey(msg);
    let targetBot = this.singleBotMode ? this.defaultBotId : msg.botId;
    let prompt = msg.text;
    const text = msg.text.trim();
    const agentCommand = this.singleBotMode ? /^\/(codex|agy)(?:\s+([\s\S]*))?$/i.exec(text) : null;
    const agentMention = this.singleBotMode && !agentCommand
      ? (['codex', 'agy'] as const)
        .flatMap((id) => this.getPeerNames(id).map((name) => ({ id, name })))
        .sort((a, b) => b.name.length - a.name.length)
        .find(({ name }) => {
          const prefix = `@${name}`;
          return text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() &&
            (/\s/.test(text[prefix.length] ?? '') || text.length === prefix.length);
        })
      : undefined;

    if (agentCommand || agentMention) {
      targetBot = agentMention?.id ?? (agentCommand?.[1].toLowerCase() === 'agy' ? 'agy' : 'codex');
      prompt = (agentMention ? text.slice(agentMention.name.length + 1) : agentCommand?.[2] ?? '').trim();
      if (!prompt) {
        if (this.markAndCheckDuplicate(`msg:${msg.messageId}:${targetBot}`)) return;
        const usage = targetBot === 'codex'
          ? '用法：`/codex <任务内容>`，直接将任务交给 Codex 执行。'
          : '用法：`/agy <任务内容>`，将任务交给 Antigravity 执行。';
        this.markSentMessageIds(await this.bots[targetBot].sendMarkdownCard(msg.chatId, usage, {
          replyToMessageId: msg.messageId,
        }));
        return;
      }
    }

    // Handle slash commands once across both bots via shared message_id dedup.
    const slash = agentCommand || agentMention ? null : parseSlashCommand(msg.text);
    if (slash) {
      if (this.markAndCheckDuplicate(`slash:${msg.messageId}`)) {
        return;
      }
      if ((slash.kind === 'stop' || slash.kind === 'reset' || slash.kind === 'cron') && msg.createdAtMs !== undefined) {
        const ageMs = Date.now() - msg.createdAtMs;
        if (ageMs > this.staleControlMaxAgeMs) {
          console.warn(
            `${new Date().toISOString()} [Orchestrator] Ignored stale /${slash.kind} messageId=${msg.messageId} ageMs=${ageMs} chat=${msg.chatId}`,
          );
          return;
        }
      }
      await this.handleSlashCommand(msg, sessionKey, slash);
      return;
    }

    if (this.markAndCheckDuplicate(`msg:${msg.messageId}:${targetBot}`)) {
      return;
    }

    const addressed = msg.chatType === 'p2p' || msg.mentionedSelf || agentCommand || agentMention;
    const archive = this.config.userArchiveDir && addressed
      ? archiveUserUtterance(this.config, msg, () => this.markAndCheckDuplicate(`archive:${msg.messageId}`))
          .catch(err => console.warn('[UserArchive] Write failed:', err))
      : undefined;

    if (this.scheduler && !this.markAndCheckDuplicate(`ack:${msg.messageId}`)) {
      // A second Feishu bot may see the other bot's @name before the slash command.
      const commandText = text.replace(/^@\S+\s+/, '');
      if (!commandText.startsWith('/') && !agentCommand) {
        this.scheduler.acknowledgeUserActivity(msg.chatId, msg.senderOpenId, this.channel);
      }
    }

    const passiveSenderName =
      msg.senderDisplayName ||
      (msg.senderUnionId ? `用户(${msg.senderUnionId.slice(-6)})` : '用户');
    const activeSenderName = msg.senderDisplayName || '用户';

    if (msg.chatType === 'group' && !msg.mentionedSelf) {
      if (!this.markAndCheckDuplicate(`ctx:${msg.messageId}`)) {
        await this.stateStore.appendMessage(sessionKey, {
          senderName: passiveSenderName,
          senderRole: 'user',
          text: msg.text,
          timestamp: new Date().toISOString(),
        });
      }
      return archive;
    }

    // Snapshot before append so the incoming prompt cannot match itself.
    const recentMessages = this.config.sameSenderAutoParallel
      ? this.stateStore.getSession(sessionKey).recentMessages.slice()
      : undefined;
    if (!this.markAndCheckDuplicate(`ctx:${msg.messageId}`)) {
      await this.stateStore.appendMessage(sessionKey, {
        senderName: activeSenderName,
        senderRole: 'user',
        text: msg.text,
        timestamp: new Date().toISOString(),
      });
    }

    const senderKey = msg.senderUserId || msg.senderUnionId || msg.senderOpenId || msg.senderDisplayName || undefined;
    this.enqueueBotTurn({
      targetBot,
      sessionKey,
      chatId: msg.chatId,
      chatType: msg.chatType,
      orgCorpId: msg.orgCorpId,
      prompt,
      senderName: activeSenderName,
      senderUserId: msg.senderUserId,
      senderOpenId: msg.senderOpenId,
      senderKey,
      inboundMentions: msg.mentions.filter(m => m.openId && m.openId !== this.bots.agy.openId && m.openId !== this.bots.codex.openId),
      inboundMentionUserIds: msg.mentions.map((m) => m.openId).filter((id): id is string => Boolean(id)),
      senderRole: 'user',
      replyToMessageId: msg.messageId,
      replyParentId: msg.parentId,
      replyRootId: msg.rootId,
      hopCount: 0,
    }, recentMessages);
    return archive;
  }

  private async handleSlashCommand(
    msg: IncomingMessage,
    sessionKey: string,
    command: NonNullable<ReturnType<typeof parseSlashCommand>>,
  ): Promise<void> {
    // A WeCom reply must use the physical connection that received the callback.
    const responder = this.channel === 'wecom' && !this.singleBotMode
      ? this.bots[msg.botId]
      : this.bots[this.defaultBotId];
    const session = this.stateStore.getSession(sessionKey);

    switch (command.kind) {
      case 'cron': {
        let text: string;
        let template: MarkdownCardOptions['template'] = 'blue';
        try {
          if (!this.scheduler) throw new Error('当前未启用定时督办');
          text = await this.scheduler.command(msg.chatId, this.channel, command.arg);
        } catch (err) {
          text = err instanceof Error ? err.message : '定时督办操作失败';
          template = 'orange';
        }
        this.markSentMessageIds(await responder.sendMarkdownCard(msg.chatId, text, {
          replyToMessageId: msg.messageId, title: '定时督办', template,
        }));
        return;
      }
      case 'help': {
        const text = [
          ...(this.singleBotMode ? [
            '**单机器人协作指令**',
            `- 直接发送任务，默认由 ${this.defaultBotId === 'agy' ? 'Antigravity' : 'Codex'} 处理`,
            `- 使用 \`/agy <任务>\` 或 \`@${this.bots.agy.displayName} <任务>\`，由 Antigravity 执行`,
            `- 使用 \`/codex <任务>\` 或 \`@${this.bots.codex.displayName} <任务>\`，由 Codex 执行`,
          ] : [
            `**双机器人协作指令**`,
            this.disableRelay
              ? `- \`@${this.bots.agy.displayName} <任务>\`：在群里直接调用 Antigravity`
              : `- \`@${this.bots.agy.displayName} <任务>\`：让 Antigravity 规划与执行，需要编码时它会在群里 \`@${this.bots.codex.displayName}\` 接力派发`,
            `- \`@${this.bots.codex.displayName} <任务>\`：直接让 Codex 在当前目录执行编程/分析任务`,
          ]),
          `- \`/status\`：查看当前群工作目录、会话 ID 与运行状态`,
          `- \`/cron list\` 查看定时督办（启用 ${this.scheduler?.activeCount(msg.chatId, this.channel) ?? 0} 条），\`/cron runs|pause|resume|run|del S1\` 查看记录、暂停、恢复、立即执行或取消`,
          `- \`/projects\`：列出 ChatGPT.app / Codex 已注册项目目录`,
          `- \`/cwd <目录或编号>\`：切换当前群的工作目录`,
          `- \`/reset\`：重置当前群的 Antigravity 与 Codex 会话上下文`,
          `- \`/stop\`：立即中断当前群正在执行的任务`,
        ].join('\n');
        const sent = await responder.sendMarkdownCard(msg.chatId, text, {
          replyToMessageId: msg.messageId,
          title: '🤖 协助指南',
          template: 'blue',
        });
        this.markSentMessageIds(sent);
        return;
      }

      case 'status': {
        const codexName = buildCodexSessionName(sessionKey, session.cwd, session.codexSessionEpoch);
        const botStatus = (botId: BotId, details: string) => {
          const activeTurns = [...this.activeTurns.values()].filter(
            (turn) => turn.sessionKey === sessionKey && turn.targetBot === botId,
          );
          const baseKey = `${botId}:${sessionKey}`;
          const pending = [...this.queues.entries()]
            .filter(([key]) => key === baseKey || key.startsWith(`${baseKey}:`))
            .reduce((sum, [, queue]) => sum + queue.length, 0);
          const badge = activeTurns.length === 0
            ? `⚪ 空闲（排队 ${pending}）`
            : activeTurns.length === 1
              ? `🟢 运行中（排队 ${pending}）`
              : `🟢 并行运行中（${activeTurns.length} 个任务，排队 ${pending}）`;
          return [
            `- **${this.bots[botId].displayName}**：${badge}`,
            details,
            ...activeTurns.map((turn) => this.formatTurnSummary(turn)),
          ].join(' | ');
        };
        const codexModelLabel = `${this.config.codexModel ?? 'default'}[${this.config.codexReasoningEffort ?? 'default'}]`;
        const text = [
          `- **定时督办**：启用 ${this.scheduler?.activeCount(msg.chatId, this.channel) ?? 0} 条，使用 \`/cron\` 查看`,
          `- **工作目录 (cwd)**：\`${session.cwd}\``,
          `- **会话粒度**：\`${this.config.sessionScope}\` (\`${sessionKey}\`)`,
          botStatus('agy', `model: \`${this.config.agyModel ?? 'default'}\` | conversation: \`${session.agyConversationId ?? '未开始'}\``),
          botStatus('codex', `model: \`${codexModelLabel}\` | session: \`${codexName}\``),
          `- **机器人接力上限**：${this.config.maxBotHops} 轮`,
        ].join('\n');
        const sent = await responder.sendMarkdownCard(msg.chatId, text, {
          replyToMessageId: msg.messageId,
          title: '📊 当前协作状态',
          template: 'wathet',
        });
        this.markSentMessageIds(sent);
        return;
      }

      case 'projects': {
        const roots = await this.listProjects();
        if (roots.length === 0) {
          const sent = await responder.sendMarkdownCard(
            msg.chatId,
            `未在 \`~/.codex/state_5.sqlite\` 找到已注册项目；你也可以直接用 \`/cwd /绝对路径\` 切换目录。`,
            { replyToMessageId: msg.messageId, title: '📁 已注册项目', template: 'grey' },
          );
          this.markSentMessageIds(sent);
          return;
        }
        const list = roots
          .map((p, i) => `${i + 1}. \`${p}\`${p === session.cwd ? ' **(当前)**' : ''}`)
          .join('\n');
        const sent = await responder.sendMarkdownCard(
          msg.chatId,
          `发送 \`/cwd 编号\` 或 \`/cwd 路径\` 切换：\n\n${list}`,
          { replyToMessageId: msg.messageId, title: '📁 已注册项目目录', template: 'blue' },
        );
        this.markSentMessageIds(sent);
        return;
      }

      case 'cwd': {
        if (!command.arg) {
          const sent = await responder.sendMarkdownCard(
            msg.chatId,
            `当前工作目录：\`${session.cwd}\`\n\n用法：\`/cwd /绝对路径\` 或先发 \`/projects\` 再发 \`/cwd 编号\``,
            { replyToMessageId: msg.messageId },
          );
          this.markSentMessageIds(sent);
          return;
        }

        let targetPath = command.arg;
        if (/^\d+$/.test(command.arg)) {
          const idx = Number.parseInt(command.arg, 10) - 1;
          const roots = await this.listProjects();
          if (idx < 0 || idx >= roots.length) {
            const sent = await responder.sendMarkdownCard(
              msg.chatId,
              `编号 ${command.arg} 超出范围（共 ${roots.length} 个项目）。请发 \`/projects\` 查看。`,
              { replyToMessageId: msg.messageId, template: 'orange' },
            );
            this.markSentMessageIds(sent);
            return;
          }
          targetPath = roots[idx];
        } else if (targetPath.startsWith('~/')) {
          targetPath = path.join(process.env.HOME || '', targetPath.slice(2));
        }

        const resolved = path.resolve(targetPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          const sent = await responder.sendMarkdownCard(
            msg.chatId,
            `目录不存在或不可访问：\`${resolved}\``,
            { replyToMessageId: msg.messageId, template: 'red' },
          );
          this.markSentMessageIds(sent);
          return;
        }

        const prevCwd = session.cwd;
        const prevCodexSession = buildCodexSessionName(sessionKey, prevCwd, session.codexSessionEpoch);
        await this.codexRunner.closeSession(prevCwd, prevCodexSession);
        await this.stateStore.setCwd(sessionKey, resolved);

        const sent = await responder.sendMarkdownCard(
          msg.chatId,
          `✅ 已将工作目录切换为：\`${resolved}\`（Codex 将在该目录下新建会话）`,
          { replyToMessageId: msg.messageId, template: 'green' },
        );
        this.markSentMessageIds(sent);
        return;
      }

      case 'reset': {
        for (const [key, queue] of this.queues) {
          if (queue[0].sessionKey !== sessionKey) continue;
          for (const pending of queue.splice(1)) pending.finishScheduled?.();
          const turn = this.activeTurns.get(key);
          if (turn) {
            turn.abortReason = 'user-stop';
            turn.controller.abort();
          }
        }
        const prevCodexSession = buildCodexSessionName(
          sessionKey,
          session.cwd,
          session.codexSessionEpoch,
        );
        await this.stateStore.resetSession(sessionKey);
        await this.codexRunner.closeSession(session.cwd, prevCodexSession);
        const sent = await responder.sendMarkdownCard(
          msg.chatId,
          `🔄 已重置当前会话的 Antigravity 与 Codex 上下文（工作目录保持为 \`${session.cwd}\`）。`,
          { replyToMessageId: msg.messageId },
        );
        this.markSentMessageIds(sent);
        return;
      }

      case 'stop': {
        let stoppedCount = 0;
        for (const turn of this.activeTurns.values()) {
          if (turn.sessionKey === sessionKey) {
            turn.abortReason = 'user-stop';
            turn.controller.abort();
            stoppedCount += 1;
          }
        }
        console.log(
          `${new Date().toISOString()} [Orchestrator] /stop messageId=${msg.messageId} chatId=${msg.chatId} createdAtMs=${msg.createdAtMs ?? '-'} stoppedCount=${stoppedCount}`,
        );
        const sent = await responder.sendMarkdownCard(
          msg.chatId,
          stoppedCount > 0
            ? `⏹️ 已发送中断信号（共停止 ${stoppedCount} 个运行中的任务）。`
            : `当前群没有正在运行的任务。`,
          { replyToMessageId: msg.messageId },
        );
        this.markSentMessageIds(sent);
        return;
      }
    }
  }

  private formatTurnSummary(turn: ActiveTurnHandle): string {
    const elapsedSec = Math.max(1, Math.round((Date.now() - turn.startedAt) / 1000));
    const parts = [`已用时 ${formatElapsedDuration(elapsedSec)}`];
    if (turn.promptExcerpt) {
      parts.push(`「${turn.promptExcerpt}」`);
    }
    if (turn.statusLine) {
      parts.push(turn.statusLine);
    }
    if (this.progressStyle === 'friendly') {
      const action = turn.focusText || turn.activeStep || (turn.lastToolEvent ? describeFriendlyAction(turn.lastToolEvent) : undefined);
      if (action) parts.push(action);
    } else if (turn.lastToolEvent) {
      parts.push(`最近工具 \`${turn.lastToolEvent}\``);
    }
    return parts.join(' · ');
  }

  private withFeishuGroupSenderMention(
    markdown: string,
    params: Pick<BotTurnParams, 'chatType' | 'senderRole' | 'senderOpenId'>,
  ): string {
    if (this.channel !== 'feishu' || params.chatType !== 'group' || params.senderRole !== 'user') return markdown;
    const openId = params.senderOpenId?.trim();
    if (!openId) return markdown;
    const openingTag = `<at id="${openId}">`;
    return stripCodeSpans(markdown).includes(openingTag) ? markdown : `${openingTag}</at>\n${markdown}`;
  }

  private sendQueueNotice(params: BotTurnParams, text: string): void {
    const body = this.withFeishuGroupSenderMention(text, params);
    void this.bots[params.targetBot]
      .sendMarkdownCard(params.chatId, body, { replyToMessageId: params.replyToMessageId, template: 'grey' })
      .then((ids) => this.markSentMessageIds(ids))
      .catch(() => undefined);
  }

  private enqueueBotTurn(params: BotTurnParams, recentMessages?: readonly RecentMessage[]): void {
    const baseQueueKey = `${params.targetBot}:${params.sessionKey}`;
    const quotedRoute = this.stateStore.getMessageRoute(params.replyParentId)
      ?? this.stateStore.getMessageRoute(params.replyRootId);
    if (quotedRoute && quotedRoute.sessionKey === params.sessionKey && quotedRoute.targetBot === params.targetBot) {
      const session = this.stateStore.getSession(params.sessionKey);
      const isIsolatedAgy = Boolean(quotedRoute.agyConversationId && quotedRoute.agyConversationId !== session.agyConversationId);
      const isIsolatedCodex = Boolean(quotedRoute.codexSessionKey && quotedRoute.codexSessionKey !== params.sessionKey);
      if (isIsolatedAgy || isIsolatedCodex) {
        const routeId = quotedRoute.agyConversationId || quotedRoute.codexSessionKey;
        params.queueKeyOverride = `${baseQueueKey}:route:${routeId}`;
        params.ephemeralSession = true;
        params.overrideAgyConversationId = quotedRoute.agyConversationId;
        params.overrideCodexSessionKey = quotedRoute.codexSessionKey;
        params.overrideCodexEpoch = quotedRoute.codexEpoch ?? 1;
      }
    }

    const key = params.queueKeyOverride ?? baseQueueKey;
    const active = this.activeTurns.get(key);
    const queue = this.queues.get(key);
    const now = Date.now();
    const decide = (turn: QueuedTurn, startedAt: number) =>
      shouldDispatchParallelWorker({
        chatType: params.chatType,
        senderRole: params.senderRole,
        prompt: params.prompt,
        activeSenderKey: turn.senderKey,
        incomingSenderKey: params.senderKey,
        sameSenderAutoParallel: this.config.sameSenderAutoParallel,
        recentMessages,
        activePrompt: turn.parentPrompt ? turn.parentPrompt + '\n' + turn.prompt : turn.prompt,
        elapsedMs: now - startedAt,
      });

    // A follow-up may belong to a waiting sender even if a different user owns the head.
    if (queue) {
      for (let i = queue.length - 1; i > 0; i -= 1) {
        const waiting = queue[i];
        if (!sameUser(waiting, params)) continue;
        if (!decide(waiting, waiting.queuedAt).parallel) {
          mergeSupplement(waiting, params);
          waiting.queuedAt = now;
          this.sendQueueNotice(params, '📎 已将补充内容合并到排队中的同一任务，将一并处理（同一会话，不单开）');
          return;
        }
        break;
      }
    }

    let concurrencyLimitHit = false;
    let followUp = false;
    if (!params.queueKeyOverride && active) {
      const decision = decide(active, active.startedAt);
      if (decision.parallel) {
        if (this.queues.size < this.maxConcurrentRuns) {
          params.queueKeyOverride = `${baseQueueKey}:worker:${++this.parallelWorkerSeq}`;
          params.ephemeralSession = true;
        } else {
          concurrencyLimitHit = this.maxConcurrentRuns > 1;
        }
      } else if (sameUser(active, params) && (!active.abortReason || active.abortReason === 'merge-restart')) {
        const windowMs = (this.config.mergeInterruptWindowSec ?? 15) * 1000;
        if (windowMs > 0 && now - active.startedAt <= windowMs && !active.hasSubstantiveProgress) {
          mergeSupplement(active, params, true);
          active.abortReason = 'merge-restart';
          active.controller.abort();
          return;
        }
        followUp = true;
      }
    }

    const effectiveQueueKey = params.queueKeyOverride ?? baseQueueKey;
    const pending = this.queues.get(effectiveQueueKey) ?? [];
    const ahead = pending.length;
    pending.push({ ...params, queuedAt: now, parentPrompt: followUp ? active?.prompt : undefined });
    if (ahead > 0) {
      if (followUp) {
        this.sendQueueNotice(params, '📎 已合并接入当前同一会话（不会新开会话），当前步骤完成后立即一并处理');
        return;
      }
      const aheadSummary = ahead === 1
        ? '前面有 **1 个任务正在处理**'
        : `前面还有 **${ahead}** 个任务（1 个处理中，${ahead - 1} 个排队中）`;
      const limitNotice = concurrencyLimitHit ? `已达并行上限 ${this.maxConcurrentRuns}，` : '';
      const queueLines = [
        `⏳ 已收到，${limitNotice}${aheadSummary}，已为你排队（发送 \`/stop\` 可取消当前任务）。`,
      ];
      if (active) queueLines.push(`> 当前任务进展：${this.formatTurnSummary(active)}`);
      this.sendQueueNotice(params, queueLines.join('\n'));
      return;
    }

    this.queues.set(effectiveQueueKey, pending);
    void this.drainQueue(effectiveQueueKey, pending);
  }

  enqueueScheduledTurn(params: ScheduledTurn): Promise<string> {
    if (this.shuttingDown) return Promise.reject(new Error('桥接服务正在关闭'));
    const sessionKey = this.getSessionKey(params);
    // Serialize scheduled turns independently so they never merge with a user's follow-up.
    const key = `${params.targetBot}:${sessionKey}:cron`;
    const queue = this.queues.get(key) ?? [];
    return new Promise((resolve, reject) => {
      queue.push({
        ...params, sessionKey, senderName: '定时督办', senderRole: 'user', hopCount: 0, queuedAt: Date.now(),
        finishScheduled: id => id === undefined ? reject(new Error('定时回合失败或中断')) : resolve(id),
      });
      if (queue.length === 1) {
        this.queues.set(key, queue);
        void this.drainQueue(key, queue);
      }
    });
  }

  private async drainQueue(key: string, queue: QueuedTurn[]): Promise<void> {
    while (queue.length && !this.shuttingDown) {
      let messageId: string | undefined;
      try {
        messageId = await this.executeBotTurn(queue[0], key);
      } catch (err) {
        console.error(`[Orchestrator] Queue error for ${key}:`, err);
      } finally {
        queue.shift()?.finishScheduled?.(messageId);
      }
    }
    for (const pending of queue) pending.finishScheduled?.();
    this.queues.delete(key);
  }

  private async executeBotTurn(params: QueuedTurn, activeKey: string): Promise<string | undefined> {
    const bot = this.bots[params.targetBot];
    const supportsCardEdit = bot.supportsCardEdit !== false;
    const appendOnlyProgress = supportsCardEdit && Boolean(bot.appendOnlyCardStream);
    const suppressInitialProgress = Boolean(bot.suppressInitialProgressMessage);
    const peerBotId: BotId = params.targetBot === 'agy' ? 'codex' : 'agy';
    const session = this.stateStore.getSession(params.sessionKey);
    const startedAt = Date.now();
    const isParallelFresh = Boolean(params.turnSource !== 'cron' && params.ephemeralSession && !params.overrideAgyConversationId && !params.overrideCodexSessionKey);
    const initialAppendOnlyText = isParallelFresh
      ? '> ✨ **已收到，已为你开启独立会话并行处理中** · 发送 `/stop` 可随时取消'
      : APPEND_ONLY_INITIAL_PROGRESS;
    const initialText = isParallelFresh
      ? '⏳ 已收到，当前另有任务运行中，已为你开启独立会话并行处理...'
      : '⏳ 已收到，正在思考和准备处理...';
    const appendOnlyLog = appendOnlyProgress ? new AppendOnlyProgressLog(startedAt, initialAppendOnlyText) : undefined;

    let reactionId: string | undefined;
    let progressMsgId: string | undefined;

    const turnId = `${activeKey}:${startedAt}:${Math.random().toString(36).slice(2, 8)}`;
    const prompt = params.prompt.replace(/\s+/g, ' ').trim();
    const activeTurn: ActiveTurnHandle = {
      ...params,
      hasSubstantiveProgress: false,
      bot,
      startedAt,
      promptExcerpt: prompt.length > 28 ? `${prompt.slice(0, 28)}...` : prompt,
      statusLine: '正在思考与分析任务...',
      controller: new AbortController(),
    };
    this.activeTurns.set(activeKey, activeTurn);
    const withSenderMention = (markdown: string) => this.withFeishuGroupSenderMention(markdown, activeTurn);

    let role = extractRoleDirective('');
    const cardStyle = (fallback: MarkdownCardOptions['template']): MarkdownCardOptions => {
      const code = role.roleCode ?? params.defaultRoleCode;
      if (!code) return { template: fallback };
      const title = role.cardTitle ?? params.defaultCardTitle ?? formatRoleCardTitle(code);
      // These transports use template colors as stream control signals.
      if (this.channel === 'dingtalk' || this.channel === 'wecom') {
        return fallback === 'wathet' ? { template: fallback } : { title, template: fallback };
      }
      return { title, template: ROLES[code].template };
    };

    const toolEvents: string[] = [];
    let statusLine = '';
    let focusText = '';
    let progressSteps: ProgressStep[] | undefined;
    let stepsSignature = '';
    let partialText = '';
    let finished = false;
    let lastPatchAt = startedAt;
    let patchPending = false;
    let progressPatchCount = 0;
    let progressCardCount = 0;
    let lastCardCreatedAt = startedAt;
    let longTaskCardCount = 0;
    let inPeriodicWait = false;
    let consecutivePatchFailures = 0;
    let patchDisabled = !supportsCardEdit;
    let rotating = false;
    let capNoticeSent = false;
    let inFlightPatch: Promise<void> = Promise.resolve();

    const maxChunkChars = bot.maxChunkChars ?? 9000;
    const livePreviewLimit = Math.min(MAX_STREAM_PREVIEW_CHARS, Math.max(1200, maxChunkChars - 450));

    const renderLiveBody = (elapsedSec: number): string => {
      const cleanPartial = extractAtUserDirectives(partialText, true).cleanedText;
      if (this.progressStyle === 'friendly') {
        return renderFriendlyProgressBody({
          statusLine, focus: focusText, steps: progressSteps, toolEvents, partialText: cleanPartial, elapsedSec, livePreviewLimit,
        });
      }

      const parts: string[] = [];
      if (statusLine) {
        parts.push(`> ${statusLine}`);
      }
      if (toolEvents.length > 0) {
        const recentTools = toolEvents
          .slice(-4)
          .map((t) => `- 🔧 \`${t}\``)
          .join('\n');
        parts.push(`**执行步骤**\n${recentTools}`);
      }
      if (cleanPartial) {
        const preview =
          cleanPartial.length > livePreviewLimit
            ? `...(前文已省略)...\n${cleanPartial.slice(-livePreviewLimit)}`
            : cleanPartial;
        parts.push(`${preview} ▌`);
      } else if (parts.length === 0) {
        parts.push(`⏳ 正在思考与分析任务...`);
      }
      return parts.join('\n\n');
    };

    const rotateProgressCard = (body: string, duration: string, footer: string, isPeriodic: boolean) => {
      const oldId = progressMsgId;
      if (!oldId) return;
      rotating = true;
      const onRotationFailure = () => {
        if (this.longTaskCardIntervalMs > 0 && longTaskCardCount < this.maxLongTaskCards) {
          inPeriodicWait = true;
          lastCardCreatedAt = Date.now();
        } else {
          patchDisabled = true;
        }
      };
      inFlightPatch = inFlightPatch
        .then(async () => {
          if (finished) return;
          await bot.updateMarkdownCard(oldId, body, {
            footer: `📌 前 ${duration} 进度已归档，最新实时进度见下方续卡`,
            ...cardStyle('grey'),
          }).catch(() => false);
          if (finished) return;
          const nextIds = await bot.sendMarkdownCard(params.chatId, body, { footer, ...cardStyle('wathet') });
          this.markSentMessageIds(nextIds);
          if (!nextIds[0]) {
            onRotationFailure();
            return;
          }
          progressMsgId = nextIds[0];
          activeTurn.progressMsgId = nextIds[0];
          if (isPeriodic) longTaskCardCount += 1;
          else progressCardCount += 1;
          progressPatchCount = 0;
          inPeriodicWait = false;
          capNoticeSent = false;
          consecutivePatchFailures = 0;
          lastCardCreatedAt = Date.now();
          lastPatchAt = lastCardCreatedAt;
        })
        .catch(onRotationFailure)
        .finally(() => {
          rotating = false;
        });
    };

    const flushProgressPatch = () => {
      if (finished || activeTurn.controller.signal.aborted || !progressMsgId || patchDisabled || rotating) {
        return;
      }
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const duration = formatElapsedDuration(elapsedSec);

      if (appendOnlyLog) {
        if (progressPatchCount >= this.maxProgressPatches) {
          if (progressCardCount < this.maxProgressCards) {
            rotating = true;
            const oldId = progressMsgId;
            const oldBody = appendOnlyLog.currentText;
            const freshBody = appendOnlyLog.reset(Date.now());
            inFlightPatch = inFlightPatch
              .then(async () => {
                if (finished) return;
                await bot
                  .updateMarkdownCard(oldId, oldBody, {
                    ...cardStyle('grey'),
                  })
                  .catch(() => false);
                if (finished) return;
                const nextIds = await bot.sendMarkdownCard(params.chatId, freshBody, {
                  ...cardStyle('wathet'),
                });
                this.markSentMessageIds(nextIds);
                if (nextIds[0]) {
                  progressMsgId = nextIds[0];
                  activeTurn.progressMsgId = nextIds[0];
                  progressCardCount += 1;
                  progressPatchCount = 0;
                  lastPatchAt = Date.now();
                  patchPending = false;
                } else {
                  patchDisabled = true;
                }
              })
              .catch(() => {
                patchDisabled = true;
              })
              .finally(() => {
                rotating = false;
              });
            return;
          }

          if (!capNoticeSent) {
            capNoticeSent = true;
            patchDisabled = true;
            patchPending = false;
            const targetId = progressMsgId;
            const capBody = appendOnlyLog.appendCapNotice(elapsedSec);
            inFlightPatch = inFlightPatch
              .then(async () => {
                if (finished) return;
                await bot.updateMarkdownCard(targetId, capBody, {
                  ...cardStyle('wathet'),
                });
              })
              .catch(() => undefined);
          }
          return;
        }

        const next = appendOnlyLog.advance({
          style: this.progressStyle,
          statusLine,
          focus: focusText,
          steps: progressSteps,
          toolEvents,
          partialText: extractAtUserDirectives(partialText, true).cleanedText,
          elapsedSec,
          nowMs: Date.now(),
        });
        patchPending = false;
        if (!next.changed) return;
        lastPatchAt = Date.now();
        progressPatchCount += 1;
        const targetId = progressMsgId;
        inFlightPatch = inFlightPatch
          .then(async () => {
            if (finished) return;
            const ok = await bot.updateMarkdownCard(targetId, next.text, cardStyle('wathet'));
            if (!ok) {
              patchDisabled = true;
            }
          })
          .catch(() => {
            patchDisabled = true;
          });
        return;
      }

      const body = withSenderMention(renderLiveBody(elapsedSec));
      const footer = `⏱️ 已用时 ${duration} · 发送 \`/stop\` 可取消`;
      lastPatchAt = Date.now();
      patchPending = false;
      const canPeriodicRotate = this.longTaskCardIntervalMs > 0 && longTaskCardCount < this.maxLongTaskCards;

      if (inPeriodicWait) {
        if (Date.now() - lastCardCreatedAt < this.longTaskCardIntervalMs) return;
        rotateProgressCard(body, duration, footer, true);
        return;
      }

      if (progressPatchCount >= this.maxProgressPatches) {
        if (progressCardCount < this.maxProgressCards) {
          rotateProgressCard(body, duration, footer, false);
          return;
        }
        if (canPeriodicRotate && Date.now() - lastCardCreatedAt >= this.longTaskCardIntervalMs) {
          rotateProgressCard(body, duration, footer, true);
          return;
        }

        inPeriodicWait = canPeriodicRotate;
        if (!capNoticeSent) {
          capNoticeSent = true;
          const targetId = progressMsgId;
          let capFooter: string;
          if (canPeriodicRotate) {
            const intervalLabel = formatElapsedDuration(Math.max(1, Math.round(this.longTaskCardIntervalMs / 1000)));
            capFooter = `⏳ 已进入后台持续处理（当前已用时 ${duration}）· 暂停高频刷新，每 ${intervalLabel} 自动续发新进度卡 · 发送 \`/stop\` 可取消`;
          } else {
            patchDisabled = true;
            capFooter = `⏳ 已进入后台持续处理（当前已用时 ${duration}）· 暂停本卡实时刷新，${this.channel === 'wecom' ? '请稍候' : '完成后将发新消息通知'} · 发送 \`/stop\` 可取消`;
          }
          inFlightPatch = inFlightPatch
            .then(async () => {
              if (finished) return;
              await bot.updateMarkdownCard(targetId, body, {
                footer: capFooter,
                ...cardStyle('wathet'),
              });
            })
            .catch(() => undefined);
        }
        return;
      }

      progressPatchCount += 1;
      const targetId = progressMsgId;
      const onPatchFailure = () => {
        consecutivePatchFailures += 1;
        if (consecutivePatchFailures < 3) return;
        if (canPeriodicRotate) inPeriodicWait = true;
        else patchDisabled = true;
      };
      inFlightPatch = inFlightPatch
        .then(async () => {
          if (finished) return;
          const ok = await bot.updateMarkdownCard(targetId, body, { footer, ...cardStyle('wathet') });
          if (ok) consecutivePatchFailures = 0;
          else onPatchFailure();
        })
        .catch(onPatchFailure);
    };

    const scheduleProgressPatch = (immediate = false) => {
      if (finished || !progressMsgId || patchDisabled) return;
      const now = Date.now();
      if (inPeriodicWait) {
        if (now - lastCardCreatedAt >= this.longTaskCardIntervalMs) flushProgressPatch();
        return;
      }
      if (immediate || now - lastPatchAt >= this.progressPatchIntervalMs) {
        flushProgressPatch();
      } else {
        patchPending = true;
      }
    };

    const heartbeat = supportsCardEdit && setInterval(() => {
      if (finished) return;
      if (inPeriodicWait) {
        if (Date.now() - lastCardCreatedAt >= this.longTaskCardIntervalMs) flushProgressPatch();
        return;
      }
      if (patchPending || Date.now() - lastPatchAt >= DEFAULT_HEARTBEAT_INTERVAL_MS) {
        flushProgressPatch();
      }
    }, Math.min(this.progressPatchIntervalMs, 1000));
    if (heartbeat) heartbeat.unref();

    const onProgress = (update: RunnerProgress) => {
      if (finished) return;
      if (update.toolEvent || update.partialText?.trim()) activeTurn.hasSubstantiveProgress = true;
      let changed = false;
      if (update.statusLine && update.statusLine !== statusLine) {
        statusLine = update.statusLine;
        activeTurn.statusLine = update.statusLine;
        changed = true;
      }
      const focus = typeof update.focus === 'string' ? update.focus.trim() : '';
      if (focus && focus !== focusText) {
        focusText = focus;
        activeTurn.focusText = focusText;
        changed = true;
      }
      if (Array.isArray(update.steps) && update.steps.length > 0) {
        const nextSignature = JSON.stringify(update.steps);
        if (nextSignature !== stepsSignature) {
          progressSteps = update.steps;
          stepsSignature = nextSignature;
          activeTurn.activeStep = update.steps.find((step) => step.status === 'in_progress')?.title;
          changed = true;
        }
      }
      if (update.toolEvent) {
        if (toolEvents[toolEvents.length - 1] !== update.toolEvent) {
          toolEvents.push(update.toolEvent);
          if (toolEvents.length > 8) toolEvents.shift();
          activeTurn.lastToolEvent = update.toolEvent;
          changed = true;
        }
      }
      if (typeof update.partialText === 'string') {
        role = extractRoleDirective(update.partialText, true);
        partialText = role.cleanedText;
        changed = true;
      }
      if (changed) {
        scheduleProgressPatch(false);
      }
    };

    const refreshTyping = () => {
      void bot.sendTyping?.(params.chatId, true).catch(() => undefined);
    };
    let typingTimer: NodeJS.Timeout | undefined;
    try {
      if (bot.sendTyping) {
        refreshTyping();
        typingTimer = setInterval(refreshTyping, 15_000);
        typingTimer.unref();
      }
      if (params.replyToMessageId) reactionId = await bot.addReaction(params.replyToMessageId, 'OnIt');
      if (this.shuttingDown) return;
      if (!suppressInitialProgress) {
        try {
          const initIds = appendOnlyProgress
            ? await bot.sendMarkdownCard(params.chatId, initialAppendOnlyText, {
                replyToMessageId: params.replyToMessageId,
                ...cardStyle('wathet'),
              })
            : await bot.sendMarkdownCard(params.chatId, withSenderMention(initialText), {
                replyToMessageId: params.replyToMessageId,
                footer: `⏱️ 已用时 ${formatElapsedDuration(0)} · 发送 \`/stop\` 可取消`,
                ...cardStyle('wathet'),
              });
          this.markSentMessageIds(initIds);
          progressMsgId = initIds[0];
          activeTurn.progressMsgId = progressMsgId;
          progressCardCount = progressMsgId ? 1 : 0;
        } catch (err) {
          console.warn('[Orchestrator] Failed to send initial progress card:', err);
        }
      }
      if (this.shuttingDown) return;
      let rawReply: string;
      let resolvedAgyConvId = params.targetBot === 'agy'
        ? (params.ephemeralSession ? params.overrideAgyConversationId : session.agyConversationId)
        : undefined;
      let resolvedCodexKey: string | undefined;
      let resolvedCodexEpoch: number | undefined;

      const restarting = () => activeTurn.abortReason === 'merge-restart';
      // Retry only the runner. The queue head, reaction, timers and progress card belong to the logical turn.
      while (true) {
        if (restarting()) {
          await inFlightPatch;
          if (this.shuttingDown) return;
          if (progressMsgId && supportsCardEdit && restarting()) {
            const body = appendOnlyLog?.appendMergeNotice() ?? '📎 已合并后续补充内容，正在一并处理...';
            await bot.updateMarkdownCard(progressMsgId, withSenderMention(body), cardStyle('wathet')).catch(() => false);
            lastPatchAt = Date.now();
            patchPending = false;
          }
          if (restarting()) {
            activeTurn.abortReason = undefined;
            activeTurn.controller = new AbortController();
          }
        }
        if (this.shuttingDown) return;
        const { signal } = activeTurn.controller;
        signal.throwIfAborted();
        const input = {
          cwd: session.cwd,
          prompt: activeTurn.prompt,
          senderName: params.senderName,
          senderUserId: params.senderUserId,
          chatId: params.chatId,
          senderOpenId: activeTurn.senderOpenId,
          inboundMentions: activeTurn.inboundMentions,
          inboundMentionUserIds: activeTurn.inboundMentionUserIds,
          channel: this.channel,
          chatType: params.chatType,
          orgCorpId: params.orgCorpId,
          disableRelay: this.disableRelay || params.turnSource === 'cron',
          recentMessages: params.turnSource === 'cron' ? [] : session.recentMessages,
          signal,
          onProgress: (update: RunnerProgress) => {
            if (!signal.aborted) onProgress(update);
          },
        };
        try {
          if (params.targetBot === 'agy') {
            const res = await this.agyRunner.run({
              ...input,
              senderRole: params.senderRole === 'codex' ? 'codex' : 'user',
              conversationId: resolvedAgyConvId,
            });
            resolvedAgyConvId = res.conversationId ?? resolvedAgyConvId;
            signal.throwIfAborted();
            rawReply = res.replyText;
          } else {
            resolvedCodexKey = params.ephemeralSession
              ? (params.overrideCodexSessionKey ?? `${params.sessionKey}::worker::${turnId}`)
              : params.sessionKey;
            const epoch = params.ephemeralSession ? (params.overrideCodexEpoch ?? 1) : session.codexSessionEpoch;
            const res = await this.codexRunner.run({
              ...input,
              sessionKey: resolvedCodexKey,
              epoch,
              senderRole: params.senderRole === 'agy' ? 'agy' : 'user',
            });
            signal.throwIfAborted();
            resolvedCodexEpoch = res.epoch ?? epoch;
            rawReply = res.replyText;
          }
          break;
        } catch (err) {
          if (!restarting()) throw err;
          if (err instanceof AgyRunAbortedError) resolvedAgyConvId = err.conversationId;
        }
      }
      activeTurn.hasSubstantiveProgress = true;
      if (!params.ephemeralSession && resolvedAgyConvId && resolvedAgyConvId !== session.agyConversationId) {
        await this.stateStore.setAgyConversationId(params.sessionKey, resolvedAgyConvId);
      }
      if (!params.ephemeralSession && resolvedCodexEpoch !== undefined && resolvedCodexEpoch !== session.codexSessionEpoch) {
        await this.stateStore.setCodexSessionEpoch(params.sessionKey, resolvedCodexEpoch);
      }

      finished = true;
      if (heartbeat) clearInterval(heartbeat);
      await inFlightPatch;
      if (this.shuttingDown) return;
      activeTurn.controller.signal.throwIfAborted();

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      role = extractRoleDirective(rawReply);
      const { files: fileDirectives, cleanedText: textWithoutFiles } = extractFileDirectives(role.cleanedText);
      const atDirectives = extractAtUserDirectives(textWithoutFiles);

      const peerTarget: PeerTarget = {
        id: peerBotId,
        names: this.getPeerNames(peerBotId),
      };
      const peerMention = extractPeerMentions(atDirectives.cleanedText, [peerTarget]);

      const displayMarkdown =
        atDirectives.cleanedText || (fileDirectives.length > 0 ? '📎 已生成附件，见下方文件：' : '（已完成）');
      const replacements = this.getAtReplacements();
      let body = bot.formatAtMentions
        ? bot.formatAtMentions(displayMarkdown, replacements)
        : formatFeishuCardAtMentions(displayMarkdown, replacements);
      if (this.channel === 'feishu' && params.chatType === 'group') {
        body = prependFeishuMentions(body, {
          atUsers: atDirectives.atUsers.filter(user => user.userId !== activeTurn.senderOpenId?.trim()),
          atAll: atDirectives.atAll,
        });
      }
      const formattedMarkdown = withSenderMention(body);
      const chunks = chunkMessage(formattedMarkdown, maxChunkChars);
      const duration = formatElapsedDuration(elapsedSec);
      const footer = `✅ 完成 · 用时 ${duration}`;

      const sentIds: string[] = [];
      const shouldSendFreshFinal = Boolean(
        this.finalNewMessageAfterSec > 0 && elapsedSec >= this.finalNewMessageAfterSec,
      );

      if (supportsCardEdit && progressMsgId && chunks.length > 0 && !shouldSendFreshFinal) {
        const patched = await bot.updateMarkdownCard(progressMsgId, chunks[0], {
          footer: chunks.length === 1 ? footer : undefined,
          ...cardStyle('blue'),
        });
        if (patched) {
          sentIds.push(progressMsgId);
          for (let i = 1; i < chunks.length; i += 1) {
            const extraIds = await bot.sendMarkdownCard(params.chatId, chunks[i], {
              footer: i === chunks.length - 1 ? footer : undefined,
              ...cardStyle('blue'),
            });
            sentIds.push(...extraIds);
          }
        } else {
          const fallbackIds = await bot.sendMarkdownCard(params.chatId, formattedMarkdown, {
            replyToMessageId: activeTurn.replyToMessageId,
            footer,
            ...cardStyle('blue'),
          });
          sentIds.push(...fallbackIds);
        }
      } else {
        const newIds = await bot.sendMarkdownCard(params.chatId, formattedMarkdown, {
          replyToMessageId: activeTurn.replyToMessageId,
          footer,
          ...cardStyle('blue'),
        });
        sentIds.push(...newIds);
        if (supportsCardEdit && progressMsgId) {
          void bot
            .updateMarkdownCard(progressMsgId, withSenderMention('✅ 执行完成，完整结果已发送至下方新消息。'), {
              footer: `⏱️ 用时 ${duration}`,
              ...cardStyle('green'),
            })
            .catch(() => undefined);
        }
      }
      this.markSentMessageIds(sentIds);
      if (activeTurn.controller.signal.aborted) return;
      await this.stateStore.recordMessageRoutes([...sentIds, ...(progressMsgId ? [progressMsgId] : [])], {
        sessionKey: params.sessionKey,
        targetBot: params.targetBot,
        agyConversationId: resolvedAgyConvId,
        codexSessionKey: params.targetBot === 'codex' ? resolvedCodexKey : undefined,
        codexEpoch: params.targetBot === 'codex' ? resolvedCodexEpoch : undefined,
      });

      if (activeTurn.controller.signal.aborted) return;
      if (params.chatType === 'group' && bot.sendGroupAtNotice) {
        const noticeIds = await bot.sendGroupAtNotice(params.chatId, {
          atUsers: atDirectives.atUsers,
          atAll: atDirectives.atAll,
          replyText: atDirectives.cleanedText,
        }).catch((err) => {
          console.warn('[Orchestrator] Failed to send group @ notice:', err);
          return [];
        });
        this.markSentMessageIds(noticeIds);
      }

      for (const fileItem of fileDirectives) {
        if (activeTurn.controller.signal.aborted) return;
        const uploadRes = await bot.sendLocalFile(
          params.chatId,
          fileItem.path,
          sentIds[0] ?? activeTurn.replyToMessageId,
        );
        if (uploadRes.ok && uploadRes.messageId) {
          this.markSentMessageIds([uploadRes.messageId]);
        } else if (!uploadRes.ok) {
          const warnIds = await bot.sendMarkdownCard(
            params.chatId,
            `⚠️ 附件发送失败（\`${path.basename(fileItem.path)}\`）：${uploadRes.error ?? '未知错误'}`,
            {
              replyToMessageId: sentIds[0] ?? activeTurn.replyToMessageId,
              template: 'orange',
            },
          );
          this.markSentMessageIds(warnIds);
        }
      }

      if (activeTurn.controller.signal.aborted) return;
      const roleCode = role.roleCode ?? params.defaultRoleCode;
      if (this.channel === 'feishu' && roleCode && !sentIds.length) throw new Error('飞书未返回投递消息 ID');
      if (roleCode) logStarshipRole(roleCode, params);
      if (params.turnSource === 'cron') return sentIds[0] ?? '';
      await this.stateStore.appendMessage(params.sessionKey, {
        senderName: bot.displayName,
        senderRole: params.targetBot,
        text: rawReply,
        timestamp: new Date().toISOString(),
      });

      if (activeTurn.controller.signal.aborted) return;
      if (!this.disableRelay && params.chatType === 'group' && peerMention.targets.includes(peerBotId)) {
        const nextHop = params.hopCount + 1;
        if (nextHop > this.config.maxBotHops) {
          const stopIds = await bot.sendMarkdownCard(
            params.chatId,
            `⚠️ 已达到机器人自动接力上限（${this.config.maxBotHops} 轮），已暂停继续互相 @，请由你确认下一步指令。`,
            {
              replyToMessageId: sentIds[sentIds.length - 1],
              template: 'orange',
            },
          );
          this.markSentMessageIds(stopIds);
          return;
        }

        const relayTask = peerMention.cleanedText || atDirectives.cleanedText;
        this.enqueueBotTurn({
          targetBot: peerBotId,
          sessionKey: params.sessionKey,
          chatId: params.chatId,
          chatType: params.chatType,
          orgCorpId: params.orgCorpId,
          prompt: relayTask,
          senderName: bot.displayName,
          senderRole: params.targetBot,
          replyToMessageId: sentIds[sentIds.length - 1] ?? activeTurn.replyToMessageId,
          hopCount: nextHop,
        });
      }
    } catch (err) {
      activeTurn.hasSubstantiveProgress = true;
      finished = true;
      if (heartbeat) clearInterval(heartbeat);
      await inFlightPatch;

      if (this.shuttingDown) {
        return;
      }

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const msgText = activeTurn.abortReason === 'user-stop'
        ? '任务已被用户通过 /stop 中断。'
        : err instanceof Error ? err.message : String(err);
      if (activeTurn.abortReason !== 'user-stop') {
        console.error(`[Orchestrator:${params.targetBot}] Turn failed (session=${params.sessionKey}, elapsed=${elapsedSec}s): ${msgText}`);
      }
      const lastToolEvent = toolEvents.at(-1);
      const lastStage = focusText || progressSteps?.find((step) => step.status === 'in_progress')?.title
        || (lastToolEvent ? (this.progressStyle === 'friendly' ? describeFriendlyAction(lastToolEvent) : lastToolEvent) : undefined)
        || statusLine || undefined;
      const queuedAfter = Math.max(0, (this.queues.get(activeKey)?.length ?? 1) - 1);
      const errCard = renderFriendlyErrorCard({
        style: this.progressStyle, botName: bot.displayName, rawError: msgText, elapsedSec,
        lastStage, chatType: params.chatType, queuedAfter,
      });
      const shouldSendFreshError = Boolean(
        this.finalNewMessageAfterSec > 0 && elapsedSec >= this.finalNewMessageAfterSec,
      );

      const errorBody = withSenderMention(errCard.body);
      const patchedErr = !shouldSendFreshError && supportsCardEdit && progressMsgId
        ? await bot.updateMarkdownCard(progressMsgId, errorBody, {
            footer: errCard.footer,
            template: errCard.template,
          }).catch(() => false)
        : false;

      if (!patchedErr) {
        const sentIds = await bot.sendMarkdownCard(params.chatId, errorBody, {
          replyToMessageId: activeTurn.replyToMessageId,
          footer: errCard.footer,
          template: errCard.template,
        });
        this.markSentMessageIds(sentIds);
        if (shouldSendFreshError && supportsCardEdit && progressMsgId) {
          void bot.updateMarkdownCard(progressMsgId, withSenderMention('⚠️ 本次任务已中止，详细原因与恢复建议见下方新消息。'), {
            footer: errCard.footer,
            template: errCard.template === 'grey' ? 'grey' : 'orange',
          }).catch(() => undefined);
        }
      }
    } finally {
      finished = true;
      if (heartbeat) clearInterval(heartbeat);
      if (typingTimer) {
        clearInterval(typingTimer);
        void bot.sendTyping?.(params.chatId, false).catch(() => undefined);
      }
      this.activeTurns.delete(activeKey);
      if (params.replyToMessageId && reactionId) {
        await bot.removeReaction(params.replyToMessageId, reactionId);
      }
    }
  }

  async shutdown(reason = '桥接服务正在重启，当前任务已中断，请稍后重发。'): Promise<void> {
    this.shuttingDown = true;
    const turns = [...this.activeTurns.values()];
    for (const turn of turns) {
      turn.abortReason = 'shutdown';
      turn.controller.abort();
    }

    await Promise.allSettled(
      turns.map(async (turn) => {
        const elapsedSec = Math.max(1, Math.round((Date.now() - turn.startedAt) / 1000));
        const noticeText = `⚠️ ${reason}`;
        const noticeFooter = `⏹️ 已中断 · 已用时 ${formatElapsedDuration(elapsedSec)}`;
        const task = (async () => {
          const patched = turn.bot.supportsCardEdit !== false && turn.progressMsgId
            ? await turn.bot.updateMarkdownCard(turn.progressMsgId, noticeText, {
                footer: noticeFooter,
                template: 'orange',
              })
            : false;
          if (!patched) {
            await turn.bot.sendMarkdownCard(turn.chatId, noticeText, {
              footer: noticeFooter,
              template: 'orange',
            });
          }
        })();
        await Promise.race([
          task,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 3000);
            t.unref();
          }),
        ]);
      }),
    );
  }
}

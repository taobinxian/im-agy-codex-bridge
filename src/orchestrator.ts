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
import { AgyRunner, type AgyRunInput, type AgyRunResult } from './runners/agy-runner.js';
import { buildCodexSessionName, CodexRunner, type CodexRunInput, type CodexRunResult } from './runners/codex-runner.js';
import type { ProgressStep, RunnerProgress } from './runners/process-utils.js';
import { listCodexProjectRoots, StateStore } from './state.js';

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
}

export interface ParallelDispatchDecision {
  parallel: boolean;
  reason?: 'different-sender' | 'url-or-media' | 'independent-prompt';
}

export function shouldDispatchParallelWorker(input: ParallelDispatchInput): ParallelDispatchDecision {
  const { chatType, senderRole, prompt, activeSenderKey, incomingSenderKey } = input;
  if (senderRole !== 'user') return { parallel: false };
  if (chatType === 'group' && activeSenderKey && incomingSenderKey && activeSenderKey !== incomingSenderKey) {
    return { parallel: true, reason: 'different-sender' };
  }

  const text = prompt.trim();
  if (/https?:\/\/\S+/i.test(text) || /\[(?:飞书|钉钉|企业微信|企微|微信|Telegram)?(?:图片|视频|语音|文件|附件)\]/i.test(text)) {
    return { parallel: true, reason: 'url-or-media' };
  }
  if (
    /^(?:继续|好的|好|行|嗯|ok|yes|no|可以|做吧|开工|确认|同意|开始|重试|再试一次|选\s*[A-Za-z0-9一二三四五]|[A-Da-d1-4]|最[直干简]|都需要|都要|都要做|全部|算了|取消|停|等等)[。！!？?\s]*$/i.test(text) ||
    /(?:接着|继续|刚才|刚刚|上面那个|上面的|上一条|上图|这张图|这个图|原图|前面那个|再改|顺手改|顺便改|改一下|换一下|补充一下|加上|改成|去掉|换成|啥进度|好了吗|做完了吗|完事了吗|怎么还没)/.test(text)
  ) {
    return { parallel: false };
  }
  if (text.length >= 28) return { parallel: true, reason: 'independent-prompt' };
  return { parallel: false };
}

interface ActiveTurnHandle {
  queueKey: string;
  baseSessionKey: string;
  targetBot: BotId;
  ephemeral: boolean;
  senderKey?: string;
  bot: BotMessenger;
  chatId: string;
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
  senderKey?: string;
  inboundMentionUserIds?: string[];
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
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pendingCounts = new Map<string, number>();
  private readonly primarySenderByQueue = new Map<string, string>();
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

    if (!msg.text) {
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
      if ((slash.kind === 'stop' || slash.kind === 'reset') && msg.createdAtMs !== undefined) {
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
      return;
    }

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
      senderKey,
      inboundMentionUserIds: msg.mentions.map((m) => m.openId).filter((id): id is string => Boolean(id)),
      senderRole: 'user',
      replyToMessageId: msg.messageId,
      replyParentId: msg.parentId,
      replyRootId: msg.rootId,
      hopCount: 0,
    });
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
            (turn) => turn.baseSessionKey === sessionKey && turn.targetBot === botId,
          );
          const baseKey = `${botId}:${sessionKey}`;
          const pending = [...this.pendingCounts.entries()]
            .filter(([key]) => key === baseKey || key.startsWith(`${baseKey}:`))
            .reduce((sum, [, count]) => sum + count, 0);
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
        const prevCodexSession = buildCodexSessionName(
          sessionKey,
          session.cwd,
          session.codexSessionEpoch,
        );
        await this.codexRunner.closeSession(session.cwd, prevCodexSession);
        await this.stateStore.resetSession(sessionKey);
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
          if (turn.baseSessionKey === sessionKey) {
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

  private formatActiveTurnSummary(queueKey: string): string | undefined {
    for (const turn of this.activeTurns.values()) {
      if (turn.queueKey === queueKey) return this.formatTurnSummary(turn);
    }
    return undefined;
  }

  private enqueueBotTurn(params: BotTurnParams): void {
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

    let concurrencyLimitHit = false;
    const baseAhead = this.pendingCounts.get(baseQueueKey) ?? 0;
    if (!params.queueKeyOverride && baseAhead > 0) {
      const activeSenderKey = [...this.activeTurns.values()].find((turn) => turn.queueKey === baseQueueKey)?.senderKey
        ?? this.primarySenderByQueue.get(baseQueueKey);
      const decision = shouldDispatchParallelWorker({
        chatType: params.chatType,
        senderRole: params.senderRole,
        prompt: params.prompt,
        activeSenderKey,
        incomingSenderKey: params.senderKey,
      });
      const activeConcurrent = this.pendingCounts.size;
      if (decision.parallel && this.maxConcurrentRuns > 1) {
        if (activeConcurrent < this.maxConcurrentRuns) {
          this.parallelWorkerSeq += 1;
          params.queueKeyOverride = `${baseQueueKey}:worker:${this.parallelWorkerSeq}`;
          params.ephemeralSession = true;
        } else {
          concurrencyLimitHit = true;
        }
      }
    }

    const effectiveQueueKey = params.queueKeyOverride ?? baseQueueKey;
    const effectiveAhead = this.pendingCounts.get(effectiveQueueKey) ?? 0;
    this.pendingCounts.set(effectiveQueueKey, effectiveAhead + 1);
    if (!params.queueKeyOverride && effectiveAhead === 0 && params.senderKey) {
      this.primarySenderByQueue.set(baseQueueKey, params.senderKey);
    }

    if (effectiveAhead > 0) {
      const bot = this.bots[params.targetBot];
      const liveSummary = this.formatActiveTurnSummary(effectiveQueueKey);
      const aheadSummary = effectiveAhead === 1
        ? '前面有 **1 个任务正在处理**'
        : `前面还有 **${effectiveAhead}** 个任务（1 个处理中，${effectiveAhead - 1} 个排队中）`;
      const limitNotice = concurrencyLimitHit ? `已达并行上限 ${this.maxConcurrentRuns}，` : '';
      const queueLines = [
        `⏳ 已收到，${limitNotice}${aheadSummary}，已为你排队（发送 \`/stop\` 可取消当前任务）。`,
      ];
      if (liveSummary) {
        queueLines.push(`> 当前任务进展：${liveSummary}`);
      }
      void bot
        .sendMarkdownCard(params.chatId, queueLines.join('\n'), {
          replyToMessageId: params.replyToMessageId,
          template: 'grey',
        })
        .then((ids) => this.markSentMessageIds(ids))
        .catch(() => undefined);
    }

    const prev = this.queues.get(effectiveQueueKey) ?? Promise.resolve();
    const next = prev
      .then(() => this.executeBotTurn(params))
      .catch((err) => {
        console.error(`[Orchestrator] Queue error for ${effectiveQueueKey}:`, err);
      });
    this.queues.set(effectiveQueueKey, next);
  }

  private async executeBotTurn(params: BotTurnParams): Promise<void> {
    if (this.shuttingDown) return;
    const bot = this.bots[params.targetBot];
    const supportsCardEdit = bot.supportsCardEdit !== false;
    const appendOnlyProgress = supportsCardEdit && Boolean(bot.appendOnlyCardStream);
    const suppressInitialProgress = Boolean(bot.suppressInitialProgressMessage);
    const peerBotId: BotId = params.targetBot === 'agy' ? 'codex' : 'agy';
    const activeKey = params.queueKeyOverride ?? `${params.targetBot}:${params.sessionKey}`;
    if (!params.ephemeralSession && params.senderKey) {
      this.primarySenderByQueue.set(activeKey, params.senderKey);
    }
    const controller = new AbortController();

    const session = this.stateStore.getSession(params.sessionKey);
    const startedAt = Date.now();
    const isParallelFresh = Boolean(params.ephemeralSession && !params.overrideAgyConversationId && !params.overrideCodexSessionKey);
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
      queueKey: activeKey,
      baseSessionKey: params.sessionKey,
      targetBot: params.targetBot,
      ephemeral: Boolean(params.ephemeralSession),
      senderKey: params.senderKey,
      bot,
      chatId: params.chatId,
      startedAt,
      promptExcerpt: prompt.length > 28 ? `${prompt.slice(0, 28)}...` : prompt,
      statusLine: '正在思考与分析任务...',
      controller,
    };
    this.activeTurns.set(turnId, activeTurn);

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
            template: 'grey',
          }).catch(() => false);
          if (finished) return;
          const nextIds = await bot.sendMarkdownCard(params.chatId, body, { footer, template: 'wathet' });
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
      if (finished || !progressMsgId || patchDisabled || rotating) {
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
                    template: 'grey',
                  })
                  .catch(() => false);
                if (finished) return;
                const nextIds = await bot.sendMarkdownCard(params.chatId, freshBody, {
                  template: 'wathet',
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
                  template: 'wathet',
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
            const ok = await bot.updateMarkdownCard(targetId, next.text, { template: 'wathet' });
            if (!ok) {
              patchDisabled = true;
            }
          })
          .catch(() => {
            patchDisabled = true;
          });
        return;
      }

      const body = renderLiveBody(elapsedSec);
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
                template: 'wathet',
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
          const ok = await bot.updateMarkdownCard(targetId, body, { footer, template: 'wathet' });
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
      if (typeof update.partialText === 'string' && update.partialText !== partialText) {
        partialText = update.partialText;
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
                template: 'wathet',
              })
            : await bot.sendMarkdownCard(params.chatId, initialText, {
                replyToMessageId: params.replyToMessageId,
                footer: `⏱️ 已用时 ${formatElapsedDuration(0)} · 发送 \`/stop\` 可取消`,
                template: 'wathet',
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
      let rawReply = '';
      let resolvedAgyConvId: string | undefined;
      let resolvedCodexKey: string | undefined;
      let resolvedCodexEpoch: number | undefined;

      if (params.targetBot === 'agy') {
        const conversationId = params.ephemeralSession ? params.overrideAgyConversationId : session.agyConversationId;
        const res = await this.agyRunner.run({
          cwd: session.cwd,
          prompt: params.prompt,
          senderName: params.senderName,
          senderUserId: params.senderUserId,
          inboundMentionUserIds: params.inboundMentionUserIds,
          senderRole: params.senderRole === 'codex' ? 'codex' : 'user',
          channel: this.channel,
          chatType: params.chatType,
          orgCorpId: params.orgCorpId,
          disableRelay: this.disableRelay,
          conversationId,
          recentMessages: session.recentMessages,
          signal: controller.signal,
          onProgress,
        });
        rawReply = res.replyText;
        resolvedAgyConvId = res.conversationId ?? conversationId;
        if (!params.ephemeralSession && res.conversationId && res.conversationId !== session.agyConversationId) {
          await this.stateStore.setAgyConversationId(params.sessionKey, res.conversationId);
        }
      } else {
        const codexSessionKey = params.ephemeralSession
          ? (params.overrideCodexSessionKey ?? `${params.sessionKey}::worker::${turnId}`)
          : params.sessionKey;
        const codexEpoch = params.ephemeralSession ? (params.overrideCodexEpoch ?? 1) : session.codexSessionEpoch;
        const res = await this.codexRunner.run({
          sessionKey: codexSessionKey,
          cwd: session.cwd,
          epoch: codexEpoch,
          prompt: params.prompt,
          senderName: params.senderName,
          senderUserId: params.senderUserId,
          inboundMentionUserIds: params.inboundMentionUserIds,
          senderRole: params.senderRole === 'agy' ? 'agy' : 'user',
          channel: this.channel,
          chatType: params.chatType,
          orgCorpId: params.orgCorpId,
          disableRelay: this.disableRelay,
          recentMessages: session.recentMessages,
          signal: controller.signal,
          onProgress,
        });
        rawReply = res.replyText;
        resolvedCodexKey = codexSessionKey;
        resolvedCodexEpoch = res.epoch ?? codexEpoch;
        if (!params.ephemeralSession && typeof res.epoch === 'number' && res.epoch !== session.codexSessionEpoch) {
          await this.stateStore.setCodexSessionEpoch(params.sessionKey, res.epoch);
        }
      }

      finished = true;
      if (heartbeat) clearInterval(heartbeat);
      await inFlightPatch;
      if (this.shuttingDown) return;

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const { files: fileDirectives, cleanedText: textWithoutFiles } = extractFileDirectives(rawReply);
      const atDirectives = extractAtUserDirectives(textWithoutFiles);

      const peerTarget: PeerTarget = {
        id: peerBotId,
        names: this.getPeerNames(peerBotId),
      };
      const peerMention = extractPeerMentions(atDirectives.cleanedText, [peerTarget]);

      const displayMarkdown =
        atDirectives.cleanedText || (fileDirectives.length > 0 ? '📎 已生成附件，见下方文件：' : '（已完成）');
      const replacements = this.getAtReplacements();
      const formattedMarkdown = bot.formatAtMentions
        ? bot.formatAtMentions(displayMarkdown, replacements)
        : formatFeishuCardAtMentions(displayMarkdown, replacements);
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
          template: 'blue',
        });
        if (patched) {
          sentIds.push(progressMsgId);
          for (let i = 1; i < chunks.length; i += 1) {
            const extraIds = await bot.sendMarkdownCard(params.chatId, chunks[i], {
              footer: i === chunks.length - 1 ? footer : undefined,
              template: 'blue',
            });
            sentIds.push(...extraIds);
          }
        } else {
          const fallbackIds = await bot.sendMarkdownCard(params.chatId, formattedMarkdown, {
            replyToMessageId: params.replyToMessageId,
            footer,
            template: 'blue',
          });
          sentIds.push(...fallbackIds);
        }
      } else {
        const newIds = await bot.sendMarkdownCard(params.chatId, formattedMarkdown, {
          replyToMessageId: params.replyToMessageId,
          footer,
          template: 'blue',
        });
        sentIds.push(...newIds);
        if (supportsCardEdit && progressMsgId) {
          void bot
            .updateMarkdownCard(progressMsgId, '✅ 执行完成，完整结果已发送至下方新消息。', {
              footer: `⏱️ 用时 ${duration}`,
              template: 'green',
            })
            .catch(() => undefined);
        }
      }
      this.markSentMessageIds(sentIds);
      await this.stateStore.recordMessageRoutes([...sentIds, ...(progressMsgId ? [progressMsgId] : [])], {
        sessionKey: params.sessionKey,
        targetBot: params.targetBot,
        agyConversationId: resolvedAgyConvId,
        codexSessionKey: params.targetBot === 'codex' ? resolvedCodexKey : undefined,
        codexEpoch: params.targetBot === 'codex' ? resolvedCodexEpoch : undefined,
      });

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
        const uploadRes = await bot.sendLocalFile(
          params.chatId,
          fileItem.path,
          sentIds[0] ?? params.replyToMessageId,
        );
        if (uploadRes.ok && uploadRes.messageId) {
          this.markSentMessageIds([uploadRes.messageId]);
        } else if (!uploadRes.ok) {
          const warnIds = await bot.sendMarkdownCard(
            params.chatId,
            `⚠️ 附件发送失败（\`${path.basename(fileItem.path)}\`）：${uploadRes.error ?? '未知错误'}`,
            {
              replyToMessageId: sentIds[0] ?? params.replyToMessageId,
              template: 'orange',
            },
          );
          this.markSentMessageIds(warnIds);
        }
      }

      await this.stateStore.appendMessage(params.sessionKey, {
        senderName: bot.displayName,
        senderRole: params.targetBot,
        text: rawReply,
        timestamp: new Date().toISOString(),
      });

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
          replyToMessageId: sentIds[sentIds.length - 1] ?? params.replyToMessageId,
          hopCount: nextHop,
        });
      }
    } catch (err) {
      finished = true;
      if (heartbeat) clearInterval(heartbeat);
      await inFlightPatch;

      if (this.shuttingDown) {
        return;
      }

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const msgText = err instanceof Error ? err.message : String(err);
      const lastToolEvent = toolEvents.at(-1);
      const lastStage = focusText || progressSteps?.find((step) => step.status === 'in_progress')?.title
        || (lastToolEvent ? (this.progressStyle === 'friendly' ? describeFriendlyAction(lastToolEvent) : lastToolEvent) : undefined)
        || statusLine || undefined;
      const queuedAfter = Math.max(0, (this.pendingCounts.get(activeKey) ?? 1) - 1);
      const errCard = renderFriendlyErrorCard({
        style: this.progressStyle, botName: bot.displayName, rawError: msgText, elapsedSec,
        lastStage, chatType: params.chatType, queuedAfter,
      });
      const shouldSendFreshError = Boolean(
        this.finalNewMessageAfterSec > 0 && elapsedSec >= this.finalNewMessageAfterSec,
      );

      const patchedErr = !shouldSendFreshError && supportsCardEdit && progressMsgId
        ? await bot.updateMarkdownCard(progressMsgId, errCard.body, {
            footer: errCard.footer,
            template: errCard.template,
          }).catch(() => false)
        : false;

      if (!patchedErr) {
        const sentIds = await bot.sendMarkdownCard(params.chatId, errCard.body, {
          replyToMessageId: params.replyToMessageId,
          footer: errCard.footer,
          template: errCard.template,
        });
        this.markSentMessageIds(sentIds);
        if (shouldSendFreshError && supportsCardEdit && progressMsgId) {
          void bot.updateMarkdownCard(progressMsgId, '⚠️ 本次任务已中止，详细原因与恢复建议见下方新消息。', {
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
      this.activeTurns.delete(turnId);
      const remaining = Math.max(0, (this.pendingCounts.get(activeKey) ?? 1) - 1);
      if (remaining === 0) {
        this.pendingCounts.delete(activeKey);
        this.primarySenderByQueue.delete(activeKey);
        if (params.ephemeralSession) this.queues.delete(activeKey);
      } else {
        this.pendingCounts.set(activeKey, remaining);
      }
      if (params.replyToMessageId && reactionId) {
        await bot.removeReaction(params.replyToMessageId, reactionId);
      }
    }
  }

  async shutdown(reason = '桥接服务正在重启，当前任务已中断，请稍后重发。'): Promise<void> {
    this.shuttingDown = true;
    const turns = [...this.activeTurns.values()];
    for (const turn of turns) {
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

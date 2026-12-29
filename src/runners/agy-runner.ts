import path from 'node:path';
import type { ChannelKind } from '../channels/types.js';
import type { AppConfig } from '../config.js';
import type { RecentMessage } from '../state.js';
import { runChildProcess, type ProgressStep, type ProgressStepStatus, type RunnerProgress } from './process-utils.js';

export interface AgyRunInput {
  cwd: string;
  prompt: string;
  senderName: string;
  senderUserId?: string;
  inboundMentionUserIds?: string[];
  senderRole: 'user' | 'codex';
  channel?: ChannelKind;
  chatType?: 'p2p' | 'group';
  orgCorpId?: string;
  disableRelay?: boolean;
  conversationId?: string;
  recentMessages: RecentMessage[];
  signal?: AbortSignal;
  onProgress?: (update: RunnerProgress) => void;
}

export interface AgyRunResult {
  replyText: string;
  conversationId?: string;
}

export interface AgyStreamEvent {
  event?: string;
  conversation_id?: string;
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    tool_info?: {
      name?: string;
      parameters?: Record<string, unknown>;
    };
    text_delta?: string;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    message?: string;
  };
  status?: string;
  response?: string;
  error?: string;
  message?: string;
}

export class AgyStreamAccumulator {
  resolvedConvId: string | undefined;
  streamedText = '';
  lastResponseStepIndex: number | undefined;
  finalResponse: string | undefined;
  finalStatus: string | undefined;
  finalError: string | undefined;

  constructor(initialConvId?: string) {
    this.resolvedConvId = initialConvId;
  }

  handleLine(rawLine: string, onProgress?: (update: RunnerProgress) => void): void {
    const line = rawLine.trim();
    if (!line.startsWith('{')) return;

    let parsed: AgyStreamEvent;
    try {
      parsed = JSON.parse(line) as AgyStreamEvent;
    } catch {
      return;
    }
    this.handleEvent(parsed, onProgress);
  }

  handleEvent(parsed: AgyStreamEvent, onProgress?: (update: RunnerProgress) => void): void {
    if (parsed.conversation_id) {
      this.resolvedConvId = parsed.conversation_id;
    }

    if (parsed.event === 'step_update' && parsed.step_update) {
      const step = parsed.step_update;
      if (step.conversation_id) {
        this.resolvedConvId = step.conversation_id;
      }
      if (step.step_type === 'tool') {
        if (step.state === 'ACTIVE') {
          const params = step.tool_info?.parameters;
          const name = step.tool_name || step.tool_info?.name || 'tool';
          if (name === 'update_steps') {
            const steps = parseProgressSteps(params);
            if (steps) onProgress?.({ steps });
            return;
          }
          if (name === 'update_focus') {
            const focus = parseStringParam(params?.focus);
            if (focus) onProgress?.({ focus });
            return;
          }
          const chineseSummary = parseChineseToolSummary(params);
          onProgress?.({
            statusLine: '正在处理任务...',
            toolEvent: summarizeToolCall(name, params),
            ...(chineseSummary ? { focus: chineseSummary } : {}),
          });
        } else if (step.state === 'DONE') {
          onProgress?.({ statusLine: '已完成当前步骤，继续推进中...' });
        }
      } else if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        if (
          this.streamedText.length > 0 &&
          step.step_index !== undefined &&
          this.lastResponseStepIndex !== undefined &&
          step.step_index !== this.lastResponseStepIndex &&
          !this.streamedText.endsWith('\n\n')
        ) {
          this.streamedText += '\n\n';
        }
        if (step.step_index !== undefined) {
          this.lastResponseStepIndex = step.step_index;
        }
        this.streamedText += step.text_delta;
        onProgress?.({
          statusLine: '正在整理回复...',
          partialText: this.streamedText,
        });
      } else if (
        step.step_type === 'thinking' ||
        (step.state === 'ACTIVE' && step.step_type !== 'user_input')
      ) {
        onProgress?.({ statusLine: '正在思考与规划...' });
      }
      return;
    }

    if (parsed.event === 'result' && parsed.result) {
      if (parsed.result.conversation_id) {
        this.resolvedConvId = parsed.result.conversation_id;
      }
      if (typeof parsed.result.response === 'string') {
        this.finalResponse = parsed.result.response;
      }
      if (parsed.result.status) {
        this.finalStatus = parsed.result.status;
      }
      if (parsed.result.error || parsed.result.message) {
        this.finalError = parsed.result.error || parsed.result.message;
      }
      return;
    }

    // Compatibility fallback if CLI emits single-line json without event wrapper.
    if (typeof parsed.response === 'string') {
      this.finalResponse = parsed.response;
    }
    if (parsed.status) {
      this.finalStatus = parsed.status;
    }
    if (parsed.error || parsed.message) {
      this.finalError = parsed.error || parsed.message;
    }
  }
}

function parseStringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return (JSON.parse(trimmed) as string).trim() || undefined;
    } catch {
      // Keep the original text when it is not valid JSON.
    }
  }
  return trimmed || undefined;
}

const progressStepStatuses = new Set<ProgressStepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function parseProgressSteps(params?: Record<string, unknown>): ProgressStep[] | undefined {
  let rawSteps = params?.steps;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(rawSteps)) return undefined;

  const steps: ProgressStep[] = [];
  for (const item of rawSteps) {
    if (typeof item !== 'object' || item === null) continue;
    const title = parseStringParam(item.title) ?? String(item.title ?? '').trim();
    const status: ProgressStepStatus = item.status ?? 'pending';
    if (!title || !progressStepStatuses.has(status)) continue;
    steps.push({ title, status });
    if (steps.length === 12) break;
  }
  return steps.length > 0 ? steps : undefined;
}

function parseChineseToolSummary(params?: Record<string, unknown>): string | undefined {
  const summary = parseStringParam(params?.toolSummary)?.replace(/\s+/g, ' ');
  return summary && summary.length <= 60 && /[\u4e00-\u9fff]/.test(summary) ? summary : undefined;
}

function summarizeToolCall(toolName: string, params?: Record<string, unknown>): string {
  if (!params) return toolName;
  const rawHint =
    (typeof params.CommandLine === 'string' && params.CommandLine) ||
    (typeof params.Path === 'string' && path.basename(params.Path)) ||
    (typeof params.TargetFile === 'string' && path.basename(params.TargetFile)) ||
    (typeof params.DirectoryPath === 'string' && params.DirectoryPath) ||
    (typeof params.query === 'string' && params.query) ||
    (typeof params.toolSummary === 'string' && params.toolSummary) ||
    '';

  if (!rawHint) return toolName;
  const compact = rawHint.replace(/\s+/g, ' ').trim();
  const short = compact.length > 48 ? `${compact.slice(0, 45)}...` : compact;
  return `${toolName} (${short})`;
}

export function buildAgyPrompt(input: AgyRunInput, config: AppConfig): string {
  const channel = input.channel ?? 'feishu';
  const channelLabel = { telegram: 'Telegram', feishu: '飞书', dingtalk: '钉钉', weixin: '微信', wecom: '企业微信' }[channel];
  const agentNames = channel === 'dingtalk' || channel === 'weixin' || channel === 'wecom'
    ? [config[channel]?.agyBotName, config[channel]?.codexBotName]
    : channel === 'feishu' ? [config.agyBot.name, config.codexBot.name]
    : [config[channel]?.agyBot.name, config[channel]?.codexBot.name];
  const [agyName = config.agyBot.name, codexName = config.codexBot.name] = agentNames;
  const isDm = input.chatType === 'p2p';
  const isDingTalkGroup = channel === 'dingtalk' && !isDm;
  const orgCorpId = channel === 'dingtalk' ? input.orgCorpId : undefined;
  const senderId = isDingTalkGroup && input.senderUserId ? ` (userId: ${input.senderUserId})` : '';
  const recentBlock =
    input.recentMessages.length > 0
      ? input.recentMessages
          .slice(-8)
          .map((m) => `- [${m.senderName}]: ${m.text.replace(/\s+/g, ' ').slice(0, 280)}`)
          .join('\n')
      : '(暂无历史消息)';

  const collaborationSection = input.disableRelay
    ? [
        `[会话说明]`,
        `请独立完成任务并直接回复用户，不要在回复中输出 "@${codexName}" 或触发机器人接力。`,
      ]
    : isDm ? [
        `[会话说明]`,
        `当前为${channelLabel}单聊窗口，@${codexName} 不在此单聊中；请直接独立完成并回复用户，不要在回复中通过 @${codexName} 派发群内接力任务。`,
      ]
    : [
        `[协作规范]`,
        `1. 如果需要把编码、修 Bug、跑测试或提 MR/PR 等任务交给群里的 Codex，请在你的回复中明确写出 "@${codexName} <清晰的任务目标、相关文件/验收标准>"，${channel === 'wecom' ? '桥接器会在本地派发任务，让 Codex 在群里执行和回报。' : `桥接器会自动转换成${channelLabel} @ 并唤醒 Codex 在群里执行和回报。`}`,
        `2. 除非你确实要立即触发 Codex 执行，否则不要在回复中随口写出 "@${codexName}"（若只是提及名词请写“Codex”而不要加 @）。`,
        `3. 当在群里与用户协作时，优先通过 @${codexName} 在${channelLabel}群中公开派发任务，让用户能实时看到协同过程，而不是私下静默调用 acpx。`,
      ];

  const displayRules = channel === 'telegram'
    ? [
        `[${channelLabel}消息展示与发文件能力]`,
        `1. 你的回复会自动转为 Telegram HTML 渲染，支持标题、加粗、列表、行内代码、代码块和链接，请直接使用标准 Markdown。`,
        `2. 如果用户要查看本地文件或图片（例如 .html、.md、.pdf、.png 等），请在回复中单独一行输出指令 \`[SEND_FILE:/绝对路径/文件名]\`（或 \`[SEND_IMAGE:/绝对路径/图片]\`），桥接器会自动上传并直接发到 Telegram 聊天中。`,
      ]
    : channel === 'weixin' || channel === 'dingtalk' || channel === 'wecom' ? [
        `[${channelLabel}消息展示与发文件能力]`,
        channel === 'weixin'
          ? '回复会以微信纯文本显示，请使用简洁段落和列表，避免 HTML 和复杂 Markdown 表格。'
          : `回复以${channelLabel} Markdown 展示，请使用标准 Markdown（标题、列表、代码块、链接）。`,
        `每个本地附件指令单独占一行：\`[SEND_FILE:/绝对路径/文件名]\` 或 \`[SEND_IMAGE:/绝对路径/图片]\`。`,
        ...(isDingTalkGroup ? [
          '如需在钉钉群里真正 @ 某位同事（触发蓝字高亮和提醒），请在回复末尾单独一行输出 `[AT_USER:<userId>:<姓名>]`（或 `[AT_ALL]`）；若未知对方 userId，可先用 `dws aisearch` 或 `dws contact` 查询其企业 userId（staffId）。',
        ] : []),
        ...(orgCorpId ? [
          `涉及当前钉钉组织的通讯录、群消息、日程或文档操作时，如本机 dws 已登录多个组织，请优先使用 \`dws --profile ${orgCorpId} ...\` 显式指定当前组织，避免查错组织或改动默认组织。`,
        ] : []),
      ] : [
        `[飞书消息展示与发文件能力]`,
        `1. 你的回复会以飞书卡片 Markdown (Card 2.0) 渲染，支持标题、加粗、列表、表格、代码块和链接，请直接使用标准 Markdown。`,
        `2. 如果用户要查看本地文件或图片（例如 .html、.md、.pdf、.png 等），请在回复中单独一行输出指令 \`[SEND_FILE:/绝对路径/文件名]\`（或 \`[SEND_IMAGE:/绝对路径/图片]\`），桥接器会自动上传并直接发到飞书群里作为附件。`,
        '3. 收到 [飞书图片]、[飞书视频]、[飞书语音] 或 [飞书文件] 后，可直接使用所附本地路径读取、看图、转写或处理附件。用 `[SEND_FILE:/绝对路径/文件名]` 也可发送 .mp4 视频和音频。',
      ];

  return [
    isDm ? `[${channelLabel}单聊上下文]` : `[${channelLabel}协作群上下文]`,
    `你的身份: ${agyName} (Antigravity 协调者与主助手)`,
    ...(isDm || input.disableRelay ? [] : [`同群协作者: @${codexName} (OpenAI Codex 编程执行体，也可由你通过 @${codexName} 派发代码/工程任务)`]),
    `当前工作目录 (cwd): ${input.cwd}`,
    ...(orgCorpId ? [`当前钉钉组织 corpId: ${orgCorpId}`] : []),
    ``,
    ...displayRules,
    '执行多步骤或耗时任务时，请调用 `update_steps`（列出 3～6 个通俗中文步骤）和 `update_focus`（说明此刻具体在做什么），面向普通用户用大白话表达，避免出现英文工具名、文件名或技术术语。',
    '执行命令时的 toolSummary 也请使用简短中文短语（如“检查服务器配置”“上传网页文件”），便于实时展示给用户。',
    '【定时提醒红线】当前运行在 IM 桥接无头模式（agy -p），只要会话内挂着未触发的 schedule(DurationSeconds=...) 定时器，进程就不会结束、消息也发不出去。严禁使用 schedule 挂分钟级/小时级延时提醒；需要定时提醒或周期任务时，改用系统 launchd/crontab、钉钉日程/待办（dws）或独立后台脚本，并立即结束本轮回复用户。',
    ``,
    ...collaborationSection,
    ``,
    `[近期对话记录]`,
    recentBlock,
    ``,
    `[当前收到的消息 — 发送者: ${input.senderName}${senderId}]`,
    ...(isDingTalkGroup && input.inboundMentionUserIds?.length
      ? [`[本条消息同时 @ 了以下群成员 userId: ${input.inboundMentionUserIds.join(', ')}]`] : []),
    input.prompt,
  ].join('\n');
}

function buildAgyTimeoutError(timeoutKind: 'idle' | 'wall' | undefined, config: AppConfig): string {
  if (timeoutKind === 'idle') {
    return `Antigravity 执行超时（连续 ${config.idleTimeoutSec}s 无任何输出/进度事件，判定卡死并自动终止）。`;
  }
  return `Antigravity 执行超时（总耗时超过 ${config.taskTimeoutSec}s 上限）。`;
}

export class AgyRunAbortedError extends Error {
  constructor(readonly conversationId?: string) {
    super('任务已被用户通过 /stop 中断。');
  }
}

export class AgyRunner {
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async run(input: AgyRunInput): Promise<AgyRunResult> {
    const wrappedPrompt = buildAgyPrompt(input, this.config);

    const firstAttempt = await this.invokeOnce(
      wrappedPrompt,
      input.cwd,
      input.conversationId,
      input.signal,
      input.onProgress,
    );
    if (firstAttempt.aborted) {
      throw new AgyRunAbortedError(firstAttempt.conversationId);
    }
    if (firstAttempt.timedOut) {
      throw new Error(buildAgyTimeoutError(firstAttempt.timeoutKind, this.config));
    }

    if (firstAttempt.ok) {
      return {
        replyText: firstAttempt.replyText,
        conversationId: firstAttempt.conversationId ?? input.conversationId,
      };
    }

    // If resuming an old conversation ID failed, retry once with a fresh conversation.
    if (input.conversationId) {
      console.warn(
        `[AgyRunner] Resume conversation ${input.conversationId} failed (${firstAttempt.errorMessage}), retrying fresh.`,
      );
      input.onProgress?.({ statusLine: '会话恢复失败，正在开启新会话重试...' });
      const retry = await this.invokeOnce(
        wrappedPrompt,
        input.cwd,
        undefined,
        input.signal,
        input.onProgress,
      );
      if (retry.aborted) {
        throw new AgyRunAbortedError(retry.conversationId);
      }
      if (retry.timedOut) {
        throw new Error(buildAgyTimeoutError(retry.timeoutKind, this.config));
      }
      if (retry.ok) {
        return {
          replyText: retry.replyText,
          conversationId: retry.conversationId,
        };
      }
      throw new Error(retry.errorMessage || 'Antigravity 执行失败');
    }

    throw new Error(firstAttempt.errorMessage || 'Antigravity 执行失败');
  }

  private async invokeOnce(
    prompt: string,
    cwd: string,
    conversationId: string | undefined,
    signal: AbortSignal | undefined,
    onProgress: ((update: RunnerProgress) => void) | undefined,
  ): Promise<{
    ok: boolean;
    aborted: boolean;
    timedOut: boolean;
    timeoutKind?: 'idle' | 'wall';
    replyText: string;
    conversationId?: string;
    errorMessage?: string;
  }> {
    const args: string[] = [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--mode',
      this.config.agyMode,
      '--print-timeout',
      `${this.config.taskTimeoutSec}s`,
    ];

    if (this.config.agyModel) {
      args.push('--model', this.config.agyModel);
    }
    if (this.config.agySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    }
    if (conversationId) {
      args.push('--conversation', conversationId);
    } else if (this.config.agyProject) {
      args.push('--project', this.config.agyProject);
    }

    const acc = new AgyStreamAccumulator(conversationId);

    const wallTimeoutMs =
      this.config.taskTimeoutSec > 0 ? (this.config.taskTimeoutSec + 30) * 1000 : 0;

    const res = await runChildProcess(this.config.agyBin, args, {
      cwd,
      timeoutMs: wallTimeoutMs,
      idleTimeoutMs: this.config.idleTimeoutSec * 1000,
      signal,
      onIdleExtended: () => onProgress?.({ statusLine: '后台子任务仍在运行中，继续等待完成...' }),
      onStdoutLine: (rawLine) => acc.handleLine(rawLine, onProgress),
    });

    if (res.aborted || res.timedOut) {
      return {
        ok: false,
        aborted: res.aborted,
        conversationId: acc.resolvedConvId,
        timedOut: res.timedOut,
        timeoutKind: res.timeoutKind,
        replyText: '',
      };
    }

    const bestText = (acc.finalResponse ?? acc.streamedText).trim();
    const statusOk = !acc.finalStatus || acc.finalStatus.toUpperCase() === 'SUCCESS';

    if (res.exitCode === 0 && statusOk && bestText) {
      return {
        ok: true,
        aborted: false,
        timedOut: false,
        replyText: bestText,
        conversationId: acc.resolvedConvId,
      };
    }

    if (res.exitCode === 0 && statusOk && !acc.finalError) {
      return {
        ok: true,
        aborted: false,
        timedOut: false,
        replyText: '（已完成，无文本输出）',
        conversationId: acc.resolvedConvId,
      };
    }

    const detail =
      acc.finalError ||
      res.stderr.trim() ||
      bestText ||
      res.stdout.trim() ||
      `exitCode=${res.exitCode}`;
    return {
      ok: false,
      aborted: false,
      timedOut: false,
      replyText: '',
      errorMessage: detail.slice(0, 800),
    };
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChannelKind } from '../channels/types.js';
import type { AppConfig } from '../config.js';
import { bridgeContext, type BridgeContext } from './bridge-context.js';
import type { RecentMessage } from '../state.js';
import { runChildProcess, type RunnerProgress } from './process-utils.js';

export interface CodexRunInput extends BridgeContext {
  sessionKey: string;
  cwd: string;
  epoch: number;
  prompt: string;
  senderName: string;
  senderUserId?: string;
  inboundMentionUserIds?: string[];
  senderRole: 'user' | 'agy';
  channel?: ChannelKind;
  chatType?: 'p2p' | 'group';
  orgCorpId?: string;
  disableRelay?: boolean;
  recentMessages: RecentMessage[];
  signal?: AbortSignal;
  onProgress?: (update: RunnerProgress) => void;
}

export interface CodexRunResult {
  replyText: string;
  sessionName: string;
  epoch?: number;
}

interface AcpxJsonRpcLine {
  jsonrpc?: string;
  method?: string;
  params?: {
    update?: {
      sessionUpdate?: string;
      title?: string;
      name?: string;
      status?: string;
      content?: {
        type?: string;
        text?: string;
      };
    };
  };
  error?: {
    message?: string;
    code?: number;
    data?: unknown;
  };
}

function formatAcpxRpcError(error: NonNullable<AcpxJsonRpcLine['error']>): string {
  const { data } = error;
  const parts = [error.message];
  if (typeof data === 'string') {
    parts.push(data);
  } else if (data && typeof data === 'object') {
    const { message, details } = data as { message?: string; details?: string };
    if (typeof message === 'string') parts.push(message);
    if (typeof details === 'string') parts.push(details);
  }
  return parts.filter(Boolean).join(': ') || '未知错误';
}

function isQueueDisconnect(detail: string): boolean {
  return /queue owner disconnected before (?:prompt completion|acknowledging)/i.test(detail)
    || /queue observer output backlog limit reached/i.test(detail);
}

export function isRecoverableCodexSessionError(detail: string): boolean {
  return /internal error/i.test(detail)
    || isQueueDisconnect(detail)
    || /cannot change this thread's model provider/i.test(detail)
    || /model provider.*on resume/i.test(detail)
    || /failed to (?:load|resume) (?:session|configuration|thread)/i.test(detail)
    || /session.*not found|unknown session|thread not found|queue_runtime_prompt_failed/i.test(detail)
    || /acp agent exited before initialize completed/i.test(detail);
}

export function buildCodexSessionName(sessionKey: string, cwd: string, epoch: number): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${sessionKey}::${cwd}::${epoch}`)
    .digest('hex')
    .slice(0, 10);
  return `feishu-${hash}`;
}

export function buildCodexPrompt(input: CodexRunInput, config: AppConfig): string {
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

  const handoffInstruction = input.disableRelay
    ? `请独立完成任务并直接回复用户，不要在回复中输出 "@${agyName}" 或触发机器人接力。`
    : isDm ? `当前为单聊窗口（${agyName} 不在当前会话中）：完成后直接向用户汇报结果即可，不要在回复中输出 "@${agyName}"。`
    : input.senderRole === 'agy'
      ? `本次任务由 @${agyName} 派发：任务完成后请在最终回复末尾加上 "@${agyName}"，并附带清晰的结果摘要、改动文件与验证输出，以便 ${agyName} 在群内验收并向用户汇报。`
      : `本次任务由群内用户直接派发：完成后直接向用户汇报结果即可，不需要在回复中添加 "@${agyName}"（除非你明确需要把结果交由 ${agyName} 接力处理）。`;

  const displayRules = channel === 'telegram'
    ? [
        `[${channelLabel}展示与发文件规则]`,
        `1. 你的回复会自动转为 Telegram HTML 渲染，请直接使用标准 Markdown（标题、代码块、列表、链接）。`,
        `2. 若需向 Telegram 发送本地文件或图片，可在回复中单独一行输出 \`[SEND_FILE:/绝对路径/文件名]\` 或 \`[SEND_IMAGE:/绝对路径/图片]\`。`,
      ]
    : channel === 'weixin' || channel === 'dingtalk' || channel === 'wecom' ? [
        `[${channelLabel}展示与发文件规则]`,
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
        `[飞书展示与发文件规则]`,
        `1. 你的回复会以飞书卡片 Markdown (Card 2.0) 渲染，请直接使用标准 Markdown（标题、表格、代码块、列表）。`,
        `2. 若需向飞书群发送本地文件或图片，可在回复中单独一行输出 \`[SEND_FILE:/绝对路径/文件名]\` 或 \`[SEND_IMAGE:/绝对路径/图片]\`。`,
      ];

  return [
    isDm ? `[${channelLabel}单聊任务]` : `[${channelLabel}协作群任务]`,
    `你的身份: ${codexName} (OpenAI Codex 编程执行体)`,
    `当前工作目录 (cwd): ${input.cwd}`,
    ...(orgCorpId ? [`当前钉钉组织 corpId: ${orgCorpId}`] : []),
    `派发人: ${input.senderName}${senderId}`,
    ...(isDingTalkGroup && input.inboundMentionUserIds?.length
      ? [`[本条消息同时 @ 了以下群成员 userId: ${input.inboundMentionUserIds.join(', ')}]`] : []),
    ``,
    ...bridgeContext(input, channel, config.stateFile),
    ...displayRules,
    ``,
    `[汇报规则]`,
    handoffInstruction,
    ``,
    `[近期对话上下文]`,
    recentBlock,
    ``,
    `[任务指令]`,
    input.prompt,
  ].join('\n');
}

function buildTimeoutMessage(
  botName: string,
  timeoutKind: 'idle' | 'wall' | undefined,
  config: AppConfig,
  partialText: string,
): string {
  const reason =
    timeoutKind === 'idle'
      ? `连续 ${config.idleTimeoutSec}s 无任何输出/进度事件，判定进程卡死并自动终止`
      : `总耗时超过 ${config.taskTimeoutSec}s 上限`;

  const trimmed = partialText.trim();
  const excerpt = trimmed ? `\n\n中断前已输出片段：\n${trimmed.slice(-400)}` : '';
  return `Codex 执行超时（${reason}）。同一会话已保留，发送 \`@${botName} 继续\` 即可接着执行。${excerpt}`;
}

export class CodexRunner {
  private readonly config: AppConfig;
  private readonly runProcess: typeof runChildProcess;
  private readonly acpxSessionsDir: string;
  private readonly configuredSessions = new Set<string>();

  constructor(config: AppConfig, deps?: { runProcess?: typeof runChildProcess; acpxSessionsDir?: string }) {
    this.config = config;
    this.runProcess = deps?.runProcess ?? runChildProcess;
    this.acpxSessionsDir = deps?.acpxSessionsDir ?? path.join(os.homedir(), '.acpx', 'sessions');
  }

  private getPermissionArgs(): string[] {
    if (this.config.codexPermissions === 'approve-all') {
      return ['--approve-all'];
    }
    return ['--approve-reads', '--non-interactive-permissions', 'deny'];
  }

  private async applySessionModelConfig(
    cwd: string,
    sessionName: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const key = `${cwd}::${sessionName}`;
    if (this.configuredSessions.has(key)) return;

    const settings: Array<[string, string | undefined]> = [
      ['model', this.config.codexModel],
      ['reasoning_effort', this.config.codexReasoningEffort],
    ];

    for (const [k, v] of settings) {
      if (!v) continue;
      try {
        const res = await this.runProcess(
          this.config.acpxBin,
          ['--cwd', cwd, 'codex', 'set', '-s', sessionName, k, v],
          {
            cwd,
            timeoutMs: 30_000,
            signal,
          },
        );
        if (res.aborted) {
          throw new Error('任务已被用户通过 /stop 中断。');
        }
        if (res.exitCode !== 0) {
          console.warn(
            `[CodexRunner] acpx set ${k}=${v} returned code=${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(0, 200)}`,
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('/stop')) {
          throw err;
        }
        console.warn(`[CodexRunner] Failed to apply ${k}=${v}:`, err);
      }
    }

    this.configuredSessions.add(key);
  }

  async ensureSession(cwd: string, sessionName: string, signal?: AbortSignal): Promise<string | undefined> {
    const res = await this.runProcess(
      this.config.acpxBin,
      ['--cwd', cwd, 'codex', 'sessions', 'ensure', '-s', sessionName],
      {
        cwd,
        timeoutMs: 60_000,
        signal,
      },
    );
    if (res.aborted) {
      throw new Error('任务已被用户通过 /stop 中断。');
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exitCode=${res.exitCode}`;
      throw new Error(`acpx sessions ensure 失败: ${detail.slice(0, 600)}`);
    }
    const recordId = res.stdout.split('\n', 1)[0].trim().split(/\s+/, 1)[0];
    return recordId && !/[\\/]/.test(recordId) ? recordId : undefined;
  }

  async closeSession(cwd: string, sessionName: string): Promise<void> {
    this.configuredSessions.delete(`${cwd}::${sessionName}`);
    try {
      await this.runProcess(
        this.config.acpxBin,
        ['--cwd', cwd, 'codex', 'sessions', 'close', sessionName],
        {
          cwd,
          timeoutMs: 15_000,
        },
      );
    } catch {
      // Best-effort cleanup.
    }
  }

  async run(input: CodexRunInput): Promise<CodexRunResult> {
    const maxMb = this.config.codexSessionMaxMb ?? 32;
    let epoch = input.epoch;
    let retried = false;
    while (true) {
      const sessionName = buildCodexSessionName(input.sessionKey, input.cwd, epoch);
      const result = await this.runOnce(input, sessionName, epoch === input.epoch ? maxMb : 0);
      if ('sizeMb' in result) {
        console.warn(
          `[CodexRunner] Session ${sessionName} (recordId=${result.recordId}) is ${result.sizeMb.toFixed(2)} MiB >= ${maxMb} MiB, rotating to epoch ${epoch + 1}.`,
        );
        input.onProgress?.({ statusLine: '旧 Codex 会话体积已达上限，正在自动切换新会话...' });
        await this.closeSession(input.cwd, sessionName);
        epoch++;
        continue;
      }
      if (result.aborted) {
        throw new Error('任务已被用户通过 /stop 中断。');
      }
      if (result.timedOut) {
        throw new Error(buildTimeoutMessage(this.config.codexBot.name, result.timeoutKind, this.config, result.streamedText));
      }
      if (result.ok) {
        return { replyText: result.replyText, sessionName, epoch };
      }

      const detail = result.detail || '未知错误';
      const streamed = result.streamedText.trim();
      if (streamed && isQueueDisconnect(detail)) {
        await this.closeSession(input.cwd, sessionName);
        console.warn(`[CodexRunner] Closed session ${sessionName} after partial output, skipping replay: ${detail}`);
        throw new Error('旧 Codex 会话体积超限导致结果回传中断，已自动清理旧会话。为避免重复执行，请确认进度后重试继续。');
      }
      if (streamed || retried || !isRecoverableCodexSessionError(detail)) {
        throw new Error(`Codex 执行失败: ${detail.slice(0, 800)}`);
      }
      console.warn(
        `[CodexRunner] Session ${sessionName} failed (${detail}), closing and retrying fresh (epoch ${epoch + 1}).`,
      );
      input.onProgress?.({ statusLine: '旧 Codex 会话不兼容或已失效，正在开启新会话重试...' });
      await this.closeSession(input.cwd, sessionName);
      retried = true;
      epoch++;
    }
  }

  private async runOnce(input: CodexRunInput, sessionName: string, maxMb: number): Promise<{ recordId: string; sizeMb: number } | {
    ok: boolean;
    aborted: boolean;
    timedOut: boolean;
    timeoutKind?: 'idle' | 'wall';
    replyText: string;
    streamedText: string;
    detail?: string;
  }> {
    let recordId: string | undefined;
    try {
      recordId = await this.ensureSession(input.cwd, sessionName, input.signal);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (detail.includes('/stop')) {
        return { ok: false, aborted: true, timedOut: false, replyText: '', streamedText: '' };
      }
      return { ok: false, aborted: false, timedOut: false, replyText: '', streamedText: '', detail };
    }
    if (recordId && maxMb > 0) {
      const file = path.join(this.acpxSessionsDir, `${encodeURIComponent(recordId)}.json`);
      const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
      if (size !== undefined && size >= maxMb * 1024 * 1024) {
        return { recordId, sizeMb: size / (1024 * 1024) };
      }
    }
    await this.applySessionModelConfig(input.cwd, sessionName, input.signal);

    const wrappedPrompt = buildCodexPrompt(input, this.config);
    const args = ['--cwd', input.cwd, ...this.getPermissionArgs()];
    if (this.config.codexModel) {
      args.push('--model', this.config.codexModel);
    }
    if (this.config.taskTimeoutSec > 0) {
      args.push('--timeout', String(this.config.taskTimeoutSec));
    }
    args.push('--format', 'json', 'codex', '-s', sessionName, wrappedPrompt);

    let streamedText = '';
    let rpcError: string | undefined;

    const wallTimeoutMs =
      this.config.taskTimeoutSec > 0 ? (this.config.taskTimeoutSec + 30) * 1000 : 0;

    const res = await this.runProcess(this.config.acpxBin, args, {
      cwd: input.cwd,
      timeoutMs: wallTimeoutMs,
      idleTimeoutMs: this.config.idleTimeoutSec * 1000,
      signal: input.signal,
      onIdleExtended: () => input.onProgress?.({ statusLine: '后台子任务仍在运行中，继续等待完成...' }),
      onStdoutLine: (rawLine) => {
        const line = rawLine.trim();
        if (!line.startsWith('{')) return;

        let parsed: AcpxJsonRpcLine;
        try {
          parsed = JSON.parse(line) as AcpxJsonRpcLine;
        } catch {
          return;
        }

        if (parsed.error) {
          rpcError = formatAcpxRpcError(parsed.error);
          return;
        }

        const update = parsed.params?.update;
        if (!update) return;

        if (update.sessionUpdate === 'tool_call') {
          const label = update.title || update.name || 'tool';
          input.onProgress?.({ toolEvent: label });
        } else if (
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content?.type === 'text' &&
          typeof update.content.text === 'string'
        ) {
          streamedText += update.content.text;
          input.onProgress?.({ partialText: streamedText });
        }
      },
    });

    if (res.aborted || res.timedOut) {
      return {
        ok: false, aborted: res.aborted, timedOut: res.timedOut, timeoutKind: res.timeoutKind,
        replyText: '', streamedText,
      };
    }

    const finalText = streamedText.trim();
    if (res.exitCode === 0 && !rpcError) {
      return {
        ok: true, aborted: false, timedOut: false, streamedText,
        replyText: finalText || '（Codex 已执行完成，但未返回文本内容）',
      };
    }

    const detail = rpcError || res.stderr.trim() || finalText || res.stdout.trim() || `exitCode=${res.exitCode}`;
    return { ok: false, aborted: false, timedOut: false, replyText: '', streamedText, detail };
  }
}

import type { ProgressStyle } from './config.js';
import type { ProgressStep } from './runners/process-utils.js';

export function formatElapsedDuration(elapsedSec: number): string {
  const sec = Math.max(0, Math.round(elapsedSec));
  if (sec < 60) return `${sec}秒`;
  if (sec < 3600) {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem === 0 ? `${mins}分钟` : `${mins}分${rem}秒`;
  }
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  return mins === 0 ? `${hours}小时` : `${hours}小时${mins}分`;
}

export interface FriendlyErrorCardInput {
  style: ProgressStyle;
  botName: string;
  rawError: string;
  elapsedSec: number;
  lastStage?: string;
  chatType?: 'p2p' | 'group';
  queuedAfter?: number;
}

export interface FriendlyErrorCardResult {
  body: string;
  footer: string;
  template: 'red' | 'orange' | 'grey';
}

export function renderFriendlyErrorCard(input: FriendlyErrorCardInput): FriendlyErrorCardResult {
  const { botName, rawError, chatType, queuedAfter = 0 } = input;
  const duration = formatElapsedDuration(input.elapsedSec);
  if (input.style === 'technical') {
    return {
      body: `❌ **${botName} 执行出错**：\n\n\`\`\`text\n${rawError}\n\`\`\``,
      footer: `❌ 失败 · 用时 ${duration}`,
      template: 'red',
    };
  }

  const lastStage = input.lastStage?.trim();
  const resumeHint = chatType === 'group'
    ? `回复 \`@${botName} 继续\` 即可接着处理`
    : '直接回复「继续」即可接着处理';
  const timeout = /超时/.test(rawError);
  const idleTimeout = timeout && /(无任何输出|无输出|判定.*卡死|idle)/i.test(rawError);
  const wallTimeout = timeout && /(总耗时超过|超过.*上限)/.test(rawError);
  const lines: string[] = [];
  let footer: string;
  let template: FriendlyErrorCardResult['template'];

  if (/\/stop|已中断|已被用户/i.test(rawError)) {
    lines.push('⏹️ **任务已按你的指令取消**');
    if (lastStage) lines.push(`> 取消前停在：${lastStage}`);
    footer = `⏹️ 已取消 · 用时 ${duration}`;
    template = 'grey';
  } else if (idleTimeout || wallTimeout) {
    if (idleTimeout) {
      lines.push('⏱️ **当前任务等待超时，已自动暂停**', '后台长时间未返回新进展，为避免一直卡住已自动中止。');
    } else {
      lines.push('⏱️ **当前任务耗时超过上限，已自动暂停**', '单次任务运行时间达到上限，已自动暂停并保留当前进度。');
    }
    if (lastStage) lines.push(`> 中止前停在：${lastStage}`);
    const retryHint = idleTimeout ? '（若任务较重，也可拆分后重试）' : '';
    lines.push(`💡 会话上下文已保留，${resumeHint}${retryHint}。`);
    footer = `⏱️ 已超时暂停 · 用时 ${duration}`;
    template = 'orange';
  } else {
    const summary = rawError.trim().replace(/\s+/g, ' ');
    const conciseError = summary.length > 300 ? `${summary.slice(0, 297).trimEnd()}...` : summary;
    lines.push(`❌ **${botName} 处理任务时遇到异常**`);
    if (lastStage) lines.push(`> 发生阶段：${lastStage}`);
    lines.push(`> 错误摘要：${conciseError}`, '💡 可以重试该指令，或发送 `/status` 检查当前环境。');
    footer = `❌ 执行异常 · 用时 ${duration}`;
    template = 'red';
  }

  if (queuedAfter > 0) lines.push(`📌 队列里还有 **${queuedAfter}** 条待处理消息，稍后会自动接着执行。`);
  return { body: lines.join('\n\n'), footer, template };
}

export function describeFriendlyAction(rawToolEvent: string): string {
  const event = rawToolEvent.trim().replace(
    /^mcp_[a-z0-9-]+_[a-z0-9-]+_(?=(?:run_checks|batch_search|fast_read_slices|fast_quick_outline|read_slices|quick_outline)\b)/i,
    '',
  );
  // Match the tool label first so command arguments and paths cannot select another tool category.
  if (/^(?:write_file|edit_file|apply_edits|replace_file_content|multi_replace_file_content|apply_patch|apply patch|(?:write|edit) file)\b/i.test(event)) {
    return /\.(pdf|docx|xlsx|pptx|html)\b/i.test(event) ? '正在生成文档与页面' : '正在整理和编写内容';
  }
  if (/^(?:read_file|view_file|fast_read_slices|fast_quick_outline|read_slices|quick_outline|find_by_name|grep_search|list_dir|batch_search|read files?|list files|search for)\b/i.test(event)) {
    return '正在查阅相关资料';
  }
  if (/^(?:search_web|read_url_content|web_search)\b/i.test(event)) return '正在联网检索资料';
  if (/^(?:manage_task|schedule)\b/i.test(event)) return '正在跟进后台制作进度';
  if (/^(?:invoke_subagent|send_message)\b/i.test(event)) return '正在协同处理子任务';

  const commandLabel = /^(?:run_command|run_checks|exec_command|command_execution|shell(?:_command)?|terminal|run|execute|command)\b/i;
  const shellHint = /^`?(?:[^\s`]*\/)?(?:bash|zsh|sh|fish|pwsh|git|ls|cat|rg|npm|node|acpx|codex|dws|dingtalk|pytest|jest|vitest|agent-browser|playwright|weasyprint|chrome|wkhtmltopdf|soffice|libreoffice|pandoc)\b/i;
  if (commandLabel.test(event) || shellHint.test(event)) {
    if (/acpx|codex/i.test(event)) return '正在后台制作成品（较复杂，可能需要几分钟）';
    if (/\bdws\b|dingtalk/i.test(event)) return '正在读取或同步钉钉信息';
    if (/\b(?:ssh|sshpass|scp|rsync|nginx|systemctl|docker|deploy)\b/i.test(event)) return '正在连接服务器并处理部署配置';
    if (/pytest|jest|vitest|npm\s+test|node\s+--test|agent-browser|playwright|screenshot|verify|\bcurl\b/i.test(event)) {
      return '正在自查与验证成品效果';
    }
    if (/weasyprint|chrome|wkhtmltopdf|soffice|libreoffice|pandoc|\bpdf\b/i.test(event)) return '正在排版并导出文件';
    return '正在处理本地文件与任务';
  }
  return '正在处理任务细节';
}

export function formatStepChecklist(steps: ProgressStep[]): string {
  const icons = { done: '✅', in_progress: '🔄', pending: '⬜', skipped: '⏭️', failed: '⚠️' };
  return steps.map((step) => `- ${icons[step.status]} ${step.title}`).join('\n');
}

export function renderFriendlyProgressBody(opts: {
  statusLine?: string;
  focus?: string;
  steps?: ProgressStep[];
  toolEvents: string[];
  partialText: string;
  elapsedSec: number;
  livePreviewLimit: number;
}): string {
  const cleanPartial = opts.partialText.trim();
  const activeStep = opts.steps?.find((step) => step.status === 'in_progress')?.title.trim();
  const hasUnfinishedSteps = opts.steps?.some((step) => step.status === 'in_progress' || step.status === 'pending');
  const focusHeadline = opts.focus?.trim() || activeStep;
  const parts: string[] = [];
  if (cleanPartial) {
    const preview = cleanPartial.length > opts.livePreviewLimit
      ? `...(前文已省略)...\n${cleanPartial.slice(-opts.livePreviewLimit)}`
      : cleanPartial;
    if (!opts.steps?.length || !hasUnfinishedSteps) {
      return `> ✍️ 正在整理最终回复...\n\n${preview} ▌`;
    }
    parts.push(
      `⏳ 当前正在：**${focusHeadline || '推进任务中'}**`,
      `**任务进度**\n${formatStepChecklist(opts.steps)}`,
      `> ${preview} ▌`,
    );
  } else {
    const phases = [...new Set(opts.toolEvents.slice().reverse().map(describeFriendlyAction))].slice(0, 3).reverse();
    if (focusHeadline) {
      parts.push(`⏳ 当前正在：**${focusHeadline}**`);
    } else {
      const action = phases.at(-1) ?? (opts.statusLine || '正在思考和梳理思路...');
      parts.push(`⏳ ${action.endsWith('...') || action.endsWith('）') ? action : `${action}...`}`);
    }
    if (opts.steps?.length) {
      parts.push(`**任务进度**\n${formatStepChecklist(opts.steps)}`);
    } else if (phases.length >= 2) {
      parts.push(`**当前进展**\n${phases.map((phase) => `- ${phase}`).join('\n')}`);
    }
  }
  if (opts.elapsedSec >= 90) {
    parts.push('> 任务较复杂，正在后台持续处理中，做好后会直接发消息通知你，可以先忙别的。');
  }
  return parts.join('\n\n');
}

export const APPEND_ONLY_INITIAL_PROGRESS = '> ✨ **已收到任务，正在处理中** · 发送 `/stop` 可随时取消';
export const APPEND_ONLY_KEEPALIVE_SCHEDULE_MS = [60_000, 120_000, 300_000] as const;
export const APPEND_ONLY_MAX_KEEPALIVES_PER_PHASE = 3;
export const APPEND_ONLY_KEEPALIVE_MS = APPEND_ONLY_KEEPALIVE_SCHEDULE_MS[0];

export interface AppendOnlyProgressInput {
  style: 'friendly' | 'technical';
  statusLine?: string;
  focus?: string;
  steps?: ProgressStep[];
  toolEvents: string[];
  partialText: string;
  elapsedSec: number;
  nowMs: number;
}

const STEP_DONE_PREFIXES: Partial<Record<ProgressStep['status'], string>> = {
  done: '✅ 已完成：',
  failed: '⚠️ 遇到问题：',
  skipped: '⏭️ 已跳过：',
};

/**
 * Maintains a strictly append-only markdown progress log for channels whose
 * streaming card API (such as DingTalk AI Card) only appends character deltas.
 */
export class AppendOnlyProgressLog {
  private readonly initialText: string;
  private text: string;
  private lastAppendAt: number;
  private planShown = false;
  private progressHeaderShown = false;
  private readonly reportedStepStates = new Map<string, ProgressStep['status']>();
  private lastActiveLabel = '';
  private lastToolEvent = '';
  private lastToolAction = '';
  private writingNoted = false;
  private reassured = false;
  private capNoted = false;
  private quietKeepAliveCount = 0;

  constructor(startedAt: number, initialText = APPEND_ONLY_INITIAL_PROGRESS) {
    this.initialText = initialText;
    this.text = initialText;
    this.lastAppendAt = startedAt;
  }

  get currentText(): string {
    return this.text;
  }

  reset(nowMs: number): string {
    this.text = this.initialText;
    this.lastAppendAt = nowMs;
    this.planShown = false;
    this.progressHeaderShown = false;
    this.reportedStepStates.clear();
    this.lastActiveLabel = '';
    this.lastToolEvent = '';
    this.lastToolAction = '';
    this.writingNoted = false;
    this.reassured = false;
    this.capNoted = false;
    this.quietKeepAliveCount = 0;
    return this.text;
  }

  private appendEntry(line: string): void {
    const cleanLine = line.trim();
    if (!cleanLine) return;
    if (!this.progressHeaderShown) {
      this.text += '\n\n**执行进展**';
      this.progressHeaderShown = true;
    }
    this.text += `\n\n${cleanLine}`;
  }

  advance(opts: AppendOnlyProgressInput): { changed: boolean; text: string } {
    const before = this.text;
    const duration = formatElapsedDuration(opts.elapsedSec);
    const beforeReal = this.text;

    if (!this.planShown && opts.steps && opts.steps.length > 0) {
      this.planShown = true;
      const list = opts.steps.map((step, idx) => `${idx + 1}. ${step.title.trim()}`).join('\n');
      this.text += `\n\n**任务计划**\n${list}`;
    }

    for (const step of opts.steps ?? []) {
      const prefix = STEP_DONE_PREFIXES[step.status];
      if (!prefix) continue;
      const title = step.title.trim();
      if (!title || this.reportedStepStates.get(title) === step.status) continue;
      this.reportedStepStates.set(title, step.status);
      this.appendEntry(`${prefix}${title} · ${duration}`);
    }

    const activeStep = opts.steps?.find((step) => step.status === 'in_progress')?.title.trim() || '';
    const focusHeadline = opts.focus?.trim() || activeStep;
    const latestTool = opts.toolEvents.at(-1)?.trim() || '';

    if (opts.style === 'technical') {
      if (focusHeadline && focusHeadline !== this.lastActiveLabel) {
        this.lastActiveLabel = focusHeadline;
        this.appendEntry(`🔄 **${focusHeadline}** · ${duration}`);
      }
      if (latestTool && latestTool !== this.lastToolEvent) {
        this.lastToolEvent = latestTool;
        this.appendEntry(`🔧 \`${latestTool}\` · ${duration}`);
      }
    } else if (focusHeadline) {
      if (focusHeadline !== this.lastActiveLabel) {
        this.lastActiveLabel = focusHeadline;
        this.lastToolAction = latestTool ? describeFriendlyAction(latestTool) : '';
        this.appendEntry(`🔄 **${focusHeadline}** · ${duration}`);
      } else if (latestTool) {
        const action = describeFriendlyAction(latestTool);
        if (action && action !== this.lastToolAction) {
          this.lastToolAction = action;
          this.appendEntry(`↳ ${action} · ${duration}`);
        }
      }
    } else if (latestTool) {
      const action = describeFriendlyAction(latestTool);
      if (action && action !== this.lastToolAction) {
        this.lastToolAction = action;
        this.lastActiveLabel = action;
        this.appendEntry(`🔄 ${action} · ${duration}`);
      }
    }

    const hasUnfinishedSteps = Boolean(
      opts.steps?.some((step) => step.status === 'in_progress' || step.status === 'pending'),
    );
    if (!this.writingNoted && opts.partialText.trim() && !hasUnfinishedSteps) {
      this.writingNoted = true;
      this.appendEntry(`✍️ 正在整理最终回复... · ${duration}`);
    }

    if (this.text !== beforeReal) this.quietKeepAliveCount = 0;

    if (!this.reassured && opts.elapsedSec >= 90) {
      this.reassured = true;
      this.appendEntry('> 💡 任务较复杂，正在后台持续处理中，完成后会自动发消息通知你，可以先忙别的。');
    }

    if (this.text === before && this.quietKeepAliveCount < APPEND_ONLY_MAX_KEEPALIVES_PER_PHASE) {
      const waitMs = APPEND_ONLY_KEEPALIVE_SCHEDULE_MS[this.quietKeepAliveCount]
        ?? APPEND_ONLY_KEEPALIVE_SCHEDULE_MS[APPEND_ONLY_KEEPALIVE_SCHEDULE_MS.length - 1];
      if (opts.nowMs - this.lastAppendAt >= waitMs) {
        if (this.quietKeepAliveCount === 0) {
          this.appendEntry(focusHeadline
            ? `⏱️ 仍在推进「${focusHeadline}」· 已用时 ${duration}`
            : `⏱️ 正在分析需求并推进处理 · 已用时 ${duration}`);
        } else {
          this.appendEntry(`⏱️ 后台仍在持续处理，完成后会自动更新结果 · 已用时 ${duration}`);
        }
        this.quietKeepAliveCount += 1;
      }
    }

    const changed = this.text !== before;
    if (changed) {
      this.lastAppendAt = opts.nowMs;
    }
    return { changed, text: this.text };
  }

  appendMergeNotice(): string {
    this.appendEntry('> 📎 已合并后续补充内容，正在一并处理...');
    this.lastAppendAt = Date.now();
    return this.text;
  }

  appendCapNotice(elapsedSec: number): string {
    if (!this.capNoted) {
      this.capNoted = true;
      const duration = formatElapsedDuration(elapsedSec);
      this.appendEntry(`> ⏱️ 任务仍在后台处理中，完成后将直接更新最终结果 · 已用时 ${duration}`);
    }
    return this.text;
  }
}

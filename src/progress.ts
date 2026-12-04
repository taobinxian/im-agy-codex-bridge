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

export const APPEND_ONLY_INITIAL_PROGRESS = '⏳ 已收到，正在处理中（发送 `/stop` 可随时取消）';
export const APPEND_ONLY_KEEPALIVE_MS = 30_000;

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

const STEP_STATUS_ICONS: Record<ProgressStep['status'], string> = {
  done: '✅',
  in_progress: '🔄',
  pending: '⬜',
  skipped: '⏭️',
  failed: '⚠️',
};

/**
 * Maintains a strictly append-only markdown progress log for channels whose
 * streaming card API (such as DingTalk AI Card) only appends character deltas.
 */
export class AppendOnlyProgressLog {
  private text = APPEND_ONLY_INITIAL_PROGRESS;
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

  constructor(startedAt: number) {
    this.lastAppendAt = startedAt;
  }

  get currentText(): string {
    return this.text;
  }

  reset(nowMs: number): string {
    this.text = APPEND_ONLY_INITIAL_PROGRESS;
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
    return this.text;
  }

  private appendBullet(line: string): void {
    const cleanLine = line.trim();
    if (!cleanLine) return;
    if (!this.progressHeaderShown) {
      this.text += '\n\n**实时进展**';
      this.progressHeaderShown = true;
    }
    this.text += `\n${cleanLine}`;
  }

  advance(opts: AppendOnlyProgressInput): { changed: boolean; text: string } {
    const before = this.text;
    const duration = formatElapsedDuration(opts.elapsedSec);

    if (!this.planShown && opts.steps && opts.steps.length > 0) {
      this.planShown = true;
      if (!this.progressHeaderShown) {
        const list = opts.steps.map((step, idx) => `${idx + 1}. ${step.title.trim()}`).join('\n');
        this.text += `\n\n**计划步骤**\n${list}`;
      } else {
        const inline = opts.steps.map((step, idx) => `${idx + 1}.${step.title.trim()}`).join(' / ');
        this.appendBullet(`- 📋 已规划 ${opts.steps.length} 个步骤：${inline}（${duration}）`);
      }
    }

    for (const step of opts.steps ?? []) {
      if (step.status !== 'done' && step.status !== 'failed' && step.status !== 'skipped') continue;
      const title = step.title.trim();
      if (!title || this.reportedStepStates.get(title) === step.status) continue;
      this.reportedStepStates.set(title, step.status);
      this.appendBullet(`- ${STEP_STATUS_ICONS[step.status]} ${title}（${duration}）`);
    }

    const activeStep = opts.steps?.find((step) => step.status === 'in_progress')?.title.trim() || '';
    const focusHeadline = opts.focus?.trim() || activeStep;
    const latestTool = opts.toolEvents.at(-1)?.trim() || '';

    if (opts.style === 'technical') {
      if (focusHeadline && focusHeadline !== this.lastActiveLabel) {
        this.lastActiveLabel = focusHeadline;
        this.appendBullet(`- 🔄 ${focusHeadline}（${duration}）`);
      }
      if (latestTool && latestTool !== this.lastToolEvent) {
        this.lastToolEvent = latestTool;
        this.appendBullet(`- 🔧 \`${latestTool}\`（${duration}）`);
      }
    } else if (focusHeadline) {
      if (focusHeadline !== this.lastActiveLabel) {
        this.lastActiveLabel = focusHeadline;
        this.lastToolAction = latestTool ? describeFriendlyAction(latestTool) : '';
        this.appendBullet(`- 🔄 **${focusHeadline}**（${duration}）`);
      } else if (latestTool) {
        const action = describeFriendlyAction(latestTool);
        if (action && action !== this.lastToolAction) {
          this.lastToolAction = action;
          this.appendBullet(`- ▸ ${action}（${duration}）`);
        }
      }
    } else if (latestTool) {
      const action = describeFriendlyAction(latestTool);
      if (action && action !== this.lastToolAction) {
        this.lastToolAction = action;
        this.lastActiveLabel = action;
        this.appendBullet(`- 🔄 ${action}（${duration}）`);
      }
    }

    const hasUnfinishedSteps = Boolean(
      opts.steps?.some((step) => step.status === 'in_progress' || step.status === 'pending'),
    );
    if (!this.writingNoted && opts.partialText.trim() && !hasUnfinishedSteps) {
      this.writingNoted = true;
      this.appendBullet(`- ✍️ 正在整理最终回复...（${duration}）`);
    }

    if (!this.reassured && opts.elapsedSec >= 90) {
      this.reassured = true;
      this.appendBullet(`- 💡 任务较复杂，正在后台持续处理中，做好后会直接发消息通知你，可以先忙别的。（${duration}）`);
    }

    if (this.text === before && opts.nowMs - this.lastAppendAt >= APPEND_ONLY_KEEPALIVE_MS) {
      this.appendBullet(
        focusHeadline
          ? `- ⏳ 仍在推进「${focusHeadline}」（已用时 ${duration}）`
          : `- ⏳ 仍在后台处理中（已用时 ${duration}）`,
      );
    }

    const changed = this.text !== before;
    if (changed) {
      this.lastAppendAt = opts.nowMs;
    }
    return { changed, text: this.text };
  }

  appendCapNotice(elapsedSec: number): string {
    if (!this.capNoted) {
      this.capNoted = true;
      const duration = formatElapsedDuration(elapsedSec);
      this.appendBullet(`- ⏳ 任务仍在后台处理中，完成后将直接更新最终结果（已用时 ${duration}）`);
    }
    return this.text;
  }
}

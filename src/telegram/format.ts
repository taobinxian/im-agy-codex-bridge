import type { MarkdownCardOptions } from '../channels/types.js';

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(text: string): string {
  return text.replace(/"/g, '&quot;');
}

/**
 * Converts Markdown-ish agent output into Telegram Bot API HTML parse_mode markup.
 */
export function markdownToTelegramHtml(markdown: string, opts?: MarkdownCardOptions): string {
  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];

  let text = markdown.replace(/```[^\n`]*\r?\n([\s\S]*?)```|```([\s\S]*?)```/g, (_m, body1?: string, body2?: string) => {
    const code = (body1 ?? body2 ?? '').replace(/\n$/, '');
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeTelegramHtml(code)}</code></pre>`);
    return `\u0000TGCB_${idx}\u0000`;
  });

  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeTelegramHtml(code)}</code>`);
    return `\u0000TGIC_${idx}\u0000`;
  });

  text = escapeTelegramHtml(text);

  // Markdown links: [label](https://...)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    return `<a href="${escapeHtmlAttr(url)}">${label}</a>`;
  });

  // Headings: # Title -> <b>Title</b>
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

  // Blockquotes (escaped > becomes &gt;)
  text = text.replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>');
  text = text.replace(/<\/blockquote>\n<blockquote>/g, '\n');

  // Bold: **text**
  text = text.replace(/\*\*([^\n*]+?)\*\*/g, '<b>$1</b>');

  // Restore inline code and code blocks.
  text = text.replace(/\u0000TGIC_(\d+)\u0000/g, (_m, idxStr: string) => {
    return inlineCodes[Number.parseInt(idxStr, 10)] ?? '';
  });
  text = text.replace(/\u0000TGCB_(\d+)\u0000/g, (_m, idxStr: string) => {
    return codeBlocks[Number.parseInt(idxStr, 10)] ?? '';
  });

  const parts: string[] = [];
  if (opts?.title) {
    parts.push(`<b>${escapeTelegramHtml(opts.title)}</b>`);
  }
  if (text.trim()) {
    parts.push(text.trim());
  }
  if (opts?.footer) {
    parts.push(`<i>${escapeTelegramHtml(opts.footer)}</i>`);
  }
  return parts.join('\n\n');
}

export function buildPlainTelegramFallback(markdown: string, opts?: MarkdownCardOptions): string {
  const parts: string[] = [];
  if (opts?.title) parts.push(opts.title);
  if (markdown.trim()) parts.push(markdown.trim());
  if (opts?.footer) parts.push(opts.footer);
  return parts.join('\n\n');
}

import { splitCodeSpans } from '../mentions.js';

export function formatWeixinText(markdown: string, footer?: string, agentPrefix?: string): string {
  const plain = (text: string): string => splitCodeSpans(text).map(({ isCode, text: segment }) => {
    if (isCode) return segment;
    return segment
      .replace(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm, '$1')
      .replace(/!?\[([^\]\n]*)\]\(([^\s)]+(?:\([^\s()]*\)[^\s)]*)*)\)/g, '$1 ($2)')
      .replace(/\*\*\*([^*\n]+)\*\*\*|___([^_\n]+)___/g, '$1$2')
      .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, '$1$2')
      .replace(/\*([^*\n]+)\*|(?<![\p{L}\p{N}])_([^_\n]+)_(?![\p{L}\p{N}])/gu, '$1$2');
  }).join('').trim();

  const body = [plain(markdown), footer ? plain(footer) : ''].filter(Boolean).join('\n\n');
  return agentPrefix && body ? `${agentPrefix.trimEnd()}\n${body}` : body;
}

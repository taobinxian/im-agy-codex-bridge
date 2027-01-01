import type { MarkdownCardOptions } from './channels/types.js';
import type { BotId } from './config.js';
import { splitCodeSpans } from './mentions.js';

export const ROLES = {
  P01: { code: 'P01', shortName: '司南', defaultLabel: '总控与监工', emoji: '🧭', template: 'blue' },
  P02: { code: 'P02', shortName: '听风', defaultLabel: '情报选题', emoji: '📡', template: 'turquoise' },
  P03: { code: 'P03', shortName: '墨白', defaultLabel: '内容工坊', emoji: '✍️', template: 'indigo' },
  P04: { code: 'P04', shortName: '天工', defaultLabel: '工程与台账', emoji: '🛠️', template: 'wathet' },
  P05: { code: 'P05', shortName: '明镜', defaultLabel: '验收与查岗', emoji: '🔍', template: 'orange' },
  P06: { code: 'P06', shortName: '立信', defaultLabel: '后勤与交付', emoji: '📋', template: 'green' },
  P07: { code: 'P07', shortName: '书童', defaultLabel: '家庭伴读', emoji: '📚', template: 'turquoise' },
} as const;

export type RoleCode = keyof typeof ROLES;

function shortAction(action = ''): string {
  return [...action.replace(/[\p{Cc}\s]+/gu, ' ').trim()].slice(0, 24).join('');
}

export function formatRoleCardTitle(code: RoleCode, customAction?: string): string {
  const role = ROLES[code];
  return `${role.emoji} ${code} ${role.shortName} · ${shortAction(customAction) || role.defaultLabel}`;
}

export function extractRoleDirective(text: string, isStreaming = false): {
  roleCode?: RoleCode;
  customLabel?: string;
  cardTitle?: string;
  template?: MarkdownCardOptions['template'];
  cleanedText: string;
} {
  let roleCode: RoleCode | undefined;
  let customLabel: string | undefined;
  const cleanedText = splitCodeSpans(text).map((segment, index, segments) => {
    if (segment.isCode) return segment.text;
    let prose = segment.text;
    const last = index === segments.length - 1;
    if (isStreaming && last) {
      const pending = prose.match(/\[[^\[\]\r\n]*$/)?.[0];
      if (pending && ('[ROLE:'.startsWith(pending.toUpperCase()) || /^\[ROLE:/i.test(pending))) {
        prose = prose.slice(0, -pending.length);
      }
    }
    return prose.replace(/^[ \t]*\[ROLE:(P0[1-7])(?::([^\]\r\n]+))?\][ \t]*(\r?\n)?/gim,
      (full, code: string, action: string | undefined, newline: string | undefined, offset: number) => {
        if (offset === 0 && index > 0) return full;
        if ((offset || index) && !newline && !(last && offset + full.length === prose.length)) return full;
        if (!roleCode) {
          roleCode = code.toUpperCase() as RoleCode;
          customLabel = shortAction(action) || undefined;
        }
        return '';
      });
  }).join('').trim();
  if (!roleCode) return { cleanedText };
  return {
    roleCode, ...(customLabel && { customLabel }), cleanedText,
    cardTitle: formatRoleCardTitle(roleCode, customLabel), template: ROLES[roleCode].template,
  };
}

export function logStarshipRole(roleCode: RoleCode, params: {
  targetBot: BotId; turnSource?: 'chat' | 'cron'; chatId: string; chatType: 'p2p' | 'group';
}): void {
  // Never log user prompts, probe data or model-generated labels.
  const shortTitle = formatRoleCardTitle(roleCode);
  console.log(`${new Date().toISOString()} [StarshipRole] role=${roleCode} bot=${params.targetBot} source=${params.turnSource ?? 'chat'} chat=${params.chatId} (${params.chatType}) title=${JSON.stringify(shortTitle)}`);
}

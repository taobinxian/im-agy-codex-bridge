import type { BotId } from '../config.js';
import type { AtReplacement } from '../mentions.js';

export type ChannelKind = 'feishu' | 'telegram' | 'dingtalk' | 'weixin' | 'wecom';

export interface IncomingMention {
  key: string;
  openId?: string;
  name: string;
}

export interface IncomingMessage {
  channel?: ChannelKind;
  botId: BotId;
  messageId: string;
  createdAtMs?: number;
  chatId: string;
  chatType: 'p2p' | 'group';
  orgCorpId?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  senderType: string;
  senderOpenId?: string;
  senderUnionId?: string;
  senderUserId?: string;
  senderDisplayName?: string;
  messageType: string;
  text: string;
  // Current utterance before quotes and attachment descriptions. Empty means no user text.
  rawUserText?: string;
  rawAudioFiles?: Array<{ filePath: string; durationText?: string }>;
  mentionedSelf: boolean;
  mentions: IncomingMention[];
}

export interface MarkdownCardOptions {
  title?: string;
  template?: 'blue' | 'wathet' | 'turquoise' | 'green' | 'yellow' | 'orange' | 'red' | 'grey' | 'indigo';
  footer?: string;
}

export interface SendMarkdownCardOptions extends MarkdownCardOptions {
  replyToMessageId?: string;
}

export interface SendLocalFileResult {
  ok: boolean;
  messageId?: string;
  error?: string;
}

export interface BotMessenger {
  readonly id: BotId;
  readonly channel?: ChannelKind;
  readonly openId?: string;
  readonly username?: string;
  readonly displayName: string;
  readonly maxChunkChars?: number;
  readonly supportsCardEdit?: boolean;
  readonly appendOnlyCardStream?: boolean;
  readonly suppressInitialProgressMessage?: boolean;
  sendTyping?(chatId: string, active: boolean): Promise<void>;
  formatAtMentions?(text: string, replacements: AtReplacement[]): string;
  sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string[]>;
  sendGroupAtNotice?(
    chatId: string,
    opts: { atUsers: Array<{ userId: string; name?: string }>; atAll?: boolean; replyText?: string },
  ): Promise<string[]>;
  sendMarkdownCard(
    chatId: string,
    markdown: string,
    opts?: SendMarkdownCardOptions,
  ): Promise<string[]>;
  updateMarkdownCard(
    messageId: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<boolean>;
  sendLocalFile(
    chatId: string,
    rawPath: string,
    replyToMessageId?: string,
  ): Promise<SendLocalFileResult>;
  addReaction(messageId: string, emojiType?: string): Promise<string | undefined>;
  removeReaction(messageId: string, reactionId: string | undefined): Promise<void>;
}

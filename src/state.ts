import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BotId } from './config.js';

const execFileAsync = promisify(execFile);

export interface RecentMessage {
  senderName: string;
  senderRole: 'user' | BotId | 'system';
  text: string;
  timestamp: string;
}

export interface SessionState {
  cwd: string;
  agyConversationId?: string;
  codexSessionEpoch: number;
  recentMessages: RecentMessage[];
}

export interface MessageRoute {
  sessionKey: string;
  targetBot: BotId;
  agyConversationId?: string;
  codexSessionKey?: string;
  codexEpoch?: number;
  updatedAt: string;
}

interface PersistedState {
  version: 1;
  sessions: Record<string, SessionState>;
  messageRoutes?: Record<string, MessageRoute>;
}

const MAX_RECENT_MESSAGES = 15;
const MAX_MESSAGE_ROUTES = 200;

export class StateStore {
  private readonly filePath: string;
  private readonly defaultCwd: string;
  private state: PersistedState;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, defaultCwd: string) {
    this.filePath = path.resolve(filePath);
    this.defaultCwd = defaultCwd;
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): PersistedState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { version: 1, sessions: {} };
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return {
          version: 1,
          sessions: parsed.sessions as Record<string, SessionState>,
          messageRoutes: parsed.messageRoutes,
        };
      }
    } catch (err) {
      console.warn(`[StateStore] Failed to load state file ${this.filePath}, starting fresh:`, err);
    }
    return { version: 1, sessions: {} };
  }

  getMessageRoute(messageId: string | undefined): MessageRoute | undefined {
    const routes = this.state.messageRoutes;
    return messageId && routes && Object.hasOwn(routes, messageId) ? routes[messageId] : undefined;
  }

  async recordMessageRoutes(messageIds: string[], route: Omit<MessageRoute, 'updatedAt'>): Promise<void> {
    const routes = this.state.messageRoutes ??= {};
    const updatedAt = new Date().toISOString();
    for (const id of messageIds) {
      if (id) routes[id] = { ...route, updatedAt };
    }
    const ids = Object.keys(routes);
    if (ids.length > MAX_MESSAGE_ROUTES) {
      ids.sort((a, b) => routes[a].updatedAt.localeCompare(routes[b].updatedAt));
      for (const id of ids.slice(0, -MAX_MESSAGE_ROUTES)) delete routes[id];
    }
    await this.save();
  }

  getSession(sessionKey: string): SessionState {
    let existing = this.state.sessions[sessionKey];
    if (!existing) {
      existing = {
        cwd: this.defaultCwd,
        codexSessionEpoch: 1,
        recentMessages: [],
      };
      this.state.sessions[sessionKey] = existing;
    }
    return existing;
  }

  async setCwd(sessionKey: string, nextCwd: string): Promise<SessionState> {
    const session = this.getSession(sessionKey);
    session.cwd = nextCwd;
    session.codexSessionEpoch += 1;
    await this.save();
    return session;
  }

  async setAgyConversationId(sessionKey: string, conversationId: string | undefined): Promise<void> {
    const session = this.getSession(sessionKey);
    session.agyConversationId = conversationId;
    await this.save();
  }

  async setCodexSessionEpoch(sessionKey: string, epoch: number): Promise<void> {
    const session = this.getSession(sessionKey);
    session.codexSessionEpoch = epoch;
    await this.save();
  }

  async resetSession(sessionKey: string): Promise<SessionState> {
    const session = this.getSession(sessionKey);
    session.agyConversationId = undefined;
    session.codexSessionEpoch += 1;
    session.recentMessages = [];
    await this.save();
    return session;
  }

  async appendMessage(sessionKey: string, message: RecentMessage): Promise<void> {
    const session = this.getSession(sessionKey);
    session.recentMessages.push({
      ...message,
      text: message.text.slice(0, 1200),
    });
    if (session.recentMessages.length > MAX_RECENT_MESSAGES) {
      session.recentMessages = session.recentMessages.slice(-MAX_RECENT_MESSAGES);
    }
    await this.save();
  }

  async save(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2);
    this.writeQueue = this.writeQueue.then(async () => {
      const dir = path.dirname(this.filePath);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpPath, snapshot, 'utf8');
      await fs.promises.rename(tmpPath, this.filePath);
    });
    return this.writeQueue;
  }
}

export async function listCodexProjectRoots(): Promise<string[]> {
  const dbPath = path.join(os.homedir(), '.codex', 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(
      'python3',
      [
        '-c',
        [
          'import os, sqlite3, sys',
          'p = sys.argv[1]',
          'con = sqlite3.connect("file:" + p + "?mode=ro", uri=True)',
          'for (row,) in con.execute("SELECT DISTINCT path FROM project_roots ORDER BY path"):',
          '    print(row)',
        ].join('\n'),
        dbPath,
      ],
      { timeout: 5000 },
    );
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

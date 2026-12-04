import { type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  ChatMessage,
  InteractionReply,
  MessageAttachment,
  ProviderStatus,
  SessionSummary,
} from '@deskpilot/protocol';
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import { buildPromptWithAttachments } from '../media.js';
import { getCliVersion, resolveCliBinary, spawnResolvedCli, type ResolvedCli } from '../utils/cliSpawn.js';

interface GeminiChatFile {
  sessionId?: string;
  projectHash?: string;
  startTime?: string;
  lastUpdated?: string;
  messages?: Array<{
    id?: string;
    timestamp?: string;
    type?: string;
    content?: string | Array<{ text?: string }>;
    thoughts?: Array<{ subject?: string; description?: string }>;
    toolCalls?: Array<{
      id?: string;
      name?: string;
      args?: unknown;
      result?: unknown;
      status?: string;
    }>;
  }>;
}

export class GeminiAdapter implements AgentAdapter {
  readonly id = 'gemini' as const;
  readonly displayName = 'Gemini CLI';

  private resolved: ResolvedCli | null = null;
  private version?: string;
  private reason?: string;
  private events: AdapterEvents | null = null;
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly sessionFiles = new Map<string, string>();
  private readonly memoryMessages = new Map<string, ChatMessage[]>();
  private readonly activeProcs = new Map<string, ChildProcess>();

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    this.resolved = resolveCliBinary('gemini');
    if (!this.resolved) {
      this.reason = '未检测到 gemini CLI，安装 @google/gemini-cli 并登录后即可自动启用';
      return;
    }
    this.version = getCliVersion(this.resolved);
  }

  async dispose(): Promise<void> {
    for (const proc of this.activeProcs.values()) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.activeProcs.clear();
  }

  getStatus(): ProviderStatus {
    return {
      id: this.id,
      displayName: this.displayName,
      available: Boolean(this.resolved),
      connected: Boolean(this.resolved),
      version: this.version,
      reason: this.reason,
      capabilities: {
        streaming: true,
        approvals: false,
        userInput: false,
        createSession: true,
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async listSessions(limit = 20): Promise<SessionSummary[]> {
    this.scanLocalSessions(limit * 2);
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    this.scanLocalSessions(50);
    const filePath = this.sessionFiles.get(sessionId);
    const diskMessages = filePath ? parseGeminiSessionMessages(filePath, sessionId) : [];
    const memMessages = this.memoryMessages.get(sessionId) || [];

    const byId = new Map<string, ChatMessage>();
    for (const m of diskMessages) byId.set(m.id, m);
    for (const m of memMessages) byId.set(m.id, m);

    const messages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    const summary = this.sessions.get(sessionId) || {
      id: sessionId,
      provider: this.id,
      title: messages.find((m) => m.role === 'user')?.content.slice(0, 60) || 'Gemini 会话',
      cwd: process.cwd(),
      status: this.activeProcs.has(sessionId) ? 'running' : 'idle',
      createdAt: messages[0]?.createdAt || Date.now(),
      updatedAt: messages[messages.length - 1]?.createdAt || Date.now(),
      pendingInteractionCount: 0,
    };

    return {
      session: summary,
      messages,
      pendingInteractions: [],
    };
  }

  async createSession(options: {
    cwd?: string;
    prompt?: string;
    model?: string;
  }): Promise<SessionSummary> {
    if (!this.resolved) {
      throw new Error(this.reason || 'Gemini CLI is not installed.');
    }
    const tempId = `gemini-${crypto.randomUUID()}`;
    const now = Date.now();
    const summary: SessionSummary = {
      id: tempId,
      provider: this.id,
      title: options.prompt?.trim().slice(0, 60) || '新 Gemini 会话',
      cwd: options.cwd || process.cwd(),
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      model: options.model,
      pendingInteractionCount: 0,
    };
    this.sessions.set(tempId, summary);
    this.memoryMessages.set(tempId, []);

    if (options.prompt?.trim()) {
      await this.sendPrompt(tempId, options.prompt.trim(), { cwd: summary.cwd, isNew: true });
    }
    return this.sessions.get(tempId) || summary;
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { cwd?: string; isNew?: boolean; attachments?: MessageAttachment[] },
  ): Promise<void> {
    if (!this.resolved) {
      throw new Error(this.reason || 'Gemini CLI is not installed.');
    }
    if (this.activeProcs.has(sessionId)) {
      throw new Error('该 Gemini 会话正在执行中，请等待完成或先停止当前任务。');
    }

    const existing = this.sessions.get(sessionId);
    const cwd = options?.cwd || existing?.cwd || process.cwd();
    const now = Date.now();
    const attachments = options?.attachments?.length ? options.attachments : undefined;
    const displayText = prompt.trim();
    const promptForCli = buildPromptWithAttachments(prompt, attachments);

    const userMsg: ChatMessage = {
      id: `user-${crypto.randomUUID()}`,
      sessionId,
      role: 'user',
      content: displayText,
      createdAt: now,
      attachments,
    };
    this.appendMemoryMessage(sessionId, userMsg);
    this.events?.onMessageUpsert(this.id, sessionId, userMsg);

    const titleFallback = displayText || attachments?.[0]?.name || '附件消息';
    const summary: SessionSummary = {
      id: sessionId,
      provider: this.id,
      title:
        !existing || existing.title === '新 Gemini 会话'
          ? titleFallback.slice(0, 60)
          : existing.title,
      cwd,
      status: 'running',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      model: existing?.model,
      pendingInteractionCount: 0,
    };
    this.sessions.set(sessionId, summary);
    this.events?.onSessionUpdated(summary);

    const args = ['-p', promptForCli, '--output-format', 'stream-json'];
    const canResume = !options?.isNew && !sessionId.startsWith('gemini-');
    if (canResume) {
      args.push('--resume', sessionId);
    }
    if (existing?.model) {
      args.push('-m', existing.model);
    }

    const child = spawnResolvedCli(this.resolved, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.activeProcs.set(sessionId, child);

    const assistantMsgId = `gemini-asst-${crypto.randomUUID()}`;
    let assistantText = '';
    let stderrText = '';

    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
        const chunk = ev.content;
        if (ev.delta) {
          assistantText += chunk;
          this.events?.onMessageDelta(this.id, sessionId, assistantMsgId, 'assistant', chunk);
        } else {
          assistantText = chunk;
          const msg: ChatMessage = {
            id: assistantMsgId,
            sessionId,
            role: 'assistant',
            content: assistantText,
            createdAt: Date.now(),
            streaming: true,
          };
          this.appendMemoryMessage(sessionId, msg);
          this.events?.onMessageUpsert(this.id, sessionId, msg);
        }
      } else if (ev.type === 'tool_use') {
        const toolMsg: ChatMessage = {
          id: String(ev.tool_id || `tool-${crypto.randomUUID()}`),
          sessionId,
          role: 'tool',
          content: '',
          createdAt: Date.now(),
          streaming: true,
          tool: {
            name: String(ev.tool_name || 'Tool'),
            status: 'running',
            input: ev.parameters ? JSON.stringify(ev.parameters, null, 2) : undefined,
          },
        };
        this.appendMemoryMessage(sessionId, toolMsg);
        this.events?.onMessageUpsert(this.id, sessionId, toolMsg);
      } else if (ev.type === 'tool_result') {
        const toolMsg: ChatMessage = {
          id: String(ev.tool_id || `tool-${crypto.randomUUID()}`),
          sessionId,
          role: 'tool',
          content: typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output || ''),
          createdAt: Date.now(),
          streaming: false,
          tool: {
            name: String(ev.tool_name || 'Tool'),
            status: ev.status === 'error' ? 'failed' : 'completed',
            output: typeof ev.output === 'string' ? ev.output : undefined,
          },
        };
        this.appendMemoryMessage(sessionId, toolMsg);
        this.events?.onMessageUpsert(this.id, sessionId, toolMsg);
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    child.on('exit', (code, signal) => {
      this.activeProcs.delete(sessionId);
      const isError = code !== 0 && !signal;
      if (isError && stderrText.trim()) {
        const errMsg: ChatMessage = {
          id: `err-${crypto.randomUUID()}`,
          sessionId,
          role: 'system',
          content: `Gemini CLI 执行失败 (exit ${code}): ${stderrText.trim().slice(0, 600)}`,
          createdAt: Date.now(),
        };
        this.appendMemoryMessage(sessionId, errMsg);
        this.events?.onMessageUpsert(this.id, sessionId, errMsg);
      } else if (assistantText) {
        const finalMsg: ChatMessage = {
          id: assistantMsgId,
          sessionId,
          role: 'assistant',
          content: assistantText,
          createdAt: Date.now(),
          streaming: false,
        };
        this.appendMemoryMessage(sessionId, finalMsg);
        this.events?.onMessageUpsert(this.id, sessionId, finalMsg);
      }

      const curr = this.sessions.get(sessionId);
      if (curr) {
        const updated: SessionSummary = {
          ...curr,
          status: isError ? 'error' : 'idle',
          updatedAt: Date.now(),
        };
        this.sessions.set(sessionId, updated);
        this.events?.onSessionUpdated(updated);
        if (!signal) {
          this.events?.onNotification(
            isError ? 'turn_failed' : 'turn_completed',
            this.id,
            sessionId,
            `${isError ? '任务失败' : '任务完成'}：${updated.title}`,
            isError ? stderrText.trim().slice(0, 120) || '执行出错' : 'Gemini CLI 已完成回复',
          );
        }
      }
      this.scanLocalSessions(30);
    });
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const proc = this.activeProcs.get(sessionId);
    if (proc) {
      proc.kill();
      this.activeProcs.delete(sessionId);
    }
  }

  async respondInteraction(_reply: InteractionReply): Promise<void> {
    throw new Error('Gemini CLI stream-json 模式暂不支持交互式审批回传。');
  }

  private appendMemoryMessage(sessionId: string, msg: ChatMessage): void {
    const list = this.memoryMessages.get(sessionId) || [];
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      list[idx] = msg;
    } else {
      list.push(msg);
    }
    this.memoryMessages.set(sessionId, list);
  }

  private scanLocalSessions(limit: number): void {
    const geminiRoot = path.join(os.homedir(), '.gemini');
    const tmpRoot = path.join(geminiRoot, 'tmp');
    if (!fs.existsSync(tmpRoot)) return;

    // Reverse map from slug -> project path using ~/.gemini/projects.json
    const slugToPath = new Map<string, string>();
    const projectsJsonPath = path.join(geminiRoot, 'projects.json');
    if (fs.existsSync(projectsJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(projectsJsonPath, 'utf8')) as {
          projects?: Record<string, string>;
        };
        for (const [projPath, slug] of Object.entries(parsed.projects || {})) {
          slugToPath.set(slug, projPath);
        }
      } catch {
        // ignore
      }
    }

    const files: Array<{ filePath: string; mtimeMs: number; projectCwd?: string }> = [];
    try {
      for (const projEntry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
        if (!projEntry.isDirectory()) continue;
        const projDir = path.join(tmpRoot, projEntry.name);
        const chatsDir = path.join(projDir, 'chats');
        if (!fs.existsSync(chatsDir)) continue;

        let projectCwd = slugToPath.get(projEntry.name);
        const rootMarker = path.join(projDir, '.project_root');
        if (!projectCwd && fs.existsSync(rootMarker)) {
          try {
            const rawRoot = fs.readFileSync(rootMarker, 'utf8').trim();
            if (rawRoot) projectCwd = rawRoot;
          } catch {
            // ignore
          }
        }

        for (const f of fs.readdirSync(chatsDir, { withFileTypes: true })) {
          if (!f.isFile() || (!f.name.endsWith('.json') && !f.name.endsWith('.jsonl'))) continue;
          const full = path.join(chatsDir, f.name);
          const stat = fs.statSync(full);
          files.push({ filePath: full, mtimeMs: stat.mtimeMs, projectCwd });
        }
      }
    } catch {
      return;
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of files.slice(0, limit)) {
      const parsed = readGeminiSessionSummary(item.filePath, item.mtimeMs, item.projectCwd);
      if (!parsed) continue;
      this.sessionFiles.set(parsed.id, item.filePath);
      this.sessions.set(parsed.id, {
        ...parsed,
        status: this.activeProcs.has(parsed.id) ? 'running' : 'idle',
      });
    }
  }
}

function loadGeminiChatFile(filePath: string): GeminiChatFile | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;

    if (filePath.endsWith('.jsonl')) {
      const lines = raw.split(/\r?\n/).filter((l) => l.trim());
      const chat: GeminiChatFile = { messages: [] };
      for (const line of lines) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (obj.$set && typeof obj.$set === 'object') {
          const patch = obj.$set as Record<string, unknown>;
          if (typeof patch.lastUpdated === 'string') chat.lastUpdated = patch.lastUpdated;
          continue;
        }
        if (typeof obj.sessionId === 'string' && !obj.type) {
          chat.sessionId = obj.sessionId;
          if (typeof obj.projectHash === 'string') chat.projectHash = obj.projectHash;
          if (typeof obj.startTime === 'string') chat.startTime = obj.startTime;
          if (typeof obj.lastUpdated === 'string') chat.lastUpdated = obj.lastUpdated;
          continue;
        }
        if (typeof obj.type === 'string') {
          chat.messages!.push(obj as NonNullable<GeminiChatFile['messages']>[number]);
        }
      }
      return chat;
    }

    return JSON.parse(raw) as GeminiChatFile;
  } catch {
    return null;
  }
}

function isGeminiSystemContextMessage(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('<session_context>') || trimmed.startsWith('<system_context>');
}

export function readGeminiSessionSummary(
  filePath: string,
  mtimeMs: number,
  projectCwd?: string,
): SessionSummary | null {
  const data = loadGeminiChatFile(filePath);
  if (!data) return null;

  const sessionId =
    data.sessionId || path.basename(filePath).replace(/\.jsonl?$/i, '');
  const firstUser = (data.messages || []).find((m) => {
    if (m.type !== 'user') return false;
    const text = extractGeminiContentText(m.content);
    return Boolean(text) && !isGeminiSystemContextMessage(text);
  });
  const title = extractGeminiContentText(firstUser?.content)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!title) return null;

  const createdAt = data.startTime ? Date.parse(data.startTime) || mtimeMs : mtimeMs;
  const updatedAt = data.lastUpdated ? Date.parse(data.lastUpdated) || mtimeMs : mtimeMs;
  return {
    id: sessionId,
    provider: 'gemini',
    title,
    cwd: projectCwd || process.cwd(),
    status: 'idle',
    createdAt,
    updatedAt,
    pendingInteractionCount: 0,
    preview: title,
  };
}

export function parseGeminiSessionMessages(filePath: string, sessionId: string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const data = loadGeminiChatFile(filePath);
  if (!data) return messages;

  let seq = 0;
  for (const m of data.messages || []) {
    const ts = m.timestamp ? Date.parse(m.timestamp) || Date.now() : Date.now();
    const baseId = m.id || `gemini-${++seq}`;
    const text = extractGeminiContentText(m.content);

    if (m.type === 'user' && text && !isGeminiSystemContextMessage(text)) {
      messages.push({ id: baseId, sessionId, role: 'user', content: text, createdAt: ts });
    } else if (m.type === 'gemini') {
      if (m.thoughts && m.thoughts.length > 0) {
        const thoughtText = m.thoughts
          .map((t) => [t.subject, t.description].filter(Boolean).join(': '))
          .join('\n');
        if (thoughtText) {
          messages.push({
            id: `${baseId}-thought`,
            sessionId,
            role: 'reasoning',
            content: thoughtText,
            createdAt: ts,
          });
        }
      }
      for (const tc of m.toolCalls || []) {
        messages.push({
          id: tc.id || `${baseId}-tool-${++seq}`,
          sessionId,
          role: 'tool',
          content: typeof tc.result === 'string' ? tc.result : tc.result ? JSON.stringify(tc.result) : '',
          createdAt: ts,
          tool: {
            name: tc.name || 'Tool',
            status: tc.status === 'error' ? 'failed' : 'completed',
            input: tc.args ? JSON.stringify(tc.args, null, 2) : undefined,
          },
        });
      }
      if (text) {
        messages.push({ id: baseId, sessionId, role: 'assistant', content: text, createdAt: ts });
      }
    }
  }
  return messages;
}

function extractGeminiContentText(
  content: string | Array<{ text?: string }> | undefined,
): string {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  return content
    .map((p) => p.text || '')
    .join('\n')
    .trim();
}

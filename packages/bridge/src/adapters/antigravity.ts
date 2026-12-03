import { type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  ChatMessage,
  InteractionReply,
  ProviderStatus,
  SessionSummary,
} from '@deskpilot/protocol';
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import { discoverCodexSshHosts, type CodexSshHostSpec } from './codex.js';
import {
  getCliVersion,
  resolveCliBinary,
  spawnResolvedCli,
  type ResolvedCli,
} from '../utils/cliSpawn.js';

interface AgyTranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  thinking?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
  truncated_fields?: string[];
}

interface DiscoveredAgySession {
  id: string;
  rawId: string;
  remoteHost?: string;
  origin: 'cli' | 'desktop';
  transcriptPath: string;
  fullTranscriptPath?: string;
  mtimeMs: number;
  size: number;
  summary: SessionSummary;
}

interface RemoteAgyHostState {
  spec: CodexSshHostSpec;
  reachable: boolean;
  hasBrain: boolean;
  agyPath?: string;
  agyVersion?: string;
  lastScanAt: number;
}

interface RemoteScanItem {
  id: string;
  origin: 'cli' | 'desktop';
  transcriptPath: string;
  fullTranscriptPath?: string;
  mtimeMs: number;
  size: number;
  unchanged?: boolean;
  compactText?: string;
}

interface RemoteTranscriptPayload {
  mtimeMs: number;
  size: number;
  compact: string;
  full?: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTINUATION_MARKER_PREFIX = '[DESKPILOT_CONTINUATION:';
const LEGACY_CONTINUATION_PREFIX = '以下是之前 Antigravity 桌面端会话的最近上下文';
const REMOTE_SCAN_TTL_MS = 4_000;

export function encodeAntigravitySessionId(
  remoteHost: string | undefined,
  rawSessionId: string,
): string {
  return remoteHost ? `ssh::${remoteHost}::${rawSessionId}` : rawSessionId;
}

export function decodeAntigravitySessionId(sessionId: string): {
  remoteHost?: string;
  rawSessionId: string;
} {
  if (sessionId.startsWith('ssh::')) {
    const rest = sessionId.slice(5);
    const sep = rest.indexOf('::');
    if (sep > 0) {
      return {
        remoteHost: rest.slice(0, sep),
        rawSessionId: rest.slice(sep + 2),
      };
    }
  }
  return { rawSessionId: sessionId };
}

function getAgyLinksPath(): string {
  return path.join(os.homedir(), '.deskpilot', 'agy-links.json');
}

function loadAgyLinks(): Record<string, string> {
  try {
    const p = getAgyLinksPath();
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

function saveAgyLinks(map: Map<string, string>): void {
  try {
    const p = getAgyLinksPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const obj: Record<string, string> = {};
    for (const [k, v] of map.entries()) obj[k] = v;
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

export function resolveAgyBinary(): ResolvedCli | null {
  const fromPath = resolveCliBinary('agy');
  if (fromPath) return fromPath;

  const fallbacks: string[] = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      fallbacks.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    }
    fallbacks.push(path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  } else {
    fallbacks.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    fallbacks.push('/usr/local/bin/agy');
  }

  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return {
        command: candidate,
        argsPrefix: [],
        resolvedPath: candidate,
      };
    }
  }
  return null;
}

function buildSshBaseArgs(spec: CodexSshHostSpec): string[] {
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=30',
  ];
  if (spec.sshPort) {
    args.push('-p', String(spec.sshPort));
  }
  args.push(spec.alias, 'sh -s');
  return args;
}

function runSshScript(
  sshBin: ResolvedCli,
  spec: CodexSshHostSpec,
  script: string,
  timeoutMs = 15_000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawnResolvedCli(sshBin, buildSshBaseArgs(spec), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`SSH timeout (${spec.alias})`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });

    child.stdin?.end(script, 'utf8');
  });
}

function extractLastJsonLine<T>(stdout: string): T | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      return JSON.parse(line) as T;
    } catch {
      // continue searching backwards
    }
  }
  return null;
}

interface AgyWatcherState {
  fsWatcher?: fs.FSWatcher;
  timer: NodeJS.Timeout;
  inFlight?: boolean;
  lastSize: number;
  lastMtimeMs: number;
  signatures: Map<string, string>;
  wasRunning: boolean;
}

export interface AntigravityAdapterOptions {
  extraSshHosts?: string[];
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity';

  private resolved: ResolvedCli | null = null;
  private sshBin: ResolvedCli | null = null;
  private version?: string;
  private reason?: string;
  private events: AdapterEvents | null = null;
  private readonly extraSshHosts: string[];
  private readonly remoteHosts = new Map<string, RemoteAgyHostState>();
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly discovered = new Map<string, DiscoveredAgySession>();
  private readonly memoryMessages = new Map<string, ChatMessage[]>();
  private readonly activeProcs = new Map<string, ChildProcess>();
  // Maps a public session ID (local or ssh::<host>::<id>) to a raw CLI conversation ID on that same host
  private readonly cliConversationMap = new Map<string, string>();
  private readonly watchers = new Map<string, AgyWatcherState>();

  constructor(options?: AntigravityAdapterOptions) {
    this.extraSshHosts = options?.extraSshHosts || [];
  }

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    const savedLinks = loadAgyLinks();
    for (const [desktopId, cliId] of Object.entries(savedLinks)) {
      this.cliConversationMap.set(desktopId, cliId);
    }

    this.resolved = resolveAgyBinary();
    this.sshBin = resolveCliBinary('ssh');

    if (this.resolved) {
      this.version = getCliVersion(this.resolved);
      this.scanLocalSessions(60);
    } else {
      this.reason =
        '未检测到 Antigravity CLI (agy)，请运行官方安装脚本安装后即可自动启用';
    }

    const sshSpecs = discoverCodexSshHosts(this.extraSshHosts);
    if (this.sshBin && sshSpecs.length > 0) {
      for (const spec of sshSpecs) {
        this.remoteHosts.set(spec.alias, {
          spec,
          reachable: false,
          hasBrain: false,
          lastScanAt: 0,
        });
      }
      await Promise.all(
        Array.from(this.remoteHosts.values()).map(async (hostState) => {
          await this.probeRemoteHost(hostState);
          if (hostState.reachable && hostState.hasBrain) {
            await this.scanRemoteHostSessions(hostState, 60, true);
          }
        }),
      );
    }

    this.events?.onStatusChange(this.getStatus());
  }

  async dispose(): Promise<void> {
    for (const sessionId of Array.from(this.watchers.keys())) {
      this.unwatchSession(sessionId);
    }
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
    const reachableRemotes = Array.from(this.remoteHosts.values()).filter(
      (h) => h.reachable && (h.hasBrain || Boolean(h.agyPath)),
    );
    const localAvailable = Boolean(this.resolved);
    const anyAvailable = localAvailable || reachableRemotes.length > 0;

    const versionParts: string[] = [];
    if (this.version) {
      versionParts.push(`agy ${this.version}`);
    } else if (localAvailable) {
      versionParts.push('agy');
    }
    if (reachableRemotes.length > 0) {
      const labels = reachableRemotes.map((h) =>
        h.agyPath ? h.spec.displayName : `${h.spec.displayName}(只读)`,
      );
      versionParts.push(`SSH: ${labels.join(', ')}`);
    }

    return {
      id: this.id,
      displayName: this.displayName,
      available: anyAvailable,
      connected: anyAvailable,
      version: versionParts.length > 0 ? versionParts.join(' · ') : undefined,
      reason: anyAvailable ? undefined : this.reason,
      capabilities: {
        streaming: true,
        approvals: false,
        userInput: false,
        createSession: localAvailable || reachableRemotes.some((h) => Boolean(h.agyPath)),
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async listSessions(limit = 100): Promise<SessionSummary[]> {
    this.scanLocalSessions(Math.max(limit * 2, 100));
    await this.scanAllRemoteHosts(Math.max(limit, 60), false);
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    const { remoteHost } = decodeAntigravitySessionId(sessionId);
    if (remoteHost) {
      return this.getRemoteHistory(sessionId, remoteHost);
    }

    this.scanLocalSessions(100);
    const meta = this.discovered.get(sessionId);
    const diskMessages = meta
      ? parseAntigravityTranscriptMessages(
          meta.transcriptPath,
          sessionId,
          meta.fullTranscriptPath,
        )
      : [];

    // Merge messages from any linked agy CLI continuation session seamlessly
    const linkedCliId = this.cliConversationMap.get(sessionId);
    const linkedMeta =
      linkedCliId && linkedCliId !== sessionId ? this.discovered.get(linkedCliId) : undefined;
    const linkedMessages = linkedMeta
      ? parseAntigravityTranscriptMessages(
          linkedMeta.transcriptPath,
          sessionId,
          linkedMeta.fullTranscriptPath,
          'cont-',
        )
      : [];

    const memMessages = this.memoryMessages.get(sessionId) || [];

    const byId = new Map<string, ChatMessage>();
    for (const m of diskMessages) byId.set(m.id, m);
    for (const m of linkedMessages) byId.set(m.id, m);
    for (const m of memMessages) byId.set(m.id, m);

    const messages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    const summary = this.sessions.get(sessionId) || {
      id: sessionId,
      provider: this.id,
      title: messages.find((m) => m.role === 'user')?.content.slice(0, 60) || 'Antigravity 会话',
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
    remoteHost?: string;
  }): Promise<SessionSummary> {
    const remoteHost = options.remoteHost?.trim() || undefined;
    if (remoteHost) {
      const hostState = await this.ensureRemoteAgyReady(remoteHost);
      const rawLocalId = `agy-new-${crypto.randomUUID().slice(0, 8)}`;
      const publicId = encodeAntigravitySessionId(hostState.spec.alias, rawLocalId);
      const now = Date.now();
      const summary: SessionSummary = {
        id: publicId,
        provider: this.id,
        title: options.prompt?.trim().slice(0, 60) || '新 Antigravity 会话',
        cwd: options.cwd || '~',
        remoteHost: hostState.spec.alias,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        model: options.model,
        pendingInteractionCount: 0,
      };
      this.sessions.set(publicId, summary);
      this.memoryMessages.set(publicId, []);

      if (options.prompt?.trim()) {
        await this.sendPrompt(publicId, options.prompt.trim(), { cwd: summary.cwd });
      }
      return this.sessions.get(publicId) || summary;
    }

    if (!this.resolved) {
      throw new Error(this.reason || 'Antigravity CLI (agy) is not installed.');
    }
    const localId = `agy-new-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const summary: SessionSummary = {
      id: localId,
      provider: this.id,
      title: options.prompt?.trim().slice(0, 60) || '新 Antigravity 会话',
      cwd: options.cwd || process.cwd(),
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      model: options.model,
      pendingInteractionCount: 0,
    };
    this.sessions.set(localId, summary);
    this.memoryMessages.set(localId, []);

    if (options.prompt?.trim()) {
      await this.sendPrompt(localId, options.prompt.trim(), { cwd: summary.cwd });
    }
    return this.sessions.get(localId) || summary;
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { cwd?: string },
  ): Promise<void> {
    const { remoteHost, rawSessionId } = decodeAntigravitySessionId(sessionId);
    if (this.activeProcs.has(sessionId)) {
      throw new Error('该 Antigravity 会话正在执行中，请等待完成或先停止当前任务。');
    }

    let remoteHostState: RemoteAgyHostState | null = null;
    if (remoteHost) {
      remoteHostState = await this.ensureRemoteAgyReady(remoteHost);
    } else if (!this.resolved) {
      throw new Error(this.reason || 'Antigravity CLI (agy) is not installed.');
    }

    const existing = this.sessions.get(sessionId);
    const meta = this.discovered.get(sessionId);
    const cwd = options?.cwd || existing?.cwd || (remoteHost ? '~' : process.cwd());
    const now = Date.now();

    const userMsg: ChatMessage = {
      id: `user-${crypto.randomUUID()}`,
      sessionId,
      role: 'user',
      content: prompt,
      createdAt: now,
    };
    this.appendMemoryMessage(sessionId, userMsg);
    this.events?.onMessageUpsert(this.id, sessionId, userMsg);

    const summary: SessionSummary = {
      id: sessionId,
      provider: this.id,
      title:
        !existing || existing.title === '新 Antigravity 会话'
          ? prompt.slice(0, 60)
          : existing.title,
      cwd,
      remoteHost,
      status: 'running',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      model: existing?.model,
      pendingInteractionCount: 0,
    };
    this.sessions.set(sessionId, summary);
    this.events?.onSessionUpdated(summary);

    // Determine whether we can resume an existing agy CLI conversation directly,
    // or seed a linked CLI continuation from a Desktop conversation's recent transcript.
    let cliConvId = this.cliConversationMap.get(sessionId);
    if (!cliConvId && meta?.origin === 'cli') {
      cliConvId = rawSessionId;
    }

    let effectivePrompt = prompt;
    if (!cliConvId && meta?.origin === 'desktop') {
      let recent: ChatMessage[] = [];
      if (remoteHostState) {
        const fetched = await this.fetchRemoteTranscript(remoteHostState, meta);
        if (fetched) {
          recent = parseAntigravityTranscriptContent(fetched.compact, sessionId, fetched.full)
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .slice(-6);
        }
      } else {
        recent = parseAntigravityTranscriptMessages(
          meta.transcriptPath,
          sessionId,
          meta.fullTranscriptPath,
        )
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .slice(-6);
      }

      if (recent.length > 0) {
        const recap = recent
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 600)}`)
          .join('\n\n');
        effectivePrompt = `${CONTINUATION_MARKER_PREFIX}${sessionId}]\n${LEGACY_CONTINUATION_PREFIX}，请基于此上下文继续回答用户的最新消息：\n\n${recap}\n\n---\n用户最新消息：\n${prompt}`;
      }
      const hintMsg: ChatMessage = {
        id: `agy-bridge-note-${sessionId}`,
        sessionId,
        role: 'system',
        content: remoteHost
          ? `提示：远端 Antigravity 桌面端与 CLI 会话库隔离，本次追问由 ${remoteHost} 上的 agy 接力执行并保留在 DeskPilot 中。`
          : '提示：Antigravity 桌面端与 CLI 会话库隔离，本次追问由本机 agy 接力执行并保留在 DeskPilot 中（不会反向写入桌面端窗口）。',
        createdAt: now - 1,
      };
      this.appendMemoryMessage(sessionId, hintMsg);
      this.events?.onMessageUpsert(this.id, sessionId, hintMsg);
    }

    const args = ['--print', effectivePrompt, '--output-format', 'stream-json'];
    if (cliConvId) {
      args.push('--conversation', cliConvId);
    }
    if (existing?.model) {
      args.push('--model', existing.model);
    }

    let child: ChildProcess;
    if (remoteHostState) {
      child = this.spawnRemoteAgy(remoteHostState, cwd, args);
    } else {
      child = spawnResolvedCli(this.resolved!, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    this.activeProcs.set(sessionId, child);

    const assistantMsgId = `agy-asst-${crypto.randomUUID()}`;
    const reasoningMsgId = `agy-think-${crypto.randomUUID()}`;
    let assistantText = '';
    let reasoningText = '';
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

      if (ev.event === 'init') {
        const realConvId = typeof ev.conversation_id === 'string' ? ev.conversation_id : undefined;
        if (realConvId) {
          this.cliConversationMap.set(sessionId, realConvId);
          saveAgyLinks(this.cliConversationMap);
        }
        const initObj = ev.init as { model?: string; cwd?: string } | undefined;
        const cur = this.sessions.get(sessionId);
        if (cur && initObj) {
          const updated: SessionSummary = {
            ...cur,
            model: initObj.model || cur.model,
            cwd: initObj.cwd || cur.cwd,
          };
          this.sessions.set(sessionId, updated);
          this.events?.onSessionUpdated(updated);
        }
      } else if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
        const su = ev.step_update as {
          step_type?: string;
          state?: string;
          text_delta?: string;
          thinking_delta?: string;
          tool_name?: string;
          step_index?: number;
        };

        if (typeof su.thinking_delta === 'string' && su.thinking_delta) {
          reasoningText += su.thinking_delta;
          this.events?.onMessageDelta(
            this.id,
            sessionId,
            reasoningMsgId,
            'reasoning',
            su.thinking_delta,
          );
        }

        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
          assistantText += su.text_delta;
          this.events?.onMessageDelta(
            this.id,
            sessionId,
            assistantMsgId,
            'assistant',
            su.text_delta,
          );
        } else if (
          su.step_type &&
          su.step_type !== 'user_input' &&
          su.step_type !== 'agent_response' &&
          su.tool_name
        ) {
          const toolId = `agy-tool-${su.step_index ?? crypto.randomUUID()}`;
          const toolMsg: ChatMessage = {
            id: toolId,
            sessionId,
            role: 'tool',
            content: typeof su.text_delta === 'string' ? su.text_delta : '',
            createdAt: Date.now(),
            streaming: su.state !== 'DONE',
            tool: {
              name: su.tool_name,
              status: su.state === 'DONE' ? 'completed' : 'running',
            },
          };
          this.appendMemoryMessage(sessionId, toolMsg);
          this.events?.onMessageUpsert(this.id, sessionId, toolMsg);
        }
      } else if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
        const resObj = ev.result as {
          conversation_id?: string;
          status?: string;
          response?: string;
          error?: string;
        };
        if (resObj.conversation_id) {
          this.cliConversationMap.set(sessionId, resObj.conversation_id);
          saveAgyLinks(this.cliConversationMap);
        }
        if (typeof resObj.response === 'string' && resObj.response.trim() && !assistantText.trim()) {
          assistantText = resObj.response;
        }
        if (reasoningText.trim()) {
          const thinkMsg: ChatMessage = {
            id: reasoningMsgId,
            sessionId,
            role: 'reasoning',
            content: reasoningText.trim(),
            createdAt: Date.now(),
            streaming: false,
          };
          this.appendMemoryMessage(sessionId, thinkMsg);
          this.events?.onMessageUpsert(this.id, sessionId, thinkMsg);
        }
        if (assistantText.trim()) {
          const finalMsg: ChatMessage = {
            id: assistantMsgId,
            sessionId,
            role: 'assistant',
            content: assistantText.trim(),
            createdAt: Date.now(),
            streaming: false,
          };
          this.appendMemoryMessage(sessionId, finalMsg);
          this.events?.onMessageUpsert(this.id, sessionId, finalMsg);
        }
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
          content: `Antigravity CLI${remoteHost ? ` (${remoteHost})` : ''} 执行失败 (exit ${code}): ${stderrText.trim().slice(0, 600)}`,
          createdAt: Date.now(),
        };
        this.appendMemoryMessage(sessionId, errMsg);
        this.events?.onMessageUpsert(this.id, sessionId, errMsg);
      } else if (assistantText.trim()) {
        const finalMsg: ChatMessage = {
          id: assistantMsgId,
          sessionId,
          role: 'assistant',
          content: assistantText.trim(),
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
            isError ? stderrText.trim().slice(0, 120) || '执行出错' : 'Antigravity 已完成回复',
          );
        }
      }

      if (remoteHostState) {
        void this.scanRemoteHostSessions(remoteHostState, 40, true);
      } else {
        this.scanLocalSessions(40);
      }
    });
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const proc = this.activeProcs.get(sessionId);
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      proc.kill();
      this.activeProcs.delete(sessionId);
    }
  }

  async respondInteraction(_reply: InteractionReply): Promise<void> {
    throw new Error('Antigravity CLI print 模式暂不支持交互式审批回传。');
  }

  watchSession(sessionId: string): void {
    if (this.watchers.has(sessionId)) return;
    const { remoteHost } = decodeAntigravitySessionId(sessionId);
    if (remoteHost) {
      this.watchRemoteSession(sessionId, remoteHost);
      return;
    }

    if (!this.discovered.has(sessionId)) {
      this.scanLocalSessions(80);
    }
    const meta = this.discovered.get(sessionId);
    if (!meta || !fs.existsSync(meta.transcriptPath)) return;

    const initialStat = fs.statSync(meta.transcriptPath);
    const initialMsgs = parseAntigravityTranscriptMessages(
      meta.transcriptPath,
      sessionId,
      meta.fullTranscriptPath,
    );
    const signatures = new Map<string, string>();
    for (const m of initialMsgs) {
      signatures.set(m.id, messageSignature(m));
    }

    const state: AgyWatcherState = {
      timer: setInterval(() => this.syncWatchedTranscript(sessionId), 1200),
      lastSize: initialStat.size,
      lastMtimeMs: initialStat.mtimeMs,
      signatures,
      wasRunning: this.sessions.get(sessionId)?.status === 'running',
    };

    try {
      const logsDir = path.dirname(meta.transcriptPath);
      state.fsWatcher = fs.watch(logsDir, (_eventType, filename) => {
        if (!filename || filename.includes('transcript')) {
          this.syncWatchedTranscript(sessionId);
        }
      });
      state.fsWatcher.on('error', () => {
        // Fallback polling timer remains active
      });
    } catch {
      // Fallback polling timer remains active
    }

    this.watchers.set(sessionId, state);
  }

  unwatchSession(sessionId: string): void {
    const state = this.watchers.get(sessionId);
    if (!state) return;
    clearInterval(state.timer);
    try {
      state.fsWatcher?.close();
    } catch {
      // ignore
    }
    this.watchers.delete(sessionId);
  }

  // ==================== Remote SSH helpers ====================

  private async probeRemoteHost(hostState: RemoteAgyHostState): Promise<void> {
    if (!this.sshBin) return;
    const script = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      'HAS_BRAIN=false',
      'if [ -d "$HOME/.gemini/antigravity/brain" ] || [ -d "$HOME/.gemini/antigravity-cli/brain" ]; then HAS_BRAIN=true; fi',
      'AGY_BIN=$(command -v agy 2>/dev/null || true)',
      'AGY_VER=""',
      'if [ -n "$AGY_BIN" ]; then AGY_VER=$("$AGY_BIN" --version 2>/dev/null | head -n 1 | tr -d "\\r" || true); fi',
      'node -e "console.log(JSON.stringify({hasBrain:process.argv[1]===\'true\',agyPath:process.argv[2]||undefined,agyVersion:process.argv[3]||undefined}))" "$HAS_BRAIN" "$AGY_BIN" "$AGY_VER"',
      '',
    ].join('\n');

    try {
      const res = await runSshScript(this.sshBin, hostState.spec, script, 10_000);
      if (res.code !== 0) {
        hostState.reachable = false;
        return;
      }
      const parsed = extractLastJsonLine<{
        hasBrain?: boolean;
        agyPath?: string;
        agyVersion?: string;
      }>(res.stdout);
      if (!parsed) {
        hostState.reachable = false;
        return;
      }
      hostState.reachable = true;
      hostState.hasBrain = Boolean(parsed.hasBrain);
      hostState.agyPath = parsed.agyPath || undefined;
      hostState.agyVersion = parsed.agyVersion || undefined;
    } catch {
      hostState.reachable = false;
    }
  }

  private async ensureRemoteAgyReady(remoteHost: string): Promise<RemoteAgyHostState> {
    if (!this.sshBin) {
      throw new Error('本机未找到 ssh 命令，无法连接远端 Antigravity 主机。');
    }
    let hostState = this.remoteHosts.get(remoteHost);
    if (!hostState) {
      hostState = {
        spec: { alias: remoteHost, displayName: remoteHost },
        reachable: false,
        hasBrain: false,
        lastScanAt: 0,
      };
      this.remoteHosts.set(remoteHost, hostState);
    }
    if (!hostState.reachable || !hostState.agyPath) {
      await this.probeRemoteHost(hostState);
      this.events?.onStatusChange(this.getStatus());
    }
    if (!hostState.reachable) {
      throw new Error(`无法通过免密 SSH 连接到远端主机 ${remoteHost}。`);
    }
    if (!hostState.agyPath) {
      throw new Error(
        `远端主机 ${remoteHost} 尚未安装 Antigravity CLI (agy)，当前仅支持查看历史与实时监控。在远端执行 "curl -fsSL https://antigravity.google/cli/install.sh | bash" 并完成登录后即可直接远程对话。`,
      );
    }
    return hostState;
  }

  private async scanAllRemoteHosts(limit: number, force: boolean): Promise<void> {
    if (!this.sshBin || this.remoteHosts.size === 0) return;
    await Promise.all(
      Array.from(this.remoteHosts.values()).map(async (hostState) => {
        if (!force && Date.now() - hostState.lastScanAt < REMOTE_SCAN_TTL_MS) {
          return;
        }
        if (!hostState.reachable) {
          await this.probeRemoteHost(hostState);
          if (!hostState.reachable) return;
        }
        await this.scanRemoteHostSessions(hostState, limit, force);
      }),
    );
  }

  private async scanRemoteHostSessions(
    hostState: RemoteAgyHostState,
    limit: number,
    _force: boolean,
  ): Promise<void> {
    if (!this.sshBin) return;
    hostState.lastScanAt = Date.now();

    const knownStats: Record<string, [number, number]> = {};
    for (const meta of this.discovered.values()) {
      if (meta.remoteHost === hostState.spec.alias) {
        knownStats[meta.rawId] = [Math.round(meta.mtimeMs), meta.size];
      }
    }

    const payloadB64 = Buffer.from(
      JSON.stringify({ limit, known: knownStats }),
      'utf8',
    ).toString('base64');

    const remoteNodeScript = `
const fs = require('fs');
const os = require('os');
const path = require('path');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cfg = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
const roots = [
  { dir: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'), origin: 'cli' },
  { dir: path.join(os.homedir(), '.gemini', 'antigravity', 'brain'), origin: 'desktop' },
];
const candidates = [];
for (const root of roots) {
  if (!fs.existsSync(root.dir)) continue;
  try {
    for (const entry of fs.readdirSync(root.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
      const logsDir = path.join(root.dir, entry.name, '.system_generated', 'logs');
      const transcriptPath = path.join(logsDir, 'transcript.jsonl');
      if (!fs.existsSync(transcriptPath)) continue;
      const fullPath = path.join(logsDir, 'transcript_full.jsonl');
      const stat = fs.statSync(transcriptPath);
      candidates.push({
        id: entry.name,
        origin: root.origin,
        transcriptPath,
        fullTranscriptPath: fs.existsSync(fullPath) ? fullPath : undefined,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  } catch {}
}
candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
const seen = new Set();
const out = [];
for (const item of candidates) {
  if (seen.has(item.id)) continue;
  seen.add(item.id);
  if (seen.size > cfg.limit) break;
  const prev = cfg.known[item.id];
  if (prev && prev[0] === Math.round(item.mtimeMs) && prev[1] === item.size) {
    out.push({ ...item, unchanged: true });
    continue;
  }
  try {
    let compactText = '';
    if (item.size <= 1024 * 1024) {
      compactText = fs.readFileSync(item.transcriptPath, 'utf8');
    } else {
      const fd = fs.openSync(item.transcriptPath, 'r');
      const head = Buffer.alloc(256 * 1024);
      const tail = Buffer.alloc(64 * 1024);
      const hRead = fs.readSync(fd, head, 0, head.length, 0);
      const tRead = fs.readSync(fd, tail, 0, tail.length, Math.max(0, item.size - tail.length));
      fs.closeSync(fd);
      compactText = head.subarray(0, hRead).toString('utf8') + '\\n' + tail.subarray(0, tRead).toString('utf8');
    }
    out.push({ ...item, compactText });
  } catch {}
}
process.stdout.write(JSON.stringify(out) + '\\n');
`;

    const shScript = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      `node - "${payloadB64}" <<'__DESKPILOT_SCAN__'`,
      remoteNodeScript,
      '__DESKPILOT_SCAN__',
      '',
    ].join('\n');

    try {
      const res = await runSshScript(this.sshBin, hostState.spec, shScript, 15_000);
      if (res.code !== 0) return;
      const items = extractLastJsonLine<RemoteScanItem[]>(res.stdout);
      if (!Array.isArray(items)) return;

      const linkedRawCliIds = new Set<string>();
      for (const [parentKey, linkedRawId] of this.cliConversationMap.entries()) {
        const decodedParent = decodeAntigravitySessionId(parentKey);
        if (decodedParent.remoteHost === hostState.spec.alias) {
          linkedRawCliIds.add(linkedRawId);
        }
      }

      for (const item of items) {
        const publicId = encodeAntigravitySessionId(hostState.spec.alias, item.id);
        if (item.unchanged && this.discovered.has(publicId)) {
          continue;
        }
        if (typeof item.compactText !== 'string') continue;

        const inspected = inspectAntigravityTranscriptContent(
          item.compactText,
          publicId,
          item.mtimeMs,
          item.origin,
          hostState.spec.alias,
        );
        if (!inspected) continue;

        this.discovered.set(publicId, {
          id: publicId,
          rawId: item.id,
          remoteHost: hostState.spec.alias,
          origin: item.origin,
          transcriptPath: item.transcriptPath,
          fullTranscriptPath: item.fullTranscriptPath,
          mtimeMs: item.mtimeMs,
          size: item.size,
          summary: inspected.summary,
        });

        if (inspected.isContinuation || (item.origin === 'cli' && linkedRawCliIds.has(item.id))) {
          if (inspected.parentSessionId && !this.cliConversationMap.has(inspected.parentSessionId)) {
            this.cliConversationMap.set(inspected.parentSessionId, item.id);
          }
          this.sessions.delete(publicId);
          continue;
        }

        const existing = this.sessions.get(publicId);
        this.sessions.set(publicId, {
          ...inspected.summary,
          status: this.activeProcs.has(publicId)
            ? 'running'
            : existing?.status === 'running'
              ? 'running'
              : 'idle',
        });
      }
    } catch {
      // Ignore transient remote scan failure
    }
  }

  private async fetchRemoteTranscript(
    hostState: RemoteAgyHostState,
    meta: DiscoveredAgySession,
  ): Promise<RemoteTranscriptPayload | null> {
    if (!this.sshBin) return null;
    const payloadB64 = Buffer.from(
      JSON.stringify({
        transcriptPath: meta.transcriptPath,
        fullTranscriptPath: meta.fullTranscriptPath,
      }),
      'utf8',
    ).toString('base64');

    const remoteNodeScript = `
const fs = require('fs');
const cfg = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
if (!fs.existsSync(cfg.transcriptPath)) {
  process.stdout.write(JSON.stringify(null) + '\\n');
  process.exit(0);
}
const stat = fs.statSync(cfg.transcriptPath);
const compact = fs.readFileSync(cfg.transcriptPath, 'utf8');
let full;
if (cfg.fullTranscriptPath && compact.includes('truncated_fields') && fs.existsSync(cfg.fullTranscriptPath)) {
  const fstat = fs.statSync(cfg.fullTranscriptPath);
  if (fstat.size <= 10 * 1024 * 1024) {
    full = fs.readFileSync(cfg.fullTranscriptPath, 'utf8');
  }
}
process.stdout.write(JSON.stringify({ mtimeMs: stat.mtimeMs, size: stat.size, compact, full }) + '\\n');
`;

    const shScript = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      `node - "${payloadB64}" <<'__DESKPILOT_READ__'`,
      remoteNodeScript,
      '__DESKPILOT_READ__',
      '',
    ].join('\n');

    try {
      const res = await runSshScript(this.sshBin, hostState.spec, shScript, 20_000);
      if (res.code !== 0) return null;
      return extractLastJsonLine<RemoteTranscriptPayload>(res.stdout);
    } catch {
      return null;
    }
  }

  private async statRemoteFile(
    hostState: RemoteAgyHostState,
    filePath: string,
  ): Promise<{ mtimeMs: number; size: number } | null> {
    if (!this.sshBin) return null;
    const payloadB64 = Buffer.from(JSON.stringify({ filePath }), 'utf8').toString('base64');
    const shScript = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      `node -e "const fs=require('fs');const p=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8')).filePath;try{const s=fs.statSync(p);console.log(JSON.stringify({mtimeMs:s.mtimeMs,size:s.size}))}catch{console.log('null')}" "${payloadB64}"`,
      '',
    ].join('\n');

    try {
      const res = await runSshScript(this.sshBin, hostState.spec, shScript, 8_000);
      if (res.code !== 0) return null;
      return extractLastJsonLine<{ mtimeMs: number; size: number }>(res.stdout);
    } catch {
      return null;
    }
  }

  private async getRemoteHistory(
    sessionId: string,
    remoteHost: string,
  ): Promise<AdapterSessionHistory> {
    const hostState = this.remoteHosts.get(remoteHost);
    if (hostState && !this.discovered.has(sessionId)) {
      await this.scanRemoteHostSessions(hostState, 80, true);
    }

    const meta = this.discovered.get(sessionId);
    let diskMessages: ChatMessage[] = [];
    if (hostState && meta) {
      const fetched = await this.fetchRemoteTranscript(hostState, meta);
      if (fetched) {
        meta.mtimeMs = fetched.mtimeMs;
        meta.size = fetched.size;
        diskMessages = parseAntigravityTranscriptContent(
          fetched.compact,
          sessionId,
          fetched.full,
        );
      }
    }

    const linkedRawCliId = this.cliConversationMap.get(sessionId);
    const linkedPublicId = linkedRawCliId
      ? encodeAntigravitySessionId(remoteHost, linkedRawCliId)
      : undefined;
    const linkedMeta =
      linkedPublicId && linkedPublicId !== sessionId
        ? this.discovered.get(linkedPublicId)
        : undefined;
    let linkedMessages: ChatMessage[] = [];
    if (hostState && linkedMeta) {
      const fetchedLinked = await this.fetchRemoteTranscript(hostState, linkedMeta);
      if (fetchedLinked) {
        linkedMessages = parseAntigravityTranscriptContent(
          fetchedLinked.compact,
          sessionId,
          fetchedLinked.full,
          'cont-',
        );
      }
    }

    const memMessages = this.memoryMessages.get(sessionId) || [];
    const byId = new Map<string, ChatMessage>();
    for (const m of diskMessages) byId.set(m.id, m);
    for (const m of linkedMessages) byId.set(m.id, m);
    for (const m of memMessages) byId.set(m.id, m);

    const messages = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    const summary = this.sessions.get(sessionId) || {
      id: sessionId,
      provider: this.id,
      title: messages.find((m) => m.role === 'user')?.content.slice(0, 60) || 'Antigravity 会话',
      cwd: '~',
      remoteHost,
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

  private watchRemoteSession(sessionId: string, remoteHost: string): void {
    const hostState = this.remoteHosts.get(remoteHost);
    const meta = this.discovered.get(sessionId);
    if (!hostState || !meta) return;

    const state: AgyWatcherState = {
      timer: setInterval(() => void this.syncRemoteWatchedTranscript(sessionId, hostState), 2500),
      inFlight: false,
      lastSize: meta.size,
      lastMtimeMs: meta.mtimeMs,
      signatures: new Map<string, string>(),
      wasRunning: this.sessions.get(sessionId)?.status === 'running',
    };
    this.watchers.set(sessionId, state);
  }

  private async syncRemoteWatchedTranscript(
    sessionId: string,
    hostState: RemoteAgyHostState,
  ): Promise<void> {
    const state = this.watchers.get(sessionId);
    const meta = this.discovered.get(sessionId);
    if (!state || !meta || state.inFlight || this.activeProcs.has(sessionId)) return;

    state.inFlight = true;
    try {
      const stat = await this.statRemoteFile(hostState, meta.transcriptPath);
      if (!stat) return;

      const changed = stat.size !== state.lastSize || stat.mtimeMs !== state.lastMtimeMs;
      if (!changed) {
        if (state.wasRunning && Date.now() - stat.mtimeMs > 30_000) {
          state.wasRunning = false;
          const cur = this.sessions.get(sessionId);
          if (cur && cur.status === 'running') {
            const settled: SessionSummary = { ...cur, status: 'idle', updatedAt: stat.mtimeMs };
            this.sessions.set(sessionId, settled);
            this.events?.onSessionUpdated(settled);
          }
        }
        return;
      }

      const fetched = await this.fetchRemoteTranscript(hostState, meta);
      if (!fetched) return;

      const isInitialSeed = state.signatures.size === 0;
      state.lastSize = fetched.size;
      state.lastMtimeMs = fetched.mtimeMs;
      meta.size = fetched.size;
      meta.mtimeMs = fetched.mtimeMs;

      const latestMsgs = parseAntigravityTranscriptContent(
        fetched.compact,
        sessionId,
        fetched.full,
      );

      let emittedAssistant = false;
      for (const msg of latestMsgs) {
        const sig = messageSignature(msg);
        if (state.signatures.get(msg.id) !== sig) {
          state.signatures.set(msg.id, sig);
          if (!isInitialSeed) {
            this.events?.onMessageUpsert(this.id, sessionId, msg);
            if (msg.role === 'assistant' && msg.content.trim()) {
              emittedAssistant = true;
            }
          }
        }
      }

      const lastMsg = latestMsgs[latestMsgs.length - 1];
      const looksRunning =
        Boolean(lastMsg) &&
        (lastMsg.role === 'user' || lastMsg.role === 'tool' || lastMsg.role === 'reasoning') &&
        Date.now() - fetched.mtimeMs < 25_000;

      const cur = this.sessions.get(sessionId);
      if (cur) {
        const nextStatus = looksRunning ? 'running' : 'idle';
        const updated: SessionSummary = {
          ...cur,
          status: nextStatus,
          updatedAt: Math.max(cur.updatedAt, fetched.mtimeMs),
        };
        this.sessions.set(sessionId, updated);
        this.events?.onSessionUpdated(updated);

        if (state.wasRunning && nextStatus === 'idle' && emittedAssistant) {
          this.events?.onNotification(
            'turn_completed',
            this.id,
            sessionId,
            `回复已更新：${updated.title}`,
            `远端 Antigravity (${hostState.spec.displayName}) 已输出新回复`,
          );
        }
        state.wasRunning = looksRunning;
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      state.inFlight = false;
    }
  }

  private spawnRemoteAgy(
    hostState: RemoteAgyHostState,
    cwd: string,
    args: string[],
  ): ChildProcess {
    const payloadB64 = Buffer.from(
      JSON.stringify({
        bin: hostState.agyPath || 'agy',
        cwd,
        args,
      }),
      'utf8',
    ).toString('base64');

    const child = spawnResolvedCli(this.sshBin!, buildSshBaseArgs(hostState.spec), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Keep stdin open after exec so killing local ssh cleanly sends EOF and terminates remote agy.
    const launcher = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
      `exec node -e "const fs=require('fs'),os=require('os'),cp=require('child_process');const cfg=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));let cwd=cfg.cwd||os.homedir();if(cwd.startsWith('~'))cwd=os.homedir()+cwd.slice(1);if(!fs.existsSync(cwd))cwd=os.homedir();const p=cp.spawn(cfg.bin,cfg.args,{cwd,stdio:['ignore','inherit','inherit']});process.stdin.resume();process.stdin.on('end',()=>{try{p.kill('SIGTERM')}catch{}});p.on('error',(e)=>{console.error(e.message);process.exit(1)});p.on('exit',(c,s)=>{process.exit(c??(s?1:0))});" "${payloadB64}"`,
      '',
    ].join('\n');

    child.stdin?.write(launcher, 'utf8');
    return child;
  }

  // ==================== Local helpers ====================

  private syncWatchedTranscript(sessionId: string): void {
    const state = this.watchers.get(sessionId);
    const meta = this.discovered.get(sessionId);
    if (!state || !meta || meta.remoteHost || this.activeProcs.has(sessionId)) return;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(meta.transcriptPath);
    } catch {
      return;
    }

    const changed = stat.size !== state.lastSize || stat.mtimeMs !== state.lastMtimeMs;
    if (!changed) {
      // If it was marked running and file hasn't changed for >30s, settle back to idle
      if (state.wasRunning && Date.now() - stat.mtimeMs > 30_000) {
        state.wasRunning = false;
        const cur = this.sessions.get(sessionId);
        if (cur && cur.status === 'running') {
          const settled: SessionSummary = { ...cur, status: 'idle', updatedAt: stat.mtimeMs };
          this.sessions.set(sessionId, settled);
          this.events?.onSessionUpdated(settled);
        }
      }
      return;
    }

    state.lastSize = stat.size;
    state.lastMtimeMs = stat.mtimeMs;

    const latestMsgs = parseAntigravityTranscriptMessages(
      meta.transcriptPath,
      sessionId,
      meta.fullTranscriptPath,
    );

    let emittedAssistant = false;
    for (const msg of latestMsgs) {
      const sig = messageSignature(msg);
      if (state.signatures.get(msg.id) !== sig) {
        state.signatures.set(msg.id, sig);
        this.events?.onMessageUpsert(this.id, sessionId, msg);
        if (msg.role === 'assistant' && msg.content.trim()) {
          emittedAssistant = true;
        }
      }
    }

    const lastMsg = latestMsgs[latestMsgs.length - 1];
    const looksRunning =
      Boolean(lastMsg) &&
      (lastMsg.role === 'user' || lastMsg.role === 'tool' || lastMsg.role === 'reasoning') &&
      Date.now() - stat.mtimeMs < 25_000;

    const cur = this.sessions.get(sessionId);
    if (cur) {
      const nextStatus = looksRunning ? 'running' : 'idle';
      const updated: SessionSummary = {
        ...cur,
        status: nextStatus,
        updatedAt: Math.max(cur.updatedAt, stat.mtimeMs),
      };
      this.sessions.set(sessionId, updated);
      this.events?.onSessionUpdated(updated);

      if (state.wasRunning && nextStatus === 'idle' && emittedAssistant) {
        this.events?.onNotification(
          'turn_completed',
          this.id,
          sessionId,
          `回复已更新：${updated.title}`,
          '桌面端 Antigravity 已输出新回复',
        );
      }
      state.wasRunning = looksRunning;
    }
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
    const roots: Array<{ dir: string; origin: 'cli' | 'desktop' }> = [
      {
        dir: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
        origin: 'cli',
      },
      {
        dir: path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
        origin: 'desktop',
      },
    ];

    const candidates: Array<{
      id: string;
      origin: 'cli' | 'desktop';
      transcriptPath: string;
      fullTranscriptPath?: string;
      mtimeMs: number;
      size: number;
    }> = [];

    for (const root of roots) {
      if (!fs.existsSync(root.dir)) continue;
      try {
        for (const entry of fs.readdirSync(root.dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !UUID_REGEX.test(entry.name)) continue;
          const logsDir = path.join(root.dir, entry.name, '.system_generated', 'logs');
          const transcriptPath = path.join(logsDir, 'transcript.jsonl');
          if (!fs.existsSync(transcriptPath)) continue;
          const fullPath = path.join(logsDir, 'transcript_full.jsonl');
          const stat = fs.statSync(transcriptPath);
          candidates.push({
            id: entry.name,
            origin: root.origin,
            transcriptPath,
            fullTranscriptPath: fs.existsSync(fullPath) ? fullPath : undefined,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        }
      } catch {
        // ignore unreadable directories
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const linkedCliIds = new Set<string>();
    for (const [parentKey, linkedId] of this.cliConversationMap.entries()) {
      if (!decodeAntigravitySessionId(parentKey).remoteHost) {
        linkedCliIds.add(linkedId);
      }
    }
    const seen = new Set<string>();

    for (const item of candidates) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (seen.size > limit) break;

      const inspected = inspectAntigravityTranscript(
        item.transcriptPath,
        item.id,
        item.mtimeMs,
        item.origin,
      );
      if (!inspected) continue;

      this.discovered.set(item.id, {
        id: item.id,
        rawId: item.id,
        origin: item.origin,
        transcriptPath: item.transcriptPath,
        fullTranscriptPath: item.fullTranscriptPath,
        mtimeMs: item.mtimeMs,
        size: item.size,
        summary: inspected.summary,
      });

      // Hide bridged CLI continuation sessions from top-level list so they never duplicate desktop sessions
      if (inspected.isContinuation || (item.origin === 'cli' && linkedCliIds.has(item.id))) {
        if (inspected.parentSessionId && !this.cliConversationMap.has(inspected.parentSessionId)) {
          this.cliConversationMap.set(inspected.parentSessionId, item.id);
        }
        this.sessions.delete(item.id);
        continue;
      }

      const existing = this.sessions.get(item.id);
      this.sessions.set(item.id, {
        ...inspected.summary,
        status: this.activeProcs.has(item.id)
          ? 'running'
          : existing?.status === 'running'
            ? 'running'
            : 'idle',
      });
    }
  }
}

const IGNORED_INTERNAL_TOOLS = new Set(['update_focus', 'update_steps']);

function messageSignature(msg: ChatMessage): string {
  return `${msg.role}:${msg.content.length}:${msg.content.slice(-48)}:${msg.tool?.status || ''}`;
}

function unwrapPossibleJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function cleanToolArgs(args?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!args) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    cleaned[k] = unwrapPossibleJsonString(v);
  }
  return cleaned;
}

export function inferProjectRootFromPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  // Ignore Antigravity internal brain / appData paths
  if (/[\\/]\.gemini[\\/]/i.test(trimmed)) return null;

  // Windows drive path (e.g. D:\dev_workspace\deskpilot\...)
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const winNorm = trimmed.replace(/\//g, '\\').replace(/\\+/g, '\\');
    const winWorkspace = winNorm.match(
      /^([A-Za-z]:\\(?:dev_workspace|workspace|workspaces|projects|repos|code|src)\\[^\\]+)/i,
    );
    if (winWorkspace) return winWorkspace[1];
    return null;
  }

  // Unix absolute path (e.g. /studio/alice/demo-repo/... or /home/user/workspace/repo/...)
  if (trimmed.startsWith('/')) {
    const unixNorm = trimmed.replace(/\\+/g, '/').replace(/\/+/g, '/');
    const unixWorkspace = unixNorm.match(
      /^(\/[^/]+\/[^/]+\/(?:dev_workspace|workspace|workspaces|projects|repos|code|src)\/[^/]+)/i,
    );
    if (unixWorkspace) return unixWorkspace[1];

    const unixStudio = unixNorm.match(
      /^(\/(?:studio|work|workspace|workspaces|data|srv|opt|projects|repos)\/[^/]+\/[^/]+)/i,
    );
    if (unixStudio) return unixStudio[1];

    const unixHomeRepo = unixNorm.match(/^(\/home\/[^/]+\/[^/.][^/]*)/i);
    if (unixHomeRepo) return unixHomeRepo[1];
  }

  return null;
}

function extractProjectFromEntry(entry: AgyTranscriptEntry): string | null {
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const cleaned = cleanToolArgs(tc.args);
      if (!cleaned) continue;
      for (const val of Object.values(cleaned)) {
        if (typeof val !== 'string') continue;
        const found = inferProjectRootFromPath(val);
        if (found) return found;
        // Also search inside shell command lines
        const winMatch = val.match(
          /[A-Za-z]:[\\/](?:dev_workspace|workspace|workspaces|projects|repos|code)[\\/][A-Za-z0-9_.-]+/i,
        );
        if (winMatch) return winMatch[0].replace(/\//g, '\\');

        const unixMatch = val.match(
          /\/(?:studio|work|workspace|workspaces|data|srv|opt|projects|repos)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i,
        );
        if (unixMatch) return unixMatch[0];
      }
    }
  }
  return null;
}

export function extractUserRequestText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  let body = (match ? match[1] : raw).trim();
  if (
    body.startsWith(CONTINUATION_MARKER_PREFIX) ||
    body.startsWith(LEGACY_CONTINUATION_PREFIX)
  ) {
    const latestMatch = body.match(/---\s*\n用户最新消息：\s*\n([\s\S]*)$/);
    if (latestMatch && latestMatch[1].trim()) {
      body = latestMatch[1].trim();
    }
  }
  return body;
}

export function inspectAntigravityTranscriptContent(
  raw: string,
  sessionId: string,
  mtimeMs: number,
  origin: 'cli' | 'desktop' = 'desktop',
  remoteHost?: string,
): { summary: SessionSummary; isContinuation: boolean; parentSessionId?: string } | null {
  try {
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    let title = '';
    let createdAt = mtimeMs;
    let updatedAt = mtimeMs;
    let model: string | undefined;
    let inferredCwd: string | null = null;
    let isContinuation = false;
    let parentSessionId: string | undefined;

    for (const line of lines) {
      let entry: AgyTranscriptEntry;
      try {
        entry = JSON.parse(line) as AgyTranscriptEntry;
      } catch {
        continue;
      }
      if (entry.created_at) {
        const ts = Date.parse(entry.created_at);
        if (!Number.isNaN(ts)) {
          if (ts < createdAt) createdAt = ts;
          if (ts > updatedAt) updatedAt = ts;
        }
      }
      if (!model && entry.model) {
        model = entry.model;
      }
      if (!inferredCwd) {
        inferredCwd = extractProjectFromEntry(entry);
      }
      if (!title && entry.type === 'USER_INPUT' && entry.content) {
        const rawReqMatch = entry.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
        const rawReq = (rawReqMatch ? rawReqMatch[1] : entry.content).trim();
        if (rawReq.startsWith(CONTINUATION_MARKER_PREFIX)) {
          isContinuation = true;
          const idMatch = rawReq.match(/^\[DESKPILOT_CONTINUATION:([^\]]+)\]/);
          if (idMatch) parentSessionId = idMatch[1];
        } else if (rawReq.startsWith(LEGACY_CONTINUATION_PREFIX)) {
          isContinuation = true;
        }
        const text = extractUserRequestText(entry.content).replace(/\s+/g, ' ').trim();
        if (text) {
          title = text.slice(0, 80);
        }
      }
    }

    if (!title) return null;
    return {
      isContinuation,
      parentSessionId,
      summary: {
        id: sessionId,
        provider: 'antigravity',
        title,
        cwd:
          inferredCwd ||
          (remoteHost ? '~' : origin === 'cli' ? 'Antigravity CLI' : 'Antigravity Desktop'),
        remoteHost,
        status: 'idle',
        createdAt,
        updatedAt,
        model,
        pendingInteractionCount: 0,
        preview: title,
      },
    };
  } catch {
    return null;
  }
}

function inspectAntigravityTranscript(
  transcriptPath: string,
  sessionId: string,
  mtimeMs: number,
  origin: 'cli' | 'desktop' = 'desktop',
  remoteHost?: string,
): { summary: SessionSummary; isContinuation: boolean; parentSessionId?: string } | null {
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    return inspectAntigravityTranscriptContent(raw, sessionId, mtimeMs, origin, remoteHost);
  } catch {
    return null;
  }
}

export function readAntigravitySessionSummary(
  transcriptPath: string,
  sessionId: string,
  mtimeMs: number,
  origin: 'cli' | 'desktop' = 'desktop',
): SessionSummary | null {
  return inspectAntigravityTranscript(transcriptPath, sessionId, mtimeMs, origin)?.summary || null;
}

export function parseAntigravityTranscriptContent(
  compactRaw: string,
  sessionId: string,
  fullRaw?: string,
  idPrefix = '',
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const compactLines = compactRaw.split(/\r?\n/).filter((l) => l.trim());
  const fullLines = fullRaw ? fullRaw.split(/\r?\n/).filter((l) => l.trim()) : null;

  const getFullEntry = (idx: number): AgyTranscriptEntry | null => {
    if (!fullLines) return null;
    const line = fullLines[idx];
    if (!line) return null;
    try {
      return JSON.parse(line) as AgyTranscriptEntry;
    } catch {
      return null;
    }
  };

  for (let i = 0; i < compactLines.length; i++) {
    let entry: AgyTranscriptEntry;
    try {
      entry = JSON.parse(compactLines[i]) as AgyTranscriptEntry;
    } catch {
      continue;
    }

    if (
      entry.truncated_fields?.includes('content') &&
      (entry.type === 'USER_INPUT' || entry.type === 'PLANNER_RESPONSE')
    ) {
      const full = getFullEntry(i);
      if (full?.content) {
        entry = { ...entry, content: full.content };
      }
    }

    const ts = entry.created_at ? Date.parse(entry.created_at) || Date.now() : Date.now();
    const step = entry.step_index ?? i;

    if (entry.type === 'USER_INPUT' && entry.content) {
      const text = extractUserRequestText(entry.content);
      if (text) {
        messages.push({
          id: `${idPrefix}agy-u-${step}`,
          sessionId,
          role: 'user',
          content: text,
          createdAt: ts,
        });
      }
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (entry.thinking?.trim()) {
        messages.push({
          id: `${idPrefix}agy-t-${step}`,
          sessionId,
          role: 'reasoning',
          content: entry.thinking.trim(),
          createdAt: ts,
        });
      }
      if (Array.isArray(entry.tool_calls)) {
        entry.tool_calls.forEach((tc, tIdx) => {
          const toolName = tc.name || 'Tool';
          if (IGNORED_INTERNAL_TOOLS.has(toolName)) return;
          const cleanedArgs = cleanToolArgs(tc.args);
          const cmd =
            typeof cleanedArgs?.CommandLine === 'string' ? cleanedArgs.CommandLine : undefined;
          const filePath =
            typeof cleanedArgs?.Path === 'string' ? cleanedArgs.Path : undefined;
          messages.push({
            id: `${idPrefix}agy-tool-${step}-${tIdx}`,
            sessionId,
            role: 'tool',
            content: '',
            createdAt: ts,
            tool: {
              name: filePath ? `${toolName} · ${path.basename(filePath)}` : toolName,
              status: 'completed',
              command: cmd,
              input: cleanedArgs ? JSON.stringify(cleanedArgs, null, 2) : undefined,
            },
          });
        });
      }
      if (entry.content?.trim()) {
        messages.push({
          id: `${idPrefix}agy-a-${step}`,
          sessionId,
          role: 'assistant',
          content: entry.content.trim(),
          createdAt: ts,
        });
      }
    }
  }

  return messages;
}

export function parseAntigravityTranscriptMessages(
  transcriptPath: string,
  sessionId: string,
  fullTranscriptPath?: string,
  idPrefix = '',
): ChatMessage[] {
  let compactRaw = '';
  try {
    compactRaw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return [];
  }

  let fullRaw: string | undefined;
  if (fullTranscriptPath && compactRaw.includes('truncated_fields')) {
    try {
      const stat = fs.statSync(fullTranscriptPath);
      if (stat.size <= 10 * 1024 * 1024) {
        fullRaw = fs.readFileSync(fullTranscriptPath, 'utf8');
      }
    } catch {
      // ignore
    }
  }

  return parseAntigravityTranscriptContent(compactRaw, sessionId, fullRaw, idPrefix);
}

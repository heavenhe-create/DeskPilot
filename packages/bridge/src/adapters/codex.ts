import { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  ApprovalDecision,
  ChatMessage,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  ProviderModelOption,
  ProviderStatus,
  SessionStatus,
  SessionSummary,
  ToolFileChange,
  UserInputQuestion,
} from '@deskpilot/protocol';
import type { AdapterEvents, AdapterSessionHistory, AgentAdapter } from './types.js';
import {
  buildPromptWithAttachments,
  extractDeskPilotAttachmentsFromText,
  inferMimeType,
  isVisionImageAttachment,
} from '../media.js';
import {
  getCliVersion,
  resolveCliBinary,
  spawnResolvedCli,
  type ResolvedCli,
} from '../utils/cliSpawn.js';

interface JsonRpcResponse {
  id: string | number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcServerRequest {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingCodexInteraction {
  requestId: string | number;
  method: string;
  interaction: InteractionRequest;
}

interface CodexThreadRaw {
  id: string;
  preview?: string;
  name?: string | null;
  cwd?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  createdAt?: number;
  updatedAt?: number;
  status?: { type?: string; activeFlags?: string[] };
  turns?: CodexTurnRaw[];
}

interface CodexModelRaw {
  id?: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
}

interface CodexTurnRaw {
  id: string;
  status?: string;
  startedAt?: number | null;
  completedAt?: number | null;
  error?: { message?: string } | null;
  items?: CodexItemRaw[];
}

interface CodexItemRaw {
  id: string;
  type: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  content?: Array<{ type?: string; text?: string; path?: string; url?: string }>;
  text?: string;
  summary?: string[];
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  changes?: Array<{ path?: string; kind?: { type?: string } | string; diff?: string }>;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: { message?: string } | null;
}

interface CodexWatcherState {
  timer: NodeJS.Timeout;
  inFlight: boolean;
  signatures: Map<string, string>;
  lastStatus?: SessionStatus;
}

export interface CodexSshHostSpec {
  alias: string;
  displayName: string;
  sshPort?: number | null;
}

export function encodeCodexSessionId(remoteHost: string | undefined, rawThreadId: string): string {
  return remoteHost ? `ssh::${remoteHost}::${rawThreadId}` : rawThreadId;
}

export function decodeCodexSessionId(sessionId: string): {
  remoteHost?: string;
  rawThreadId: string;
} {
  if (sessionId.startsWith('ssh::')) {
    const rest = sessionId.slice(5);
    const sep = rest.indexOf('::');
    if (sep > 0) {
      return {
        remoteHost: rest.slice(0, sep),
        rawThreadId: rest.slice(sep + 2),
      };
    }
  }
  return { rawThreadId: sessionId };
}

/**
 * Discovers Codex Desktop managed SSH hosts from `~/.codex/.codex-global-state.json`
 * and merges them with any manually supplied `--ssh-hosts`.
 */
export function discoverCodexSshHosts(extraHosts: string[] = []): CodexSshHostSpec[] {
  const byAlias = new Map<string, CodexSshHostSpec>();

  try {
    const globalStatePath = path.join(os.homedir(), '.codex', '.codex-global-state.json');
    if (fs.existsSync(globalStatePath)) {
      const gs = JSON.parse(fs.readFileSync(globalStatePath, 'utf8')) as {
        'codex-managed-remote-connections'?: Array<{
          hostId?: string;
          displayName?: string;
          alias?: string | null;
          hostname?: string | null;
          sshPort?: number | null;
        }>;
      };
      const conns = gs['codex-managed-remote-connections'] || [];
      for (const c of conns) {
        const alias = (c.alias || c.hostname || '').trim();
        if (!alias) continue;
        byAlias.set(alias, {
          alias,
          displayName: c.displayName || alias,
          sshPort: c.sshPort ?? null,
        });
      }
    }
  } catch {
    // Ignore unreadable global state
  }

  for (const raw of extraHosts) {
    const alias = raw.trim();
    if (!alias || byAlias.has(alias)) continue;
    byAlias.set(alias, { alias, displayName: alias });
  }

  return Array.from(byAlias.values());
}

/**
 * Manages a single `codex app-server` JSON-RPC v2 process — either local or over SSH stdio.
 */
class CodexEndpoint {
  readonly remoteHost?: string;
  readonly key: string;
  private readonly spawnFactory: () => ChildProcess;
  private readonly events: AdapterEvents | null;

  private proc: ChildProcess | null = null;
  private connected = false;
  private disposed = false;
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<number, PendingRpc>();
  private readonly resumedThreads = new Set<string>();
  private readonly releaseLockTimers = new Map<string, NodeJS.Timeout>();
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly preferredModel = new Map<string, string>();
  private readonly preferredEffort = new Map<string, string>();
  private readonly activeTurns = new Map<string, string>();
  private readonly pendingInteractions = new Map<string, PendingCodexInteraction>();
  private readonly watchers = new Map<string, CodexWatcherState>();
  private models: ProviderModelOption[] = [];
  private startPromise: Promise<void> | null = null;
  private lastError?: string;

  constructor(options: {
    remoteHost?: string;
    spawnFactory: () => ChildProcess;
    events: AdapterEvents | null;
  }) {
    this.remoteHost = options.remoteHost;
    this.key = options.remoteHost ? `ssh-${options.remoteHost}` : 'local';
    this.spawnFactory = options.spawnFactory;
    this.events = options.events;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get errorReason(): string | undefined {
    return this.lastError;
  }

  get availableModels(): ProviderModelOption[] {
    return this.models;
  }

  hasInteraction(interactionId: string): boolean {
    return this.pendingInteractions.has(interactionId);
  }

  async ensureStarted(): Promise<void> {
    if (this.connected && this.proc) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.startAppServer().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.connected = false;
    for (const rawId of Array.from(this.watchers.keys())) {
      this.unwatchThread(rawId);
    }
    for (const t of this.releaseLockTimers.values()) {
      clearTimeout(t);
    }
    this.releaseLockTimers.clear();
    for (const [, p] of this.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error(`Codex endpoint (${this.key}) disposed`));
    }
    this.pendingRpc.clear();
    this.pendingInteractions.clear();
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  async listSessions(limit = 100): Promise<SessionSummary[]> {
    await this.ensureStarted();
    const res = (await this.rpc('thread/list', {
      limit,
      sortKey: 'updated_at',
      sortDirection: 'desc',
    })) as { data?: CodexThreadRaw[] };

    const byId = new Map<string, SessionSummary>();
    for (const t of res?.data || []) {
      const summary = this.upsertThreadSummary(t);
      const prev = byId.get(summary.id);
      if (!prev || summary.updatedAt >= prev.updatedAt) {
        byId.set(summary.id, summary);
      }
    }
    return Array.from(byId.values());
  }

  async getHistory(rawThreadId: string): Promise<AdapterSessionHistory> {
    await this.ensureStarted();
    const res = (await this.rpc('thread/read', {
      threadId: rawThreadId,
      includeTurns: true,
    })) as { thread: CodexThreadRaw };

    const thread = res.thread;
    const summary = this.upsertThreadSummary(thread);
    const publicId = summary.id;
    const messages: ChatMessage[] = [];

    for (const turn of thread.turns || []) {
      if (turn.status === 'inProgress') {
        this.activeTurns.set(rawThreadId, turn.id);
        summary.activeTurnId = turn.id;
        summary.status = this.hasPendingApproval(rawThreadId) ? 'waiting_approval' : 'running';
      }
      for (const item of turn.items || []) {
        const msg = this.mapThreadItemToMessage(publicId, turn.id, item);
        if (msg) messages.push(msg);
      }
    }

    const pending = this.getPendingInteractionsForThread(rawThreadId);
    summary.pendingInteractionCount = pending.length;
    return {
      session: summary,
      messages,
      pendingInteractions: pending,
    };
  }

  async createSession(options: {
    cwd?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary> {
    await this.ensureStarted();
    const res = (await this.rpc('thread/start', {
      cwd: options.cwd || (this.remoteHost ? null : process.cwd()),
      model: options.model || null,
      approvalPolicy: 'on-request',
    })) as { thread: CodexThreadRaw };

    if (options.model) {
      this.preferredModel.set(res.thread.id, options.model);
    }
    if (options.reasoningEffort) {
      this.preferredEffort.set(res.thread.id, options.reasoningEffort);
    }

    const summary = this.upsertThreadSummary({
      ...res.thread,
      model: res.thread.model || options.model || null,
      reasoningEffort: res.thread.reasoningEffort || options.reasoningEffort || null,
    });
    this.resumedThreads.add(res.thread.id);

    if (options.prompt?.trim()) {
      await this.sendPrompt(res.thread.id, options.prompt.trim());
    }
    return this.sessions.get(res.thread.id) || summary;
  }

  private cancelScheduledLockRelease(rawThreadId: string): void {
    const existing = this.releaseLockTimers.get(rawThreadId);
    if (existing) {
      clearTimeout(existing);
      this.releaseLockTimers.delete(rawThreadId);
    }
  }

  /**
   * Politely unloads an idle thread from our app-server shortly after a turn finishes
   * so the per-thread writer lock is released for Codex Desktop / other local CLIs.
   */
  private scheduleThreadLockRelease(rawThreadId: string): void {
    this.cancelScheduledLockRelease(rawThreadId);
    if (!this.resumedThreads.has(rawThreadId)) return;
    const timer = setTimeout(() => {
      this.releaseLockTimers.delete(rawThreadId);
      if (
        !this.connected ||
        this.activeTurns.has(rawThreadId) ||
        this.hasPendingApproval(rawThreadId) ||
        !this.resumedThreads.has(rawThreadId)
      ) {
        return;
      }
      this.resumedThreads.delete(rawThreadId);
      void this.rpc('thread/unsubscribe', { threadId: rawThreadId }, 5_000).catch(() => {
        // Older Codex versions or already-unloaded threads may reject; safe to ignore.
      });
    }, 1500);
    this.releaseLockTimers.set(rawThreadId, timer);
  }

  private async ensureThreadResumed(rawThreadId: string): Promise<void> {
    if (this.resumedThreads.has(rawThreadId)) return;
    const doResume = () =>
      this.rpc('thread/resume', {
        threadId: rawThreadId,
        excludeTurns: true,
        approvalPolicy: 'on-request',
      });

    try {
      await doResume();
      this.resumedThreads.add(rawThreadId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/is closing/i.test(msg)) {
        await new Promise((resolve) => setTimeout(resolve, 450));
        await doResume();
        this.resumedThreads.add(rawThreadId);
        return;
      }
      throw err;
    }
  }

  async sendPrompt(
    rawThreadId: string,
    prompt: string,
    attachments?: MessageAttachment[],
  ): Promise<void> {
    await this.ensureStarted();
    this.cancelScheduledLockRelease(rawThreadId);

    const validAttachments = attachments || [];
    const visionImages = validAttachments.filter(
      (att) => att.kind === 'image' && isVisionImageAttachment(att.mimeType, att.name),
    );
    const otherFiles = validAttachments.filter(
      (att) => !(att.kind === 'image' && isVisionImageAttachment(att.mimeType, att.name)),
    );

    const textForTurn = buildPromptWithAttachments(prompt, otherFiles);
    const input: Array<Record<string, unknown>> = [];
    if (textForTurn) {
      input.push({ type: 'text', text: textForTurn, text_elements: [] });
    }
    for (const img of visionImages) {
      input.push({ type: 'localImage', path: img.path });
    }
    if (input.length === 0) return;

    const turnParams: Record<string, unknown> = {
      threadId: rawThreadId,
      input,
    };
    const desiredModel = this.preferredModel.get(rawThreadId);
    const desiredEffort = this.preferredEffort.get(rawThreadId);
    if (desiredModel) turnParams.model = desiredModel;
    if (desiredEffort) turnParams.effort = desiredEffort;

    let res: { turn?: CodexTurnRaw };
    try {
      await this.ensureThreadResumed(rawThreadId);
      try {
        res = (await this.rpc('turn/start', turnParams)) as { turn?: CodexTurnRaw };
      } catch (startErr) {
        const startMsg = startErr instanceof Error ? startErr.message : String(startErr);
        if (/thread not (found|loaded)/i.test(startMsg)) {
          this.resumedThreads.delete(rawThreadId);
          await this.ensureThreadResumed(rawThreadId);
          res = (await this.rpc('turn/start', turnParams)) as { turn?: CodexTurnRaw };
        } else {
          throw startErr;
        }
      }
    } catch (err) {
      throw formatCodexSendError(err);
    }

    if (res?.turn?.id) {
      this.activeTurns.set(rawThreadId, res.turn.id);
    }

    const titleFallback = prompt.trim() || validAttachments[0]?.name || '附件消息';
    const existing = this.sessions.get(rawThreadId);
    if (existing) {
      const updated: SessionSummary = {
        ...existing,
        status: 'running',
        activeTurnId: res?.turn?.id || existing.activeTurnId,
        updatedAt: Date.now(),
        title:
          existing.title === '新会话' || !existing.title
            ? titleFallback.slice(0, 60)
            : existing.title,
      };
      this.sessions.set(rawThreadId, updated);
      this.events?.onSessionUpdated(updated);
    }
  }

  async cancelTurn(rawThreadId: string): Promise<void> {
    await this.ensureStarted();
    const turnId = this.activeTurns.get(rawThreadId);
    if (!turnId) return;
    await this.rpc('turn/interrupt', {
      threadId: rawThreadId,
      turnId,
    });
  }

  async respondInteraction(reply: InteractionReply): Promise<void> {
    const entry = this.pendingInteractions.get(reply.interactionId);
    if (!entry) {
      throw new Error(`Interaction ${reply.interactionId} is no longer pending.`);
    }

    let result: unknown;
    if (
      entry.method === 'item/commandExecution/requestApproval' ||
      entry.method === 'item/fileChange/requestApproval'
    ) {
      const decision: ApprovalDecision = reply.decision || 'decline';
      result = { decision };
    } else if (entry.method === 'item/tool/requestUserInput') {
      const answersObj: Record<string, { answers: string[] }> = {};
      for (const [qId, vals] of Object.entries(reply.answers || {})) {
        answersObj[qId] = { answers: vals };
      }
      result = { answers: answersObj };
    } else {
      result = { decision: reply.decision || 'decline' };
    }

    this.writeJson({ id: entry.requestId, result });
    this.pendingInteractions.delete(reply.interactionId);
    const { rawThreadId } = decodeCodexSessionId(entry.interaction.sessionId);
    this.events?.onInteractionResolved('codex', entry.interaction.sessionId, reply.interactionId);
    this.refreshSessionStatus(rawThreadId);
  }

  watchThread(rawThreadId: string): void {
    if (this.watchers.has(rawThreadId)) return;
    const state: CodexWatcherState = {
      timer: setInterval(() => void this.pollWatchedThread(rawThreadId), 1500),
      inFlight: false,
      signatures: new Map(),
      lastStatus: this.sessions.get(rawThreadId)?.status,
    };
    this.watchers.set(rawThreadId, state);
  }

  unwatchThread(rawThreadId: string): void {
    const state = this.watchers.get(rawThreadId);
    if (!state) return;
    clearInterval(state.timer);
    this.watchers.delete(rawThreadId);
  }

  private async pollWatchedThread(rawThreadId: string): Promise<void> {
    const state = this.watchers.get(rawThreadId);
    if (!state || state.inFlight || !this.connected || this.activeTurns.has(rawThreadId)) return;

    state.inFlight = true;
    try {
      const history = await this.getHistory(rawThreadId);
      const isInitialSeed = state.signatures.size === 0;
      let changedAny = false;

      for (const msg of history.messages) {
        const sig = `${msg.role}:${msg.content.length}:${msg.content.slice(-48)}:${msg.tool?.status || ''}:${msg.attachments?.length || 0}`;
        if (state.signatures.get(msg.id) !== sig) {
          state.signatures.set(msg.id, sig);
          if (!isInitialSeed) {
            changedAny = true;
            this.events?.onMessageUpsert('codex', history.session.id, msg);
          }
        }
      }

      if (changedAny || state.lastStatus !== history.session.status) {
        state.lastStatus = history.session.status;
        this.events?.onSessionUpdated(history.session);
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      state.inFlight = false;
    }
  }

  private async startAppServer(): Promise<void> {
    const child = this.spawnFactory();
    this.proc = child;
    this.resumedThreads.clear();

    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleIncoming(msg);
      } catch {
        // Ignore SSH MOTD or non-JSON startup lines
      }
    });

    let stderrBuf = '';
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      if (process.env.DESKPILOT_DEBUG && text.trim()) {
        console.error(`[codex:${this.key} stderr] ${text.trim()}`);
      }
    });

    child.on('exit', (code) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.proc = null;
      this.resumedThreads.clear();
      for (const [, p] of this.pendingRpc) {
        clearTimeout(p.timer);
        p.reject(
          new Error(
            `codex app-server (${this.key}) exited (code=${code})${stderrBuf ? `: ${stderrBuf.trim().slice(-160)}` : ''}`,
          ),
        );
      }
      this.pendingRpc.clear();
      if (wasConnected && !this.disposed) {
        this.lastError = `codex (${this.key}) 已断开 (code=${code})，下次操作将自动重连`;
      }
    });

    await this.rpc(
      'initialize',
      {
        clientInfo: {
          name: 'deskpilot',
          title: 'DeskPilot',
          version: '0.1.0',
        },
        capabilities: null,
      },
      this.remoteHost ? 18_000 : 15_000,
    );
    this.writeJson({ method: 'initialized' });
    this.connected = true;
    this.lastError = undefined;
    await this.fetchAvailableModels();
  }

  private async fetchAvailableModels(): Promise<void> {
    try {
      const res = (await this.rpc('model/list', { limit: 30 }, 8_000)) as {
        data?: CodexModelRaw[];
      };
      const mapped: ProviderModelOption[] = [];
      for (const m of res?.data || []) {
        if (m.hidden) continue;
        const id = (m.model || m.id || '').trim();
        if (!id) continue;
        const efforts = (m.supportedReasoningEfforts || [])
          .map((e) => e.reasoningEffort)
          .filter((e): e is string => Boolean(e));
        mapped.push({
          id,
          displayName: m.displayName || id,
          supportedEfforts: efforts.length > 0 ? efforts : undefined,
          defaultEffort: m.defaultReasoningEffort || undefined,
          isDefault: Boolean(m.isDefault),
        });
      }
      if (mapped.length > 0) {
        this.models = mapped;
      }
    } catch {
      // Non-fatal: older Codex servers may not implement model/list
    }
  }

  private rpc(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<unknown> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error(`codex app-server (${this.key}) is not running`));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Codex RPC timeout (${this.key}): ${method}`));
      }, timeoutMs);

      this.pendingRpc.set(id, { resolve, reject, timer });
      this.writeJson({ method, id, params });
    });
  }

  private writeJson(payload: unknown): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleIncoming(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      const resp = msg as unknown as JsonRpcResponse;
      const numericId = Number(resp.id);
      const pending = this.pendingRpc.get(numericId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(numericId);
      if (resp.error) {
        pending.reject(new Error(resp.error.message || 'Codex RPC error'));
      } else {
        pending.resolve(resp.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      this.handleServerRequest(msg as unknown as JsonRpcServerRequest);
      return;
    }

    if (hasMethod) {
      this.handleServerNotification(msg as unknown as JsonRpcNotification);
    }
  }

  private handleServerRequest(req: JsonRpcServerRequest): void {
    const params = req.params || {};
    const rawThreadId = String(params.threadId || '');
    const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
    const turnId = params.turnId ? String(params.turnId) : undefined;
    const interactionId = `codex-req-${this.key}-${req.id}`;

    if (req.method === 'item/commandExecution/requestApproval') {
      const command = params.command ? String(params.command) : undefined;
      const cwd = params.cwd ? String(params.cwd) : undefined;
      const reason = params.reason ? String(params.reason) : undefined;
      const interaction: InteractionRequest = {
        id: interactionId,
        sessionId: publicSessionId,
        provider: 'codex',
        turnId,
        kind: 'command_approval',
        title: this.remoteHost ? `请求在 SSH (${this.remoteHost}) 执行命令` : '请求执行终端命令',
        description: reason || 'Codex 请求执行命令',
        command,
        cwd,
        reason,
        createdAt: Date.now(),
      };
      this.registerPendingInteraction(rawThreadId, req.id, req.method, interaction);
      return;
    }

    if (req.method === 'item/fileChange/requestApproval') {
      const reason = params.reason ? String(params.reason) : undefined;
      const grantRoot = params.grantRoot ? String(params.grantRoot) : undefined;
      const interaction: InteractionRequest = {
        id: interactionId,
        sessionId: publicSessionId,
        provider: 'codex',
        turnId,
        kind: 'file_approval',
        title: this.remoteHost ? `请求在 SSH (${this.remoteHost}) 修改文件` : '请求修改文件',
        description: reason || (grantRoot ? `请求写入目录：${grantRoot}` : 'Codex 请求应用文件修改'),
        cwd: grantRoot,
        reason,
        createdAt: Date.now(),
      };
      this.registerPendingInteraction(rawThreadId, req.id, req.method, interaction);
      return;
    }

    if (req.method === 'item/tool/requestUserInput') {
      const rawQuestions = Array.isArray(params.questions)
        ? (params.questions as Array<{
            id: string;
            header?: string;
            question: string;
            isOther?: boolean;
            isSecret?: boolean;
            options?: Array<{ label: string; description?: string }> | null;
          }>)
        : [];
      const questions: UserInputQuestion[] = rawQuestions.map((q) => ({
        id: q.id,
        header: q.header || '提问',
        question: q.question,
        isOther: q.isOther,
        isSecret: q.isSecret,
        options: q.options || undefined,
      }));
      const interaction: InteractionRequest = {
        id: interactionId,
        sessionId: publicSessionId,
        provider: 'codex',
        turnId,
        kind: 'user_input',
        title: questions[0]?.header || '等待你的回答',
        description: questions[0]?.question,
        questions,
        createdAt: Date.now(),
      };
      this.registerPendingInteraction(rawThreadId, req.id, req.method, interaction);
      return;
    }

    this.writeJson({
      id: req.id,
      error: { code: -32601, message: `Unsupported DeskPilot client request: ${req.method}` },
    });
  }

  private registerPendingInteraction(
    rawThreadId: string,
    requestId: string | number,
    method: string,
    interaction: InteractionRequest,
  ): void {
    this.pendingInteractions.set(interaction.id, { requestId, method, interaction });
    this.events?.onInteractionRequested(interaction);
    this.refreshSessionStatus(rawThreadId);
    const sessionTitle = this.sessions.get(rawThreadId)?.title || 'Codex 会话';
    this.events?.onNotification(
      'interaction_required',
      'codex',
      interaction.sessionId,
      `需要确认：${sessionTitle}`,
      interaction.command || interaction.description || interaction.title,
    );
  }

  private handleServerNotification(notif: JsonRpcNotification): void {
    const p = notif.params || {};

    switch (notif.method) {
      case 'thread/started': {
        if (p.thread) {
          const summary = this.upsertThreadSummary(p.thread as CodexThreadRaw);
          this.events?.onSessionUpdated(summary);
        }
        break;
      }
      case 'thread/name/updated': {
        const rawThreadId = String(p.threadId || '');
        const existing = this.sessions.get(rawThreadId);
        if (existing && typeof p.threadName === 'string' && p.threadName.trim()) {
          const updated = { ...existing, title: p.threadName.trim(), updatedAt: Date.now() };
          this.sessions.set(rawThreadId, updated);
          this.events?.onSessionUpdated(updated);
        }
        break;
      }
      case 'thread/status/changed': {
        const rawThreadId = String(p.threadId || '');
        const rawStatus = p.status as { type?: string; activeFlags?: string[] } | undefined;
        const existing = this.sessions.get(rawThreadId);
        if (existing && rawStatus) {
          const updated = {
            ...existing,
            status: this.mapThreadStatus(rawStatus, rawThreadId),
            updatedAt: Date.now(),
          };
          this.sessions.set(rawThreadId, updated);
          this.events?.onSessionUpdated(updated);
        }
        break;
      }
      case 'turn/started': {
        const rawThreadId = String(p.threadId || '');
        const turn = p.turn as CodexTurnRaw | undefined;
        if (turn?.id) {
          this.activeTurns.set(rawThreadId, turn.id);
        }
        this.refreshSessionStatus(rawThreadId, 'running', turn?.id);
        break;
      }
      case 'turn/completed': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turn = p.turn as CodexTurnRaw | undefined;
        this.activeTurns.delete(rawThreadId);
        const failed = turn?.status === 'failed';
        const interrupted = turn?.status === 'interrupted';
        this.refreshSessionStatus(rawThreadId, failed ? 'error' : 'idle', undefined);
        const title = this.sessions.get(rawThreadId)?.title || 'Codex 任务';
        if (failed) {
          this.events?.onNotification(
            'turn_failed',
            'codex',
            publicSessionId,
            `任务失败：${title}`,
            turn?.error?.message || 'Codex 执行出错',
          );
        } else if (!interrupted) {
          this.events?.onNotification(
            'turn_completed',
            'codex',
            publicSessionId,
            `任务完成：${title}`,
            'Codex 已完成当前回复',
          );
        }
        this.scheduleThreadLockRelease(rawThreadId);
        break;
      }
      case 'item/started':
      case 'item/completed': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const item = p.item as CodexItemRaw | undefined;
        if (!item) break;
        const msg = this.mapThreadItemToMessage(
          publicSessionId,
          turnId,
          item,
          notif.method === 'item/started',
        );
        if (msg) {
          this.events?.onMessageUpsert('codex', publicSessionId, msg);
        }
        break;
      }
      case 'item/agentMessage/delta': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const itemId = String(p.itemId || '');
        const delta = String(p.delta || '');
        if (delta) {
          this.events?.onMessageDelta('codex', publicSessionId, itemId, 'assistant', delta, turnId);
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const itemId = String(p.itemId || '');
        const delta = String(p.delta || '');
        if (delta) {
          this.events?.onMessageDelta('codex', publicSessionId, itemId, 'reasoning', delta, turnId);
        }
        break;
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta': {
        const rawThreadId = String(p.threadId || '');
        const publicSessionId = encodeCodexSessionId(this.remoteHost, rawThreadId);
        const turnId = String(p.turnId || '');
        const itemId = String(p.itemId || '');
        const delta = String(p.delta || '');
        if (delta) {
          this.events?.onMessageDelta('codex', publicSessionId, itemId, 'tool', delta, turnId);
        }
        break;
      }
      case 'serverRequest/resolved': {
        const requestId = p.requestId;
        const key = `codex-req-${this.key}-${requestId}`;
        const existing = this.pendingInteractions.get(key);
        if (existing) {
          this.pendingInteractions.delete(key);
          this.events?.onInteractionResolved('codex', existing.interaction.sessionId, key);
          const { rawThreadId } = decodeCodexSessionId(existing.interaction.sessionId);
          this.refreshSessionStatus(rawThreadId);
        }
        break;
      }
    }
  }

  private upsertThreadSummary(t: CodexThreadRaw): SessionSummary {
    const prev = this.sessions.get(t.id);
    const createdAt = t.createdAt ? t.createdAt * 1000 : prev?.createdAt || Date.now();
    const updatedAt = t.updatedAt ? t.updatedAt * 1000 : prev?.updatedAt || createdAt;
    const rawTitle =
      t.name || (t.preview ? cleanCodexUserPrompt(t.preview) : '') || prev?.title || '新会话';
    const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 80);
    const pendingCount = this.getPendingInteractionsForThread(t.id).length;

    const summary: SessionSummary = {
      id: encodeCodexSessionId(this.remoteHost, t.id),
      provider: 'codex',
      title: title || '新会话',
      cwd: t.cwd || prev?.cwd || (this.remoteHost ? '~' : process.cwd()),
      remoteHost: this.remoteHost,
      status: this.mapThreadStatus(t.status, t.id),
      createdAt,
      updatedAt,
      model: t.model || prev?.model || this.preferredModel.get(t.id),
      reasoningEffort: t.reasoningEffort || prev?.reasoningEffort || this.preferredEffort.get(t.id),
      activeTurnId: this.activeTurns.get(t.id) || prev?.activeTurnId,
      pendingInteractionCount: pendingCount,
      preview: t.preview || prev?.preview,
    };
    this.sessions.set(t.id, summary);
    return summary;
  }

  private mapThreadStatus(
    raw: { type?: string; activeFlags?: string[] } | undefined,
    rawThreadId: string,
  ): SessionStatus {
    const pending = this.getPendingInteractionsForThread(rawThreadId);
    if (pending.some((i) => i.kind === 'command_approval' || i.kind === 'file_approval')) {
      return 'waiting_approval';
    }
    if (pending.some((i) => i.kind === 'user_input')) {
      return 'waiting_input';
    }
    if (!raw) return this.activeTurns.has(rawThreadId) ? 'running' : 'idle';
    if (raw.type === 'active') {
      if (raw.activeFlags?.includes('waitingOnApproval')) return 'waiting_approval';
      if (raw.activeFlags?.includes('waitingOnUserInput')) return 'waiting_input';
      return 'running';
    }
    if (raw.type === 'systemError') return 'error';
    return 'idle';
  }

  private refreshSessionStatus(
    rawThreadId: string,
    explicitStatus?: SessionStatus,
    activeTurnId?: string,
  ): void {
    const existing = this.sessions.get(rawThreadId);
    if (!existing) return;
    const pending = this.getPendingInteractionsForThread(rawThreadId);
    let status: SessionStatus = explicitStatus || existing.status;
    if (pending.some((i) => i.kind !== 'user_input')) {
      status = 'waiting_approval';
    } else if (pending.some((i) => i.kind === 'user_input')) {
      status = 'waiting_input';
    } else if (!explicitStatus) {
      status = this.activeTurns.has(rawThreadId) ? 'running' : 'idle';
    }
    const updated: SessionSummary = {
      ...existing,
      status,
      activeTurnId: explicitStatus === 'idle' ? undefined : (activeTurnId ?? existing.activeTurnId),
      pendingInteractionCount: pending.length,
      updatedAt: Date.now(),
    };
    this.sessions.set(rawThreadId, updated);
    this.events?.onSessionUpdated(updated);
  }

  private hasPendingApproval(rawThreadId: string): boolean {
    return this.getPendingInteractionsForThread(rawThreadId).length > 0;
  }

  private getPendingInteractionsForThread(rawThreadId: string): InteractionRequest[] {
    const publicId = encodeCodexSessionId(this.remoteHost, rawThreadId);
    return Array.from(this.pendingInteractions.values())
      .map((entry) => entry.interaction)
      .filter((i) => i.sessionId === publicId);
  }

  private mapThreadItemToMessage(
    publicSessionId: string,
    turnId: string,
    item: CodexItemRaw,
    isStarted = false,
  ): ChatMessage | null {
    const createdAt = item.startedAtMs || item.completedAtMs || Date.now();

    switch (item.type) {
      case 'userMessage': {
        const textParts: string[] = [];
        const attachments: MessageAttachment[] = [];
        (item.content || []).forEach((c, idx) => {
          if (c.type === 'text' && c.text) {
            textParts.push(c.text);
          } else if (c.type === 'localImage' && c.path) {
            const name = path.basename(c.path.replace(/\\/g, '/')) || `image-${idx + 1}.png`;
            attachments.push({
              id: `${item.id}-img-${idx}`,
              name,
              path: c.path,
              mimeType: inferMimeType(name, 'image/png'),
              kind: 'image',
              remoteHost: this.remoteHost,
            });
          } else if (c.type === 'image' && c.url) {
            const name = path.basename(c.url.split('?')[0]) || `image-${idx + 1}.png`;
            attachments.push({
              id: `${item.id}-img-${idx}`,
              name,
              path: c.url,
              mimeType: inferMimeType(name, 'image/png'),
              kind: 'image',
            });
          }
        });
        const cleanedRaw = cleanCodexUserPrompt(textParts.join('\n'));
        const extracted = extractDeskPilotAttachmentsFromText(cleanedRaw, this.remoteHost);
        for (const att of extracted.attachments) {
          if (!attachments.some((existing) => existing.path === att.path)) {
            attachments.push(att);
          }
        }
        if (!extracted.text && attachments.length === 0) return null;
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'user',
          content: extracted.text,
          createdAt,
          turnId,
          attachments: attachments.length > 0 ? attachments : undefined,
        };
      }
      case 'agentMessage':
      case 'plan': {
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'assistant',
          content: item.text || '',
          createdAt,
          streaming: isStarted,
          turnId,
        };
      }
      case 'reasoning': {
        const text = [...(item.summary || []), ...(item.content || []).map(String)]
          .filter(Boolean)
          .join('\n');
        if (!text && !isStarted) return null;
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'reasoning',
          content: text,
          createdAt,
          streaming: isStarted,
          turnId,
        };
      }
      case 'commandExecution': {
        const status =
          item.status === 'inProgress' || isStarted
            ? 'running'
            : item.status === 'failed'
              ? 'failed'
              : item.status === 'declined'
                ? 'declined'
                : 'completed';
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'tool',
          content: item.aggregatedOutput || '',
          createdAt,
          streaming: status === 'running',
          turnId,
          tool: {
            name: 'Shell Command',
            status,
            command: item.command,
            cwd: item.cwd,
            output: item.aggregatedOutput || undefined,
            exitCode: item.exitCode ?? null,
            durationMs: item.durationMs ?? null,
          },
        };
      }
      case 'fileChange': {
        const files: ToolFileChange[] = (item.changes || []).map((c) => ({
          path: c.path || 'unknown',
          kind: typeof c.kind === 'string' ? c.kind : c.kind?.type,
          diff: c.diff,
        }));
        const status =
          item.status === 'inProgress' || isStarted
            ? 'running'
            : item.status === 'failed'
              ? 'failed'
              : item.status === 'declined'
                ? 'declined'
                : 'completed';
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'tool',
          content: files.map((f) => `${f.kind || 'edit'} ${f.path}`).join('\n'),
          createdAt,
          streaming: status === 'running',
          turnId,
          tool: {
            name: 'File Change',
            status,
            files,
          },
        };
      }
      case 'mcpToolCall':
      case 'dynamicToolCall': {
        const status =
          item.status === 'inProgress' || isStarted
            ? 'running'
            : item.status === 'failed'
              ? 'failed'
              : 'completed';
        return {
          id: item.id,
          sessionId: publicSessionId,
          role: 'tool',
          content:
            typeof item.result === 'string'
              ? item.result
              : item.result
                ? JSON.stringify(item.result, null, 2)
                : item.error?.message || '',
          createdAt,
          streaming: status === 'running',
          turnId,
          tool: {
            name: item.server ? `${item.server}.${item.tool}` : item.tool || 'Tool Call',
            status,
            input: item.arguments ? JSON.stringify(item.arguments, null, 2) : undefined,
            durationMs: item.durationMs ?? null,
          },
        };
      }
      default:
        return null;
    }
  }
}

export interface CodexAdapterOptions {
  extraSshHosts?: string[];
  disableSsh?: boolean;
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex';

  private readonly extraSshHosts: string[];
  private readonly disableSsh: boolean;
  private localBinary: ResolvedCli | null = null;
  private localVersion?: string;
  private localEndpoint: CodexEndpoint | null = null;
  private readonly sshEndpoints = new Map<string, CodexEndpoint>();
  private events: AdapterEvents | null = null;
  private reason?: string;

  constructor(options?: CodexAdapterOptions) {
    this.extraSshHosts = options?.extraSshHosts || [];
    this.disableSsh = Boolean(options?.disableSsh);
  }

  async init(events: AdapterEvents): Promise<void> {
    this.events = events;
    this.localBinary = resolveCliBinary('codex');

    const startTasks: Promise<void>[] = [];

    if (this.localBinary) {
      this.localVersion = getCliVersion(this.localBinary);
      const bin = this.localBinary;
      this.localEndpoint = new CodexEndpoint({
        spawnFactory: () =>
          spawnResolvedCli(bin, ['app-server'], {
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
        events,
      });
      startTasks.push(
        this.localEndpoint.ensureStarted().catch((err) => {
          this.reason = err instanceof Error ? err.message : String(err);
        }),
      );
    }

    if (!this.disableSsh) {
      const sshBin = resolveCliBinary('ssh');
      const sshHosts = discoverCodexSshHosts(this.extraSshHosts);
      if (sshBin && sshHosts.length > 0) {
        for (const host of sshHosts) {
          const endpoint = new CodexEndpoint({
            remoteHost: host.alias,
            spawnFactory: () => {
              const sshArgs = [
                '-T',
                '-o',
                'BatchMode=yes',
                '-o',
                'ConnectTimeout=8',
                '-o',
                'ServerAliveInterval=30',
                ...(host.sshPort ? ['-p', String(host.sshPort)] : []),
                host.alias,
                'bash -lc \'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"; exec codex app-server\'',
              ];
              return spawnResolvedCli(sshBin, sshArgs, {
                stdio: ['pipe', 'pipe', 'pipe'],
              });
            },
            events,
          });
          this.sshEndpoints.set(host.alias, endpoint);
          startTasks.push(
            endpoint.ensureStarted().catch((err) => {
              console.warn(
                `[deskpilot] Codex SSH (${host.alias}) 暂未连上: ${err instanceof Error ? err.message : String(err)}`,
              );
            }),
          );
        }
      }
    }

    if (!this.localEndpoint && this.sshEndpoints.size === 0) {
      this.reason = '未检测到本机 codex CLI，也未配置 Codex SSH 远端主机';
      return;
    }

    await Promise.allSettled(startTasks);
    this.events?.onStatusChange(this.getStatus());
  }

  async dispose(): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (this.localEndpoint) tasks.push(this.localEndpoint.dispose());
    for (const ep of this.sshEndpoints.values()) tasks.push(ep.dispose());
    await Promise.allSettled(tasks);
  }

  getStatus(): ProviderStatus {
    const connectedSsh = Array.from(this.sshEndpoints.entries())
      .filter(([, ep]) => ep.isConnected)
      .map(([alias]) => alias);
    const localConnected = Boolean(this.localEndpoint?.isConnected);
    const available = Boolean(this.localEndpoint || this.sshEndpoints.size > 0);
    const connected = localConnected || connectedSsh.length > 0;

    let versionStr = this.localVersion || '';
    if (connectedSsh.length > 0) {
      const sshNote = `SSH: ${connectedSsh.join(', ')}`;
      versionStr = versionStr ? `${versionStr} · ${sshNote}` : sshNote;
    } else if (this.sshEndpoints.size > 0 && localConnected) {
      versionStr = `${versionStr || 'local'} · SSH 待连 (${this.sshEndpoints.size})`;
    }

    const models =
      this.localEndpoint?.availableModels.length
        ? this.localEndpoint.availableModels
        : Array.from(this.sshEndpoints.values()).find((ep) => ep.availableModels.length > 0)
            ?.availableModels;

    return {
      id: this.id,
      displayName: this.displayName,
      available,
      connected,
      version: versionStr || undefined,
      reason: connected ? undefined : this.reason || this.localEndpoint?.errorReason,
      models,
      capabilities: {
        streaming: true,
        approvals: true,
        userInput: true,
        createSession: true,
        cancelTurn: true,
        resumeSession: true,
      },
    };
  }

  async listSessions(limit = 100): Promise<SessionSummary[]> {
    const endpoints: CodexEndpoint[] = [];
    if (this.localEndpoint) endpoints.push(this.localEndpoint);
    for (const ep of this.sshEndpoints.values()) endpoints.push(ep);

    const results = await Promise.allSettled(
      endpoints.map((ep) => ep.listSessions(limit)),
    );

    const merged: SessionSummary[] = [];
    for (const res of results) {
      if (res.status === 'fulfilled') {
        merged.push(...res.value);
      }
    }

    return merged.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  async getHistory(sessionId: string): Promise<AdapterSessionHistory> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.getHistory(rawThreadId);
  }

  async createSession(options: {
    cwd?: string;
    remoteHost?: string;
    prompt?: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<SessionSummary> {
    if (options.remoteHost) {
      const sshEp = this.sshEndpoints.get(options.remoteHost);
      if (!sshEp) {
        throw new Error(`未找到 SSH 主机 "${options.remoteHost}" 的 Codex 连接。`);
      }
      return sshEp.createSession(options);
    }
    if (!this.localEndpoint) {
      const firstSsh = this.sshEndpoints.values().next().value;
      if (firstSsh) return firstSsh.createSession(options);
      throw new Error('Codex CLI is not installed.');
    }
    return this.localEndpoint.createSession(options);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { cwd?: string; attachments?: MessageAttachment[] },
  ): Promise<void> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.sendPrompt(rawThreadId, prompt, options?.attachments);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
    return endpoint.cancelTurn(rawThreadId);
  }

  async respondInteraction(reply: InteractionReply): Promise<void> {
    if (this.localEndpoint?.hasInteraction(reply.interactionId)) {
      return this.localEndpoint.respondInteraction(reply);
    }
    for (const ep of this.sshEndpoints.values()) {
      if (ep.hasInteraction(reply.interactionId)) {
        return ep.respondInteraction(reply);
      }
    }
    const { endpoint } = this.resolveEndpointForSession(reply.sessionId);
    return endpoint.respondInteraction(reply);
  }

  watchSession(sessionId: string): void {
    try {
      const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
      endpoint.watchThread(rawThreadId);
    } catch {
      // ignore
    }
  }

  unwatchSession(sessionId: string): void {
    try {
      const { endpoint, rawThreadId } = this.resolveEndpointForSession(sessionId);
      endpoint.unwatchThread(rawThreadId);
    } catch {
      // ignore
    }
  }

  private resolveEndpointForSession(sessionId: string): {
    endpoint: CodexEndpoint;
    rawThreadId: string;
  } {
    const { remoteHost, rawThreadId } = decodeCodexSessionId(sessionId);
    if (remoteHost) {
      const ep = this.sshEndpoints.get(remoteHost);
      if (!ep) {
        throw new Error(`SSH Codex 主机 "${remoteHost}" 当前不可用`);
      }
      return { endpoint: ep, rawThreadId };
    }
    if (!this.localEndpoint) {
      throw new Error('本机 Codex CLI 未安装或不可用');
    }
    return { endpoint: this.localEndpoint, rawThreadId };
  }
}

/**
 * Strips Codex IDE / CLI injected preamble blocks (`# Context from my IDE setup:`,
 * `# Files mentioned by the user:`, `<environment_context>`) so chat bubbles and
 * session titles show the user's actual request cleanly.
 */
export function formatCodexSendError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (/already has an active writer/i.test(raw)) {
    return new Error(
      '该 Codex 会话正被电脑上的 Codex 桌面端（或其他 CLI 窗口）占用写入锁。请先关闭桌面端释放锁，或在手机端新建一个 Codex 会话。',
    );
  }
  if (/is archived/i.test(raw)) {
    return new Error('该 Codex 会话已归档，请先取消归档或在手机端新建会话。');
  }
  if (/already has an active turn/i.test(raw)) {
    return new Error('该 Codex 会话当前正在执行中，请等待本轮完成或先点击停止。');
  }
  return err instanceof Error ? err : new Error(raw);
}

export function cleanCodexUserPrompt(raw: string): string {
  let text = raw.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '').trim();
  const reqMarker = text.match(/##\s*My request for Codex:\s*([\s\S]*)$/i);
  if (reqMarker && reqMarker[1].trim()) {
    return reqMarker[1].trim();
  }
  if (text.startsWith('# Files mentioned by the user:')) {
    const parts = text.split(/\n{2,}/);
    const trailing = parts.filter(
      (p) =>
        !p.startsWith('# Files mentioned by the user:') &&
        !p.startsWith('## ') &&
        !/^[A-Za-z]:[/\\]/.test(p.trim()),
    );
    if (trailing.length > 0) {
      return trailing.join('\n\n').trim();
    }
  }
  return text;
}

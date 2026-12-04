import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { CodexEndpoint } from '../adapters/codex.js';

interface FakeServerBehavior {
  unloadOnUnsubscribe?: boolean;
  failTurnStart?: boolean;
}

class FakeAppServer extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly loadedThreads = new Set<string>();
  readonly methodsCalled: string[] = [];
  stdinEnded = false;
  killed = false;

  constructor(private readonly behavior: FakeServerBehavior = {}) {
    super();

    let buf = '';
    this.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          this.handleMessage(JSON.parse(line) as Record<string, unknown>);
        }
        nl = buf.indexOf('\n');
      }
    });

    this.stdin.on('end', () => {
      this.stdinEnded = true;
      this.loadedThreads.clear();
      setImmediate(() => this.emit('exit', 0));
    });
  }

  kill(): boolean {
    this.killed = true;
    this.loadedThreads.clear();
    setImmediate(() => this.emit('exit', 0));
    return true;
  }

  sendNotification(method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ method, params })}\n`);
  }

  private reply(id: unknown, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ id, result })}\n`);
  }

  private replyError(id: unknown, message: string): void {
    this.stdout.write(`${JSON.stringify({ id, error: { code: -32000, message } })}\n`);
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const method = String(msg.method || '');
    const id = msg.id;
    const params = (msg.params || {}) as Record<string, unknown>;
    if (method) this.methodsCalled.push(method);

    if (id === undefined || id === null) return;

    switch (method) {
      case 'initialize':
        this.reply(id, { userAgent: 'fake-codex' });
        break;
      case 'model/list':
        this.reply(id, { data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', isDefault: true }] });
        break;
      case 'thread/start': {
        const threadId = 'thr-new-1';
        this.loadedThreads.add(threadId);
        this.reply(id, { thread: { id: threadId, cwd: '/tmp', preview: '' } });
        break;
      }
      case 'thread/resume': {
        const threadId = String(params.threadId || '');
        this.loadedThreads.add(threadId);
        this.reply(id, { thread: { id: threadId, cwd: '/tmp' } });
        break;
      }
      case 'turn/start': {
        if (this.behavior.failTurnStart) {
          this.replyError(id, 'simulated turn failure');
          break;
        }
        const turnId = `turn-${this.methodsCalled.length}`;
        this.reply(id, { turn: { id: turnId, status: 'inProgress' } });
        break;
      }
      case 'thread/unsubscribe': {
        const threadId = String(params.threadId || '');
        if (this.behavior.unloadOnUnsubscribe) {
          this.loadedThreads.delete(threadId);
        }
        this.reply(id, { status: 'unsubscribed' });
        break;
      }
      case 'thread/loaded/list':
        this.reply(id, { data: Array.from(this.loadedThreads), nextCursor: null });
        break;
      default:
        this.reply(id, {});
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('CodexEndpoint writer-lock release', () => {
  it('recycles idle app-server process when thread/unsubscribe leaves thread loaded', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: false });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      expect(spawned).toHaveLength(1);

      await endpoint.sendPrompt('thr-1', 'hello');
      expect(spawned[0].loadedThreads.has('thr-1')).toBe(true);

      // Simulate turn completion from Codex
      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-1',
        turn: { id: 'turn-1', status: 'completed' },
      });

      // Old app-server should gracefully close via stdin EOF and respawn a clean process
      await waitFor(() => spawned.length === 2 && spawned[0].stdinEnded);
      await waitFor(() => endpoint.isConnected && spawned[1].methodsCalled.includes('initialize'));

      expect(spawned[0].methodsCalled).toContain('thread/unsubscribe');
      expect(spawned[0].methodsCalled).toContain('thread/loaded/list');
      expect(spawned[0].loadedThreads.size).toBe(0);
      expect(spawned[1].loadedThreads.size).toBe(0);
      expect(endpoint.errorReason).toBeUndefined();

      // Next prompt transparently resumes on the clean standby server
      await endpoint.sendPrompt('thr-1', 'follow up');
      expect(spawned[1].methodsCalled).toContain('thread/resume');
      expect(spawned[1].methodsCalled).toContain('turn/start');
    } finally {
      await endpoint.dispose();
    }
  });

  it('skips process recycle if Codex immediately unloads on thread/unsubscribe', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: true });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      await endpoint.sendPrompt('thr-2', 'hi');

      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-2',
        turn: { id: 'turn-1', status: 'completed' },
      });

      await waitFor(() => spawned[0].methodsCalled.includes('thread/loaded/list'));
      await new Promise((r) => setTimeout(r, 120));

      expect(spawned).toHaveLength(1);
      expect(spawned[0].stdinEnded).toBe(false);
    } finally {
      await endpoint.dispose();
    }
  });

  it('waits until all concurrent turns finish before recycling', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: false });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      await endpoint.sendPrompt('thr-a', 'task A');
      await endpoint.sendPrompt('thr-b', 'task B');

      // Finish A while B is still active
      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-a',
        turn: { id: 'turn-a', status: 'completed' },
      });

      await waitFor(() => spawned[0].methodsCalled.includes('thread/unsubscribe'));
      await new Promise((r) => setTimeout(r, 100));
      // Must NOT recycle while thr-b is running
      expect(spawned).toHaveLength(1);
      expect(spawned[0].stdinEnded).toBe(false);

      // Now finish B -> recycle should release both
      spawned[0].sendNotification('turn/completed', {
        threadId: 'thr-b',
        turn: { id: 'turn-b', status: 'completed' },
      });

      await waitFor(() => spawned.length === 2 && spawned[0].stdinEnded);
      expect(spawned[0].loadedThreads.size).toBe(0);
    } finally {
      await endpoint.dispose();
    }
  });

  it('releases writer lock even when turn/start fails after thread/resume', async () => {
    const spawned: FakeAppServer[] = [];
    const endpoint = new CodexEndpoint({
      spawnFactory: () => {
        const srv = new FakeAppServer({ unloadOnUnsubscribe: false, failTurnStart: true });
        spawned.push(srv);
        return srv as unknown as ChildProcess;
      },
      events: null,
      releaseLockDelayMs: 30,
      recycleDelayMs: 20,
    });

    try {
      await endpoint.ensureStarted();
      await expect(endpoint.sendPrompt('thr-err', 'boom')).rejects.toThrow('simulated turn failure');

      await waitFor(() => spawned.length === 2 && spawned[0].stdinEnded);
      expect(spawned[0].loadedThreads.size).toBe(0);
    } finally {
      await endpoint.dispose();
    }
  });
});

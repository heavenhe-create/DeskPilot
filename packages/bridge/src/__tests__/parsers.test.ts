import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeAntigravitySessionId,
  encodeAntigravitySessionId,
  inferProjectRootFromPath,
  isAntigravityAnnotationArchived,
  parseAgyModelsOutput,
  parseAntigravityTranscriptMessages,
  parseWorkspaceUriToPath,
  readAntigravitySessionSummary,
} from '../adapters/antigravity.js';
import {
  cleanCodexUserPrompt,
  decodeCodexSessionId,
  encodeCodexSessionId,
} from '../adapters/codex.js';
import { parseClaudeJsonlMessages, readClaudeSessionSummary } from '../adapters/claude.js';
import { parseGeminiSessionMessages, readGeminiSessionSummary } from '../adapters/gemini.js';

const tmpFiles: string[] = [];

function createTempFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskpilot-test-'));
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  tmpFiles.push(dir);
  return filePath;
}

afterEach(() => {
  while (tmpFiles.length > 0) {
    const dir = tmpFiles.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Claude JSONL session parser', () => {
  it('extracts summary and conversation history including tools and thinking', () => {
    const jsonl = [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        cwd: '/workspace/demo',
        timestamp: '2026-12-01T10:00:00.000Z',
        message: { role: 'user', content: '检查一下 package.json' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-12-01T10:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: [
            { type: 'thinking', thinking: '先读取 package.json' },
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: { path: 'package.json' } },
            { type: 'text', text: '依赖配置正常。' },
          ],
        },
      }),
    ].join('\n');

    const filePath = createTempFile('session-abc.jsonl', jsonl);
    const summary = readClaudeSessionSummary(filePath, Date.now());
    expect(summary).not.toBeNull();
    expect(summary?.id).toBe('session-abc');
    expect(summary?.provider).toBe('claude');
    expect(summary?.title).toBe('检查一下 package.json');
    expect(summary?.cwd).toBe('/workspace/demo');

    const messages = parseClaudeJsonlMessages(filePath, 'session-abc');
    expect(messages.map((m) => m.role)).toEqual(['user', 'reasoning', 'tool', 'assistant']);
    expect(messages[2].tool?.name).toBe('Read');
    expect(messages[3].content).toBe('依赖配置正常。');
  });
});

describe('Gemini JSON session parser', () => {
  it('extracts summary and messages with thoughts and toolCalls', () => {
    const data = {
      sessionId: 'gem-123',
      startTime: '2026-12-01T11:00:00.000Z',
      lastUpdated: '2026-12-01T11:02:00.000Z',
      messages: [
        {
          id: 'm1',
          type: 'user',
          timestamp: '2026-12-01T11:00:00.000Z',
          content: '总结当前目录结构',
        },
        {
          id: 'm2',
          type: 'gemini',
          timestamp: '2026-12-01T11:01:00.000Z',
          thoughts: [{ subject: 'Plan', description: '列出文件' }],
          toolCalls: [{ id: 'tc1', name: 'list_dir', args: { path: '.' }, result: 'src/' }],
          content: '目录包含 src/ 源码目录。',
        },
      ],
    };

    const filePath = createTempFile('session-gem.json', JSON.stringify(data));
    const summary = readGeminiSessionSummary(filePath, Date.now());
    expect(summary?.id).toBe('gem-123');
    expect(summary?.provider).toBe('gemini');
    expect(summary?.title).toBe('总结当前目录结构');

    const messages = parseGeminiSessionMessages(filePath, 'gem-123');
    expect(messages.map((m) => m.role)).toEqual(['user', 'reasoning', 'tool', 'assistant']);
    expect(messages[3].content).toBe('目录包含 src/ 源码目录。');
  });

  it('parses Gemini CLI v0.72+ JSONL format and skips <session_context>', () => {
    const jsonl = [
      JSON.stringify({
        sessionId: 'gem-jsonl-1',
        startTime: '2026-12-03T03:17:04.122Z',
        lastUpdated: '2026-12-03T03:17:04.122Z',
        kind: 'main',
      }),
      JSON.stringify({
        id: 'ctx-1',
        timestamp: '2026-12-03T03:17:04.123Z',
        type: 'user',
        content: [{ text: '<session_context>\nInternal workspace tree\n</session_context>' }],
      }),
      JSON.stringify({ $set: { lastUpdated: '2026-12-03T03:18:00.000Z' } }),
      JSON.stringify({
        id: 'u1',
        timestamp: '2026-12-03T03:18:01.000Z',
        type: 'user',
        content: [{ text: '帮我分析 DeskPilot 架构' }],
      }),
      JSON.stringify({
        id: 'g1',
        timestamp: '2026-12-03T03:18:05.000Z',
        type: 'gemini',
        content: [{ text: '这是一个三包 monorepo 架构。' }],
      }),
    ].join('\n');

    const filePath = createTempFile('session-2026-12-03.jsonl', jsonl);
    const summary = readGeminiSessionSummary(filePath, Date.now(), 'd:\\dev_workspace\\deskpilot');
    expect(summary?.id).toBe('gem-jsonl-1');
    expect(summary?.title).toBe('帮我分析 DeskPilot 架构');
    expect(summary?.cwd).toBe('d:\\dev_workspace\\deskpilot');

    const messages = parseGeminiSessionMessages(filePath, 'gem-jsonl-1');
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0].content).toBe('帮我分析 DeskPilot 架构');
    expect(messages[1].content).toBe('这是一个三包 monorepo 架构。');
  });
});

describe('Antigravity transcript parser', () => {
  it('extracts user requests, thinking, tool calls, and assistant replies', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-03T03:20:00Z',
        content:
          '<USER_REQUEST>\n帮我总结一下今天的构建结果\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T03:20:03Z',
        model: 'gemini-4-neon-high',
        thinking: 'Checking build logs.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
        content: '全部测试均已通过。',
      }),
    ].join('\n');

    const filePath = createTempFile('transcript.jsonl', jsonl);
    const summary = readAntigravitySessionSummary(
      filePath,
      '50690f79-d451-4395-ad97-2b422d77c769',
      Date.now(),
      'desktop',
    );
    expect(summary?.provider).toBe('antigravity');
    expect(summary?.title).toBe('帮我总结一下今天的构建结果');
    expect(summary?.model).toBe('gemini-4-neon');
    expect(summary?.reasoningEffort).toBe('high');

    const messages = parseAntigravityTranscriptMessages(
      filePath,
      '50690f79-d451-4395-ad97-2b422d77c769',
    );
    expect(messages.map((m) => m.role)).toEqual(['user', 'reasoning', 'tool', 'assistant']);
    expect(messages[0].content).toBe('帮我总结一下今天的构建结果');
    expect(messages[2].tool?.name).toBe('run_command');
    expect(messages[3].content).toBe('全部测试均已通过。');
  });

  it('infers workspace cwd from tool_calls and strips internal update_focus/update_steps noise', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-03T03:20:00Z',
        content: '<USER_REQUEST>\n检查一下 demo-app 项目结构\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T03:20:02Z',
        tool_calls: [
          { name: 'update_focus', args: { focus: '"Reading README"' } },
          { name: 'read_file', args: { Path: '"d:\\\\dev_workspace\\\\demo-app\\\\README.md"' } },
        ],
        content: '已完成检查。',
      }),
    ].join('\n');

    const filePath = createTempFile('transcript.jsonl', jsonl);
    const summary = readAntigravitySessionSummary(filePath, 'test-id', Date.now(), 'desktop');
    expect(summary?.cwd).toBe('d:\\dev_workspace\\demo-app');

    const messages = parseAntigravityTranscriptMessages(filePath, 'test-id');
    expect(messages.filter((m) => m.role === 'tool').map((m) => m.tool?.name)).toEqual([
      'read_file · README.md',
    ]);
  });

  it('infers Unix SSH project roots like /studio/user/repo and round-trips SSH IDs', () => {
    expect(
      inferProjectRootFromPath('/studio/alice/demo-repo/src/main.c'),
    ).toBe('/studio/alice/demo-repo');
    expect(inferProjectRootFromPath('d:\\dev_workspace\\deskpilot\\README.md')).toBe(
      'd:\\dev_workspace\\deskpilot',
    );
    expect(
      inferProjectRootFromPath('/home/alice/.gemini/antigravity/brain/abc/transcript.jsonl'),
    ).toBeNull();

    const encoded = encodeAntigravitySessionId('dev-server', '829d3308-98cd-4081-92d3-0843de0fffd6');
    expect(encoded).toBe('ssh::dev-server::829d3308-98cd-4081-92d3-0843de0fffd6');
    expect(decodeAntigravitySessionId(encoded)).toEqual({
      remoteHost: 'dev-server',
      rawSessionId: '829d3308-98cd-4081-92d3-0843de0fffd6',
    });

    const parsedModels = parseAgyModelsOutput([
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    ].join('\n'));
    expect(parsedModels.models).toEqual([
      {
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        supportedEfforts: ['low', 'high', 'xhigh'],
        defaultEffort: 'high',
        isDefault: true,
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        displayName: 'Orchestrator (Neon)',
        supportedEfforts: undefined,
        defaultEffort: undefined,
        isDefault: false,
      },
    ]);
    expect(parsedModels.variantIds.has('gemini-4-neon-xhigh')).toBe(true);
    expect(parseWorkspaceUriToPath('["file:///d%3A/dev_workspace/local-seek"]')).toBe(
      'd:\\dev_workspace\\local-seek',
    );
    expect(parseWorkspaceUriToPath('["file:///studio/alice/demo-repo"]')).toBe(
      '/studio/alice/demo-repo',
    );
    expect(isAntigravityAnnotationArchived('title:"Demo"  archived:true')).toBe(true);
    expect(isAntigravityAnnotationArchived('title:"Demo"\nis_archived: true\n')).toBe(true);
    expect(isAntigravityAnnotationArchived('title:"Demo"  archived:false')).toBe(false);
    expect(
      isAntigravityAnnotationArchived(
        'title:"App 客户端锁定问题"  last_user_view_time:{seconds:1796367637}',
      ),
    ).toBe(false);
  });
});

describe('cleanCodexUserPrompt', () => {
  it('extracts actual user request from Codex IDE context wrapper', () => {
    const wrapped = `# Context from my IDE setup:\n\n## Active file: foo.ts\n\n## My request for Codex:\n帮我修复这个空指针问题`;
    expect(cleanCodexUserPrompt(wrapped)).toBe('帮我修复这个空指针问题');
  });
});

describe('Codex SSH session ID codec', () => {
  it('keeps local session IDs raw without prefix', () => {
    const encoded = encodeCodexSessionId(undefined, '019a1234-abcd');
    expect(encoded).toBe('019a1234-abcd');
    expect(decodeCodexSessionId(encoded)).toEqual({
      remoteHost: undefined,
      rawThreadId: '019a1234-abcd',
    });
  });

  it('encodes and decodes SSH remote session IDs round-trip', () => {
    const encoded = encodeCodexSessionId('dev-server', '019a1234-abcd');
    expect(encoded).toBe('ssh::dev-server::019a1234-abcd');
    expect(decodeCodexSessionId(encoded)).toEqual({
      remoteHost: 'dev-server',
      rawThreadId: '019a1234-abcd',
    });
  });
});

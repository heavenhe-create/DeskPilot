import { describe, expect, it } from 'vitest';
import { routeVoiceTranscript } from '../voice.js';

describe('routeVoiceTranscript', () => {
  const sampleSessions = [
    { id: 's1', provider: 'codex' as const, title: '修复登录页崩溃 bug' },
    { id: 's2', provider: 'claude' as const, title: 'Refactor payment service' },
    { id: 's3', provider: 'gemini' as const, title: '写一篇周报总结' },
  ];

  it('routes cancel commands', () => {
    expect(routeVoiceTranscript({ transcript: '停止任务' })).toEqual({ action: 'cancel_turn' });
    expect(routeVoiceTranscript({ transcript: '取消当前执行。' })).toEqual({ action: 'cancel_turn' });
    expect(routeVoiceTranscript({ transcript: 'stop task!' })).toEqual({ action: 'cancel_turn' });
  });

  it('routes refresh commands', () => {
    expect(routeVoiceTranscript({ transcript: '刷新会话列表' })).toEqual({
      action: 'refresh_sessions',
    });
    expect(routeVoiceTranscript({ transcript: 'refresh sessions' })).toEqual({
      action: 'refresh_sessions',
    });
  });

  it('routes new session commands with provider and optional prompt', () => {
    expect(
      routeVoiceTranscript({ transcript: '新建一个 codex 会话：检查 git diff' }),
    ).toEqual({
      action: 'new_session',
      provider: 'codex',
      prompt: '检查 git diff',
    });

    expect(
      routeVoiceTranscript({ transcript: 'new gemini session', activeProvider: 'codex' }),
    ).toEqual({
      action: 'new_session',
      provider: 'gemini',
      prompt: undefined,
    });
  });

  it('routes switch session commands by title or provider', () => {
    expect(
      routeVoiceTranscript({
        transcript: '切换到登录页崩溃那个会话',
        sessions: sampleSessions,
      }),
    ).toEqual({
      action: 'switch_session',
      sessionId: 's1',
      provider: 'codex',
      title: '修复登录页崩溃 bug',
    });

    expect(
      routeVoiceTranscript({
        transcript: 'switch to payment service',
        sessions: sampleSessions,
      }),
    ).toEqual({
      action: 'switch_session',
      sessionId: 's2',
      provider: 'claude',
      title: 'Refactor payment service',
    });
  });

  it('passes normal instructions straight through as send_prompt', () => {
    expect(
      routeVoiceTranscript({
        transcript: '帮我把单元测试跑一遍并修掉失败的用例',
        sessions: sampleSessions,
      }),
    ).toEqual({
      action: 'send_prompt',
      prompt: '帮我把单元测试跑一遍并修掉失败的用例',
    });
  });
});

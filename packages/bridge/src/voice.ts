import type { ProviderId, VoiceRouteAction, VoiceRouteRequest } from '@deskpilot/protocol';

const CANCEL_PATTERNS = [
  /^(停止|停掉|取消|中止|打断)(当前)?(任务|执行|运行|回答|生成)?[。！!.]*$/i,
  /^(stop|cancel|abort|interrupt)(\s+(the\s+)?(task|turn|run|agent|it))?[.!]*$/i,
];

const REFRESH_PATTERNS = [
  /^(刷新|更新)(一下)?(会话列表|会话|列表|状态)?[。！!.]*$/i,
  /^(refresh|reload)(\s+(sessions?|list))?[.!]*$/i,
];

const NEW_SESSION_PATTERNS = [
  /^(?:新建|开启|创建|开一个)\s*(?:一个)?\s*(?:新的)?\s*(antigravity|agy|codex|claude(?:\s*code)?|gemini)?\s*(?:会话|对话|任务)(?:[:：,，\s]+(.+))?$/i,
  /^(?:new|start|create)\s+(?:a\s+)?(?:new\s+)?(antigravity|agy|codex|claude(?:\s*code)?|gemini)?\s*(?:session|chat|task)(?:[:,\s]+(.+))?$/i,
];

const SWITCH_SESSION_PATTERNS = [
  /^(?:切换到|切到|切换|打开|进入)\s*(?:会话|对话|任务)?[:：\s]*(.+)$/i,
  /^(?:switch\s+to|open|go\s+to)\s+(?:session\s+)?(.+)$/i,
];

function parseProviderMention(raw?: string): ProviderId | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase().trim();
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity';
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('gemini')) return 'gemini';
  return undefined;
}

/**
 * Deterministic, zero-latency voice intent router.
 * Recognizes explicit control commands (stop/new/switch/refresh) and falls back
 * safely to `send_prompt` so normal instructions are never misrouted.
 */
export function routeVoiceTranscript(req: VoiceRouteRequest): VoiceRouteAction {
  const text = req.transcript.trim();
  if (!text) {
    return { action: 'send_prompt', prompt: '' };
  }

  for (const re of CANCEL_PATTERNS) {
    if (re.test(text)) {
      return { action: 'cancel_turn' };
    }
  }

  for (const re of REFRESH_PATTERNS) {
    if (re.test(text)) {
      return { action: 'refresh_sessions' };
    }
  }

  for (const re of NEW_SESSION_PATTERNS) {
    const m = text.match(re);
    if (m) {
      const provider = parseProviderMention(m[1]) ?? req.activeProvider;
      const extractedPrompt = m[2]?.trim() || undefined;
      return {
        action: 'new_session',
        provider,
        prompt: extractedPrompt,
      };
    }
  }

  if (req.sessions && req.sessions.length > 0) {
    for (const re of SWITCH_SESSION_PATTERNS) {
      const m = text.match(re);
      if (m) {
        const query = m[1]?.trim().toLowerCase();
        if (query) {
          const matched = findBestSessionMatch(query, req.sessions);
          if (matched) {
            return {
              action: 'switch_session',
              sessionId: matched.id,
              provider: matched.provider,
              title: matched.title,
            };
          }
        }
      }
    }
  }

  return { action: 'send_prompt', prompt: text };
}

function findBestSessionMatch(
  query: string,
  sessions: Array<{ id: string; provider: ProviderId; title: string }>,
): { id: string; provider: ProviderId; title: string } | undefined {
  const providerHint = parseProviderMention(query);
  const cleaned = query
    .replace(/^(codex|claude\s*code|claude|gemini)\s*(的)?/i, '')
    .replace(/(那个|这个)?(会话|对话|任务)?[。！!.]*$/g, '')
    .trim();

  let best: { session: { id: string; provider: ProviderId; title: string }; score: number } | undefined;

  for (const s of sessions) {
    const titleLower = s.title.toLowerCase();
    let score = 0;

    if (providerHint && s.provider === providerHint) {
      score += 2;
    }

    if (cleaned && titleLower.includes(cleaned)) {
      score += 10;
    } else if (cleaned) {
      // Partial token overlap
      const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 2);
      for (const tok of tokens) {
        if (titleLower.includes(tok)) score += 4;
      }
    } else if (providerHint && s.provider === providerHint) {
      score += 5;
    }

    if (score > 0 && (!best || score > best.score)) {
      best = { session: s, score };
    }
  }

  return best?.session;
}

export interface CloudAsrStatus {
  configured: boolean;
  provider: 'openai' | 'gemini' | 'none';
}

export function getCloudAsrStatus(): CloudAsrStatus {
  if (process.env.OPENAI_API_KEY) {
    return { configured: true, provider: 'openai' };
  }
  if (process.env.GEMINI_API_KEY) {
    return { configured: true, provider: 'gemini' };
  }
  return { configured: false, provider: 'none' };
}

/**
 * Optional server-side audio transcription hook.
 * Uses OpenAI Whisper (`OPENAI_API_KEY`) or Gemini (`GEMINI_API_KEY`) when configured.
 */
export async function transcribeAudioBuffer(
  audioBuffer: Buffer,
  mimeType = 'audio/webm',
  language = 'zh',
): Promise<{ text: string; provider: 'openai' | 'gemini' }> {
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('wav') ? 'wav' : 'webm';
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audioBuffer)], { type: mimeType }), `voice.${ext}`);
    form.append('model', process.env.DESKPILOT_WHISPER_MODEL || 'whisper-1');
    if (language) form.append('language', language);

    const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
    const res = await fetch(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: form,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI transcription failed (${res.status}): ${errText}`);
    }
    const json = (await res.json()) as { text?: string };
    return { text: json.text?.trim() || '', provider: 'openai' };
  }

  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    const model = process.env.DESKPILOT_GEMINI_ASR_MODEL || 'gemini-2.5-flash';
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: 'Transcribe the following audio accurately into plain text. Return only the transcribed text without extra commentary.',
                },
                {
                  inline_data: {
                    mime_type: mimeType,
                    data: audioBuffer.toString('base64'),
                  },
                },
              ],
            },
          ],
        }),
      },
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini transcription failed (${res.status}): ${errText}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text =
      json.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim() || '';
    return { text, provider: 'gemini' };
  }

  throw new Error(
    'Cloud ASR is not configured. Set OPENAI_API_KEY or GEMINI_API_KEY, or use browser native Web Speech voice input.',
  );
}

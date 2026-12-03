import React, { useEffect, useRef, useState } from 'react';
import { HelpCircle, Mic, MicOff, Send, Sparkles, Square, X, Zap } from 'lucide-react';
import type { UserPreferences } from '../lib/preferences';
import {
  isMediaRecorderSupported,
  isWebSpeechSupported,
  startCloudAudioCapture,
  startWebSpeechRecognition,
  type VoiceSessionHandle,
} from '../lib/voice';

interface VoiceComposerProps {
  baseUrl: string;
  token: string;
  disabled?: boolean;
  isRunning?: boolean;
  cloudAsrAvailable?: boolean;
  prefs: UserPreferences;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onSendText: (text: string, fromVoice: boolean, enableCommandRouting: boolean) => void;
  onCancelTurn: () => void;
}

export const VoiceComposer: React.FC<VoiceComposerProps> = ({
  baseUrl,
  token,
  disabled,
  isRunning,
  cloudAsrAvailable,
  prefs,
  onUpdatePrefs,
  onSendText,
  onCancelTurn,
}) => {
  const [text, setText] = useState('');
  const [recording, setRecording] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);

  const voiceMode = prefs.voiceMode;
  const commandRouting = prefs.voiceCommandRouting;

  const handleRef = useRef<VoiceSessionHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    return () => {
      handleRef.current?.cancel();
    };
  }, []);

  const submitCurrentText = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    onSendText(trimmed, false, false);
    setText('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleVoiceFinal = (transcript: string) => {
    const trimmed = transcript.trim();
    if (!trimmed) return;
    setInterimText('');
    if (voiceMode === 'direct') {
      onSendText(trimmed, true, commandRouting);
    } else {
      setText((prev) => (prev ? `${prev} ${trimmed}` : trimmed));
      textareaRef.current?.focus();
    }
  };

  const toggleRecording = async () => {
    setVoiceError(null);
    if (recording) {
      handleRef.current?.stop();
      return;
    }

    // Prefer native zero-config Web Speech API when available
    if (isWebSpeechSupported()) {
      setRecording(true);
      setInterimText('正在聆听，请说话...');
      const handle = startWebSpeechRecognition({
        lang: prefs.voiceLang,
        onInterim: (t) => setInterimText(t || '正在聆听...'),
        onFinal: handleVoiceFinal,
        onError: (err) => setVoiceError(err),
        onEnd: () => {
          setRecording(false);
          setInterimText('');
          handleRef.current = null;
        },
      });
      handleRef.current = handle;
      return;
    }

    // Fallback to cloud ASR capture if configured
    if (cloudAsrAvailable && isMediaRecorderSupported()) {
      setRecording(true);
      setInterimText('录音中，再次点击结束并转写...');
      const handle = await startCloudAudioCapture({
        baseUrl,
        token,
        lang: prefs.voiceLang.slice(0, 2),
        onFinal: handleVoiceFinal,
        onError: (err) => setVoiceError(err),
        onEnd: () => {
          setRecording(false);
          setInterimText('');
          handleRef.current = null;
        },
      });
      handleRef.current = handle;
      return;
    }

    setVoiceError(
      '当前浏览器不支持网页语音识别。可直接使用手机输入法自带麦克风语音输入，或在电脑端配置 OPENAI_API_KEY / GEMINI_API_KEY 开启云端转写。',
    );
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitCurrentText();
    }
  };

  return (
    <div className="composer-shell">
      {showHelp && (
        <div className="voice-help-card">
          <div className="voice-help-head">
            <strong>语音控制说明</strong>
            <button
              type="button"
              className="voice-help-close"
              onClick={() => setShowHelp(false)}
              aria-label="关闭说明"
            >
              <X size={14} />
            </button>
          </div>
          <ul>
            <li>
              <strong>说完自动发送</strong>：开启后说完话直接发给电脑；关闭则会先把识别出的文字填入输入框，方便修改后再点发送。
            </li>
            <li>
              <strong>口令控制</strong>：配合“说完自动发送”使用，直接说
              <code>停止任务</code>、<code>新建会话</code>、<code>切换到 xxx</code>、
              <code>刷新列表</code> 会直接执行对应操作，其他内容正常作为提问发送。
            </li>
          </ul>
        </div>
      )}

      <div className="composer-toolbar">
        <button
          type="button"
          className={`mode-chip ${voiceMode === 'direct' ? 'active' : ''}`}
          onClick={() =>
            onUpdatePrefs({ voiceMode: voiceMode === 'direct' ? 'preview' : 'direct' })
          }
        >
          <Zap size={12} />
          <span>说完自动发送：{voiceMode === 'direct' ? '开' : '关'}</span>
        </button>

        <button
          type="button"
          className={`mode-chip ${commandRouting ? 'active' : ''}`}
          onClick={() => onUpdatePrefs({ voiceCommandRouting: !commandRouting })}
        >
          <Sparkles size={12} />
          <span>口令控制：{commandRouting ? '开' : '关'}</span>
        </button>

        <button
          type="button"
          className={`help-chip ${showHelp ? 'active' : ''}`}
          onClick={() => setShowHelp((v) => !v)}
          aria-label="语音功能说明"
          title="查看语音控制说明"
        >
          <HelpCircle size={13} />
        </button>

        {isRunning && (
          <button type="button" className="stop-pill" onClick={onCancelTurn}>
            <Square size={11} fill="currentColor" />
            <span>停止任务</span>
          </button>
        )}
      </div>

      {recording && (
        <div className="voice-live-banner">
          <span className="voice-pulse" />
          <span className="voice-live-text">{interimText || '正在聆听...'}</span>
          <button
            type="button"
            className="voice-cancel-link"
            onClick={() => {
              handleRef.current?.cancel();
              setRecording(false);
              setInterimText('');
            }}
          >
            取消
          </button>
        </div>
      )}

      {voiceError && <div className="voice-error-banner">{voiceError}</div>}

      <div className="composer-row">
        <button
          type="button"
          className={`mic-btn ${recording ? 'recording' : ''}`}
          onClick={() => void toggleRecording()}
          disabled={disabled}
          aria-label={recording ? '停止录音' : '开始语音输入'}
          title={recording ? '点击结束说话' : '点击语音输入'}
        >
          {recording ? <MicOff size={19} /> : <Mic size={19} />}
        </button>

        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={disabled}
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = 'auto';
            e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
          }}
          onKeyDown={handleKeyDown}
          placeholder="输入消息，或点左侧语音..."
        />

        <button
          type="button"
          className="send-btn"
          disabled={disabled || !text.trim()}
          onClick={submitCurrentText}
          aria-label="发送"
        >
          <Send size={17} />
        </button>
      </div>
    </div>
  );
};

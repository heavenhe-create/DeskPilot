import React, { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Send, Square } from 'lucide-react';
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
  onSendText,
  onCancelTurn,
}) => {
  const [text, setText] = useState('');
  const [recording, setRecording] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);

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

  const showStopButton = Boolean(isRunning) && !text.trim();

  return (
    <div className="composer-shell">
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
          placeholder={isRunning ? '任务运行中，点击右侧停止...' : '输入消息，或点左侧语音...'}
        />

        {showStopButton ? (
          <button
            type="button"
            className="send-btn stop-mode"
            onClick={onCancelTurn}
            aria-label="停止任务"
            title="停止当前任务"
          >
            <Square size={15} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="send-btn"
            disabled={disabled || !text.trim()}
            onClick={submitCurrentText}
            aria-label="发送"
          >
            <Send size={17} />
          </button>
        )}
      </div>
    </div>
  );
};

import { useBackLayer } from '../lib/backLayers';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Brain,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  GitBranch,
  Image as ImageIcon,
  Layers,
  Lock,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ChatMessage,
  InteractionReply,
  InteractionRequest,
  MessageAttachment,
  SessionSummary,
} from '@deskpilot/protocol';
import { MarkdownContent } from '../lib/markdown';
import { buildMediaPreviewUrl, formatFileSize } from '../lib/media';
import type { UserPreferences } from '../lib/preferences';
import { ApprovalCard } from './ApprovalCard';
import { formatModelMeta, providerBadgeLabel } from './SessionList';
import { VoiceComposer } from './VoiceComposer';

interface ChatViewProps {
  baseUrl: string;
  token: string;
  session: SessionSummary;
  messages: ChatMessage[];
  pendingInteractions: InteractionRequest[];
  loadingHistory: boolean;
  refreshingHistory?: boolean;
  writerLocked?: boolean;
  hasPendingLockedPrompt?: boolean;
  forking?: boolean;
  cloudAsrAvailable: boolean;
  prefs: UserPreferences;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onBack: () => void;
  onRefreshHistory?: () => void;
  onRetryLocked?: () => void;
  onForkSession?: () => void;
  onDismissLock?: () => void;
  onSendText: (
    text: string,
    fromVoice: boolean,
    enableCommandRouting: boolean,
    attachments?: MessageAttachment[],
  ) => void;
  onCancelTurn: () => void;
  onReplyInteraction: (reply: InteractionReply) => void;
}

type RenderEntry =
  | { kind: 'message'; message: ChatMessage }
  | { kind: 'steps'; id: string; steps: ChatMessage[] };

const SingleStepItem: React.FC<{ message: ChatMessage }> = ({ message }) => {
  const [open, setOpen] = useState(message.tool?.status === 'running');

  if (message.role === 'reasoning') {
    return (
      <div className="step-item reasoning-item">
        <button type="button" className="collapse-head" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Brain size={13} />
          <span className="tool-title">
            思考过程{message.streaming ? '（思考中...）' : ''}
          </span>
        </button>
        {open && <div className="collapse-body">{message.content}</div>}
      </div>
    );
  }

  const tool = message.tool;
  const outputText = tool?.output || message.content;
  const truncatedOutput =
    outputText && outputText.length > 4000
      ? `${outputText.slice(0, 4000)}\n\n...（输出较长，已截断显示前 4000 字符）`
      : outputText;

  return (
    <div className={`step-item tool-${tool?.status || 'completed'}`}>
      <button type="button" className="collapse-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {tool?.command ? <Terminal size={13} /> : <Wrench size={13} />}
        <span className="tool-title">
          {tool?.name || '工具调用'}
          {tool?.command ? `: ${tool.command}` : ''}
        </span>
        <span className={`tool-badge ${tool?.status || 'completed'}`}>
          {tool?.status === 'running'
            ? '执行中'
            : tool?.status === 'failed'
              ? '失败'
              : tool?.status === 'declined'
                ? '已拒绝'
                : '完成'}
        </span>
      </button>
      {open && (
        <div className="collapse-body">
          {tool?.cwd && <div className="tool-meta">目录：{tool.cwd}</div>}
          {tool?.input && (
            <pre className="tool-pre">
              <code>{tool.input}</code>
            </pre>
          )}
          {tool?.files && tool.files.length > 0 && (
            <ul className="tool-files">
              {tool.files.map((f, i) => (
                <li key={i}>
                  <span className="file-kind">{f.kind || 'edit'}</span>
                  <code>{f.path}</code>
                </li>
              ))}
            </ul>
          )}
          {truncatedOutput && (
            <pre className="tool-pre">
              <code>{truncatedOutput}</code>
            </pre>
          )}
        </div>
      )}
    </div>
  );
};

const StepGroupCard: React.FC<{ steps: ChatMessage[]; defaultExpanded: boolean }> = ({
  steps,
  defaultExpanded,
}) => {
  const hasRunning = steps.some((s) => s.streaming || s.tool?.status === 'running');
  const [open, setOpen] = useState(hasRunning || defaultExpanded);

  useEffect(() => {
    if (hasRunning) setOpen(true);
  }, [hasRunning]);

  useEffect(() => {
    if (!hasRunning) setOpen(defaultExpanded);
  }, [defaultExpanded, hasRunning]);

  const toolCount = steps.filter((s) => s.role === 'tool').length;
  const thinkCount = steps.filter((s) => s.role === 'reasoning').length;

  const summaryParts: string[] = [];
  if (thinkCount > 0) summaryParts.push(`${thinkCount} 段思考`);
  if (toolCount > 0) summaryParts.push(`${toolCount} 次工具调用`);

  return (
    <div className={`step-group-card ${hasRunning ? 'running' : ''}`}>
      <button type="button" className="step-group-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Layers size={14} />
        <span className="step-group-label">
          {hasRunning ? '正在执行步骤' : '执行过程'} · {summaryParts.join(' / ') || `${steps.length} 步`}
        </span>
      </button>
      {open && (
        <div className="step-group-list">
          {steps.map((step) => (
            <SingleStepItem key={step.id} message={step} />
          ))}
        </div>
      )}
    </div>
  );
};

const MessageAttachments: React.FC<{
  attachments: MessageAttachment[];
  baseUrl: string;
  token: string;
  defaultRemoteHost?: string;
  onPreviewImage: (src: string, alt?: string) => void;
}> = ({ attachments, baseUrl, token, defaultRemoteHost, onPreviewImage }) => {
  const [brokenIds, setBrokenIds] = useState<Record<string, boolean>>({});
  const images = attachments.filter((a) => a.kind === 'image');
  const files = attachments.filter((a) => a.kind !== 'image');

  return (
    <div className="msg-attachments">
      {images.length > 0 && (
        <div className={`msg-image-grid count-${Math.min(images.length, 3)}`}>
          {images.map((att) => {
            const url = buildMediaPreviewUrl(
              baseUrl,
              token,
              att.path,
              att.remoteHost || defaultRemoteHost,
            );
            if (!url || brokenIds[att.id]) {
              return (
                <div key={att.id} className="msg-file-chip" title={att.path}>
                  <ImageIcon size={14} />
                  <span className="msg-file-name">{att.name}</span>
                </div>
              );
            }
            return (
              <button
                key={att.id}
                type="button"
                className="msg-image-thumb-btn"
                onClick={() => onPreviewImage(url, att.name)}
                title={`点击查看大图 · ${att.name}`}
              >
                <img
                  src={url}
                  alt={att.name}
                  className="msg-image-thumb"
                  loading="lazy"
                  onError={() => setBrokenIds((prev) => ({ ...prev, [att.id]: true }))}
                />
              </button>
            );
          })}
        </div>
      )}

      {files.length > 0 && (
        <div className="msg-file-list">
          {files.map((att) => (
            <div key={att.id} className="msg-file-chip" title={att.path}>
              <FileText size={14} />
              <span className="msg-file-name">{att.name}</span>
              {att.size ? <span className="msg-file-size">{formatFileSize(att.size)}</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const ChatView: React.FC<ChatViewProps> = ({
  baseUrl,
  token,
  session,
  messages,
  pendingInteractions,
  loadingHistory,
  refreshingHistory = false,
  writerLocked = false,
  hasPendingLockedPrompt = false,
  forking = false,
  cloudAsrAvailable,
  prefs,
  onUpdatePrefs,
  onBack,
  onRefreshHistory,
  onRetryLocked,
  onForkSession,
  onDismissLock,
  onSendText,
  onCancelTurn,
  onReplyInteraction,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const prevSessionIdRef = useRef<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  useBackLayer(optionsOpen, () => setOptionsOpen(false));
  const optionsMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!optionsOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (optionsMenuRef.current && !optionsMenuRef.current.contains(e.target as Node)) {
        setOptionsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOptionsOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [optionsOpen]);

  // Coalesce consecutive reasoning + tool items into sleek collapsible groups
  const entries = useMemo<RenderEntry[]>(() => {
    const result: RenderEntry[] = [];
    let currentSteps: ChatMessage[] = [];

    const flushSteps = () => {
      if (currentSteps.length === 0) return;
      result.push({
        kind: 'steps',
        id: `steps-${currentSteps[0].id}`,
        steps: currentSteps,
      });
      currentSteps = [];
    };

    for (const msg of messages) {
      if (msg.role === 'tool' || msg.role === 'reasoning') {
        currentSteps.push(msg);
      } else {
        if (msg.role === 'assistant' && !msg.content.trim() && !msg.streaming) {
          continue;
        }
        flushSteps();
        result.push({ kind: 'message', message: msg });
      }
    }
    flushSteps();
    return result;
  }, [messages]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceToBottom < 120;
  };

  // Always jump to bottom when switching sessions
  useEffect(() => {
    if (prevSessionIdRef.current !== session.id) {
      prevSessionIdRef.current = session.id;
      stickToBottomRef.current = true;
      requestAnimationFrame(() => {
        bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
      });
    }
  }, [session.id, messages.length]);

  // Smooth scroll on live incoming deltas only when user hasn't scrolled up
  useEffect(() => {
    if (stickToBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages.length, messages[messages.length - 1]?.content, pendingInteractions.length]);

  const isRunning = session.status === 'running';
  const { modelLabel, effortLabel } = formatModelMeta(session.model, session.reasoningEffort);
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);
  useBackLayer(Boolean(lightbox), () => setLightbox(null));

  const resolveMediaUrl = useCallback(
    (rawSrc: string) => buildMediaPreviewUrl(baseUrl, token, rawSrc, session.remoteHost),
    [baseUrl, token, session.remoteHost],
  );

  const handlePreviewImage = useCallback((src: string, alt?: string) => {
    setLightbox({ src, alt });
  }, []);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  return (
    <section className="chat-pane">
      <header className="chat-header chat-header-stacked">
        <div className="chat-header-top">
          <button
            type="button"
            className="icon-btn mobile-only"
            onClick={onBack}
            aria-label="返回列表"
          >
            <ArrowLeft size={19} />
          </button>

          <h2 className="chat-header-title" title={session.title}>
            {session.title}
          </h2>

          <div className="chat-header-right">
            <span className={`status-chip status-${session.status}`}>
              {session.status === 'running' && (
                <>
                  <span className="running-wave" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span>处理中</span>
                </>
              )}
              {session.status === 'waiting_approval' && '等你审批'}
              {session.status === 'waiting_input' && '等你回答'}
              {session.status === 'error' && '出错'}
              {session.status === 'idle' && '空闲'}
            </span>
            {onRefreshHistory && (
              <button
                type="button"
                className="icon-btn"
                onClick={onRefreshHistory}
                title="刷新当前会话"
                aria-label="刷新当前会话"
              >
                <RefreshCw size={15} className={refreshingHistory ? 'ptr-icon spinning' : undefined} />
              </button>
            )}
            <div className="chat-options-anchor" ref={optionsMenuRef}>
              <button
                type="button"
                className={`icon-btn ${optionsOpen ? 'active-subtle' : ''}`}
                onClick={() => setOptionsOpen((v) => !v)}
                title="语音与显示开关"
                aria-label="语音与显示开关"
                aria-expanded={optionsOpen}
              >
                <SlidersHorizontal size={15} />
              </button>
              {optionsOpen && (
                <div className="chat-options-popover" role="dialog" aria-label="快捷开关">
                  <div className="mode-popover-header">快捷开关</div>
                  {cloudAsrAvailable && (
                    <>
                      <div className="pref-row compact-pref-row">
                        <div className="pref-copy">
                          <strong>说完自动发送</strong>
                          <span>关闭时先填入输入框预览</span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={prefs.voiceMode === 'direct'}
                          className={`toggle-switch ${prefs.voiceMode === 'direct' ? 'on' : ''}`}
                          onClick={() =>
                            onUpdatePrefs({
                              voiceMode: prefs.voiceMode === 'direct' ? 'preview' : 'direct',
                            })
                          }
                        >
                          <span />
                        </button>
                      </div>
                      <div className="pref-row compact-pref-row">
                        <div className="pref-copy">
                          <strong>口令控制</strong>
                          <span>支持“停止任务 / 新建会话 / 切换到…”</span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={prefs.voiceCommandRouting}
                          className={`toggle-switch ${prefs.voiceCommandRouting ? 'on' : ''}`}
                          onClick={() =>
                            onUpdatePrefs({ voiceCommandRouting: !prefs.voiceCommandRouting })
                          }
                        >
                          <span />
                        </button>
                      </div>
                    </>
                  )}
                  <div className="pref-row compact-pref-row">
                    <div className="pref-copy">
                      <strong>默认展开步骤</strong>
                      <span>显示思考与工具调用详情</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prefs.autoExpandSteps}
                      className={`toggle-switch ${prefs.autoExpandSteps ? 'on' : ''}`}
                      onClick={() =>
                        onUpdatePrefs({ autoExpandSteps: !prefs.autoExpandSteps })
                      }
                    >
                      <span />
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="chat-header-meta-strip">
          <span className={`provider-tag provider-${session.provider}`}>
            {providerBadgeLabel(session.provider)}
          </span>
          {session.remoteHost && <span className="ssh-badge">SSH</span>}
          {(modelLabel || effortLabel) && (
            <span className="chat-model-badge">
              {modelLabel}
              {modelLabel && effortLabel ? ' · ' : ''}
              {effortLabel}
            </span>
          )}
          <span className="chat-header-cwd" title={session.cwd}>
            <Folder size={12} />
            <span>
              {session.remoteHost ? `${session.remoteHost} · ${session.cwd}` : session.cwd}
            </span>
          </span>
        </div>
      </header>

      <div className="chat-messages" ref={scrollRef} onScroll={handleScroll}>
        {loadingHistory && entries.length === 0 ? (
          <div className="chat-loading">正在同步电脑端会话历史...</div>
        ) : entries.length === 0 ? (
          <div className="chat-empty">
            <p>会话已就绪，直接输入文字或点击底部麦克风下发任务。</p>
            <span>手机锁屏或切后台不会中断电脑上正在执行的 Agent 任务。</span>
          </div>
        ) : (
          entries.map((entry) => {
            if (entry.kind === 'steps') {
              return (
                <StepGroupCard
                  key={entry.id}
                  steps={entry.steps}
                  defaultExpanded={prefs.autoExpandSteps}
                />
              );
            }
            const msg = entry.message;
            if (msg.role === 'system') {
              return (
                <div key={msg.id} className="msg-system">
                  {msg.content}
                </div>
              );
            }
            return (
              <div key={msg.id} className={`msg-row msg-${msg.role}`}>
                <div className="msg-bubble">
                  {msg.attachments && msg.attachments.length > 0 && (
                    <MessageAttachments
                      attachments={msg.attachments}
                      baseUrl={baseUrl}
                      token={token}
                      defaultRemoteHost={session.remoteHost}
                      onPreviewImage={handlePreviewImage}
                    />
                  )}
                  {msg.role === 'user' ? (
                    msg.content ? <div className="msg-user-text">{msg.content}</div> : null
                  ) : (
                    <MarkdownContent
                      content={msg.content}
                      streaming={msg.streaming}
                      mediaResolver={resolveMediaUrl}
                      onPreviewImage={handlePreviewImage}
                    />
                  )}
                </div>
              </div>
            );
          })
        )}

        {isRunning &&
          pendingInteractions.length === 0 &&
          !messages[messages.length - 1]?.streaming &&
          (messages.length === 0 || messages[messages.length - 1]?.role === 'user') && (
            <div className="thinking-indicator" aria-live="polite">
              <span className="thinking-dots">
                <i />
                <i />
                <i />
              </span>
              <span>{providerBadgeLabel(session.provider)} 正在思考...</span>
            </div>
          )}

        {pendingInteractions.map((interaction) => (
          <ApprovalCard
            key={interaction.id}
            interaction={interaction}
            onReply={onReplyInteraction}
          />
        ))}

        <div ref={bottomRef} />
      </div>

      {writerLocked && session.provider === 'codex' && (
        <div className="writer-lock-banner" role="alert">
          <div className="writer-lock-top">
            <div className="writer-lock-icon">
              <Lock size={15} />
            </div>
            <div className="writer-lock-copy">
              <strong>已在电脑端 Codex 中打开</strong>
              <span>请先在电脑端关闭该会话后再重试，或直接创建聊天分支继续对话。</span>
            </div>
            {onDismissLock && (
              <button
                type="button"
                className="icon-btn writer-lock-close"
                onClick={onDismissLock}
                aria-label="关闭提示"
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="writer-lock-actions">
            {onRetryLocked && (
              <button type="button" className="writer-lock-btn ghost" onClick={onRetryLocked}>
                <RefreshCw size={13} />
                <span>{hasPendingLockedPrompt ? '重试发送' : '重试'}</span>
              </button>
            )}
            {onForkSession && (
              <button
                type="button"
                className="writer-lock-btn primary"
                onClick={onForkSession}
                disabled={forking}
              >
                <GitBranch size={13} />
                <span>
                  {forking
                    ? '正在创建分支...'
                    : hasPendingLockedPrompt
                      ? '创建分支并发送'
                      : '创建聊天分支'}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      <VoiceComposer
        baseUrl={baseUrl}
        token={token}
        sessionId={session.id}
        remoteHost={session.remoteHost}
        isRunning={isRunning}
        cloudAsrAvailable={cloudAsrAvailable}
        prefs={prefs}
        onUpdatePrefs={onUpdatePrefs}
        onSendText={onSendText}
        onCancelTurn={onCancelTurn}
      />

      {lightbox && (
        <div
          className="image-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            className="image-lightbox-close"
            onClick={() => setLightbox(null)}
            aria-label="关闭预览"
          >
            <X size={20} />
          </button>
          <div className="image-lightbox-body" onClick={(e) => e.stopPropagation()}>
            <img src={lightbox.src} alt={lightbox.alt || '预览图片'} className="image-lightbox-img" />
            {lightbox.alt && <div className="image-lightbox-caption">{lightbox.alt}</div>}
          </div>
        </div>
      )}
    </section>
  );
};

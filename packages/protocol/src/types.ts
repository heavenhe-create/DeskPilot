export const PROTOCOL_VERSION = 1 as const;

export type ProviderId = 'antigravity' | 'codex' | 'claude' | 'gemini' | 'demo';

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'error';

export interface ProviderCapabilities {
  streaming: boolean;
  approvals: boolean;
  userInput: boolean;
  createSession: boolean;
  cancelTurn: boolean;
  resumeSession: boolean;
}

export interface ProviderModelOption {
  id: string;
  displayName: string;
  supportedEfforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface ProviderStatus {
  id: ProviderId;
  displayName: string;
  available: boolean;
  connected: boolean;
  version?: string;
  reason?: string;
  models?: ProviderModelOption[];
  capabilities: ProviderCapabilities;
}

export interface SessionSummary {
  id: string;
  provider: ProviderId;
  title: string;
  cwd: string;
  remoteHost?: string;
  status: SessionStatus;
  updatedAt: number;
  createdAt: number;
  model?: string;
  reasoningEffort?: string;
  activeTurnId?: string;
  pendingInteractionCount: number;
  preview?: string;
}

export interface ToolFileChange {
  path: string;
  kind?: string;
  diff?: string;
}

export interface ToolCallInfo {
  name: string;
  status: 'running' | 'completed' | 'failed' | 'declined';
  command?: string;
  cwd?: string;
  input?: string;
  output?: string;
  files?: ToolFileChange[];
  exitCode?: number | null;
  durationMs?: number | null;
}

export type ChatRole = 'user' | 'assistant' | 'system' | 'tool' | 'reasoning';

export interface MessageAttachment {
  id: string;
  name: string;
  /** Absolute path on the target host (local machine or SSH host), or HTTP(S) URL. */
  path: string;
  mimeType: string;
  size?: number;
  kind: 'image' | 'file';
  remoteHost?: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: ChatRole;
  content: string;
  createdAt: number;
  streaming?: boolean;
  turnId?: string;
  tool?: ToolCallInfo;
  attachments?: MessageAttachment[];
}

export interface UserInputOption {
  label: string;
  description?: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: UserInputOption[];
}

export type InteractionKind = 'command_approval' | 'file_approval' | 'user_input';

export interface InteractionRequest {
  id: string;
  sessionId: string;
  provider: ProviderId;
  turnId?: string;
  kind: InteractionKind;
  title: string;
  description?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  files?: ToolFileChange[];
  questions?: UserInputQuestion[];
  createdAt: number;
}

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

export interface InteractionReply {
  interactionId: string;
  sessionId: string;
  provider: ProviderId;
  decision?: ApprovalDecision;
  answers?: Record<string, string[]>;
}

export type VoiceRouteAction =
  | { action: 'send_prompt'; prompt: string }
  | { action: 'cancel_turn' }
  | { action: 'new_session'; provider?: ProviderId; prompt?: string }
  | { action: 'switch_session'; sessionId: string; provider: ProviderId; title: string }
  | { action: 'refresh_sessions' };

export interface VoiceRouteRequest {
  transcript: string;
  activeSessionId?: string;
  activeProvider?: ProviderId;
  sessions?: Array<{
    id: string;
    provider: ProviderId;
    title: string;
  }>;
}

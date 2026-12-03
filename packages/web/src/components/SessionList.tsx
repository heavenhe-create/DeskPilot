import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderKanban,
  FolderOpen,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type { ProviderId, ProviderStatus, SessionSummary } from '@deskpilot/protocol';
import type { GroupMode } from '../lib/preferences';
import type { ConnectionPhase } from '../lib/wsClient';

interface SessionListProps {
  hostName: string;
  defaultCwd: string;
  phase: ConnectionPhase;
  providers: ProviderStatus[];
  sessions: SessionSummary[];
  activeKey: string | null;
  groupMode: GroupMode;
  onChangeGroupMode: (mode: GroupMode) => void;
  onSelectSession: (session: SessionSummary) => void;
  onRefresh: () => void;
  onCreateSession: (
    provider: ProviderId,
    cwd: string,
    prompt?: string,
    remoteHost?: string,
  ) => void;
  onOpenSettings: () => void;
}

interface ProjectGroup {
  key: string;
  name: string;
  tag?: string;
  remoteHost?: string;
  fullPath: string;
  isVirtual?: boolean;
  sessions: SessionSummary[];
  providers: ProviderId[];
  latestSession: SessionSummary;
  latestUpdatedAt: number;
  hasRunning: boolean;
  hasWaiting: boolean;
}

export function providerBadgeLabel(provider: ProviderId): string {
  switch (provider) {
    case 'antigravity':
      return 'Antigravity';
    case 'codex':
      return 'Codex';
    case 'claude':
      return 'Claude';
    case 'gemini':
      return 'Gemini';
    case 'demo':
      return 'Demo';
  }
}

function shortProviderTabLabel(provider: ProviderId): string {
  switch (provider) {
    case 'antigravity':
      return 'AGY';
    case 'codex':
      return 'Codex';
    case 'claude':
      return 'Claude';
    case 'gemini':
      return 'Gemini';
    case 'demo':
      return 'Demo';
  }
}

export function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  return `${Math.floor(diffSec / 86400)}天前`;
}

function isCodexScratchPath(cwd: string): boolean {
  return /[\\/]documents[\\/]codex[\\/]/i.test(cwd);
}

function isWorktreePath(cwd: string): boolean {
  return /[\\/]\.(?:code-worktree|worktrees?)[\\/]/i.test(cwd);
}

function folderBasename(cwd: string): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '未分类';
  if (isCodexScratchPath(cleaned)) return '临时对话';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function classifyProjectGroup(
  cwd: string,
  remoteHost?: string,
): {
  key: string;
  name: string;
  tag?: string;
  remoteHost?: string;
  fullPath: string;
  isVirtual?: boolean;
} {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  if (remoteHost) {
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] || remoteHost;
    return {
      key: `ssh:${remoteHost}:${cleaned || '~'}`,
      name,
      tag: `SSH · ${remoteHost}`,
      remoteHost,
      fullPath: cleaned || '~',
      isVirtual: false,
    };
  }
  if (!cleaned) {
    return { key: '__uncategorized__', name: '未分类会话', fullPath: '', isVirtual: true };
  }
  if (isCodexScratchPath(cleaned)) {
    return {
      key: '__codex_scratch__',
      name: '临时对话',
      tag: 'Codex 沙盒',
      fullPath: cleaned,
      isVirtual: true,
    };
  }
  const normalized = /^[A-Za-z]:/.test(cleaned)
    ? cleaned.replace(/\//g, '\\').toLowerCase()
    : cleaned;
  const parts = cleaned.split(/[\\/]/);
  const name = parts[parts.length - 1] || cleaned;
  const worktree = isWorktreePath(cleaned);
  return {
    key: normalized,
    name,
    tag: worktree ? 'worktree' : undefined,
    fullPath: cleaned,
    isVirtual: !/[\\/]/.test(cleaned),
  };
}

export const SessionList: React.FC<SessionListProps> = ({
  hostName,
  defaultCwd,
  phase,
  providers,
  sessions,
  activeKey,
  groupMode,
  onChangeGroupMode,
  onSelectSession,
  onRefresh,
  onCreateSession,
  onOpenSettings,
}) => {
  const [filterProvider, setFilterProvider] = useState<ProviderId | 'all'>('all');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const availableProviders = useMemo(
    () => providers.filter((p) => p.available),
    [providers],
  );

  const [newProvider, setNewProvider] = useState<ProviderId>('antigravity');
  const [newCwd, setNewCwd] = useState(defaultCwd);
  const [newRemoteHost, setNewRemoteHost] = useState<string | undefined>(undefined);
  const [newPrompt, setNewPrompt] = useState('');

  const openCreateModal = (
    presetCwd?: string,
    presetRemoteHost?: string,
    presetProvider?: ProviderId,
  ) => {
    const supportsSsh = (id: ProviderId) => id === 'codex' || id === 'antigravity';
    let preferred: ProviderId;
    if (presetRemoteHost) {
      if (filterProvider !== 'all' && supportsSsh(filterProvider)) {
        preferred = filterProvider;
      } else if (presetProvider && supportsSsh(presetProvider)) {
        preferred = presetProvider;
      } else {
        preferred = availableProviders.find((p) => supportsSsh(p.id))?.id || 'codex';
      }
    } else {
      preferred =
        (filterProvider !== 'all' && availableProviders.find((p) => p.id === filterProvider)?.id) ||
        availableProviders[0]?.id ||
        'codex';
    }
    setNewProvider(preferred);
    setNewCwd(presetCwd || defaultCwd);
    setNewRemoteHost(presetRemoteHost);
    setNewPrompt('');
    setCreating(true);
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const canUseRemote = newProvider === 'codex' || newProvider === 'antigravity';
    onCreateSession(
      newProvider,
      newCwd.trim() || defaultCwd,
      newPrompt.trim() || undefined,
      canUseRemote ? newRemoteHost : undefined,
    );
    setCreating(false);
  };

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (filterProvider !== 'all' && s.provider !== filterProvider) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        (s.remoteHost || '').toLowerCase().includes(q) ||
        s.provider.toLowerCase().includes(q)
      );
    });
  }, [sessions, filterProvider, search]);

  // Quick-continue pinned items: active/waiting tasks first, else top 2 most recent
  const quickContinueSessions = useMemo(() => {
    if (search.trim() || groupMode !== 'project') return [];
    const urgent = filteredSessions.filter(
      (s) =>
        s.status === 'waiting_approval' ||
        s.status === 'waiting_input' ||
        s.status === 'running',
    );
    if (urgent.length > 0) {
      const rest = filteredSessions.filter((s) => !urgent.includes(s));
      return [...urgent, ...rest].slice(0, Math.max(2, Math.min(urgent.length, 3)));
    }
    return filteredSessions.slice(0, 2);
  }, [filteredSessions, search, groupMode]);

  const projectGroups = useMemo<ProjectGroup[]>(() => {
    const map = new Map<string, ProjectGroup>();
    for (const s of filteredSessions) {
      const info = classifyProjectGroup(s.cwd, s.remoteHost);
      let group = map.get(info.key);
      if (!group) {
        group = {
          key: info.key,
          name: info.name,
          tag: info.tag,
          remoteHost: info.remoteHost,
          fullPath: info.fullPath,
          isVirtual: info.isVirtual,
          sessions: [],
          providers: [],
          latestSession: s,
          latestUpdatedAt: s.updatedAt,
          hasRunning: false,
          hasWaiting: false,
        };
        map.set(info.key, group);
      }
      group.sessions.push(s);
      if (!group.providers.includes(s.provider)) {
        group.providers.push(s.provider);
      }
      if (s.updatedAt > group.latestUpdatedAt) {
        group.latestUpdatedAt = s.updatedAt;
        group.latestSession = s;
      }
      if (s.status === 'running') group.hasRunning = true;
      if (s.status === 'waiting_approval' || s.status === 'waiting_input') group.hasWaiting = true;
    }

    return Array.from(map.values()).sort((a, b) => {
      const aUrgent = a.hasRunning || a.hasWaiting ? 1 : 0;
      const bUrgent = b.hasRunning || b.hasWaiting ? 1 : 0;
      if (aUrgent !== bUrgent) return bUrgent - aUrgent;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });
  }, [filteredSessions]);

  const isGroupExpanded = (group: ProjectGroup): boolean => {
    if (search.trim()) return true;
    if (expandedGroups[group.key] !== undefined) {
      return expandedGroups[group.key];
    }
    if (activeKey && group.sessions.some((s) => `${s.provider}:${s.id}` === activeKey)) {
      return true;
    }
    return false;
  };

  const toggleGroup = (group: ProjectGroup) => {
    const currentlyExpanded = isGroupExpanded(group);
    setExpandedGroups((prev) => ({
      ...prev,
      [group.key]: !currentlyExpanded,
    }));
  };

  const renderSessionCard = (session: SessionSummary, compact = false) => {
    const key = `${session.provider}:${session.id}`;
    const isSelected = key === activeKey;
    const isUrgent =
      session.status === 'waiting_approval' || session.status === 'waiting_input';

    return (
      <button
        key={key}
        type="button"
        className={`session-item ${isSelected ? 'selected' : ''} ${isUrgent ? 'urgent' : ''}`}
        onClick={() => onSelectSession(session)}
      >
        <div className="session-item-top">
          <div className="session-item-badges">
            <span className={`provider-tag provider-${session.provider}`}>
              {providerBadgeLabel(session.provider)}
            </span>
            {session.remoteHost && <span className="ssh-badge">SSH</span>}
            {compact && (
              <span className="session-project-inline">{folderBasename(session.cwd)}</span>
            )}
          </div>
          {session.status === 'idle' ? (
            <span className="session-time">{formatRelativeTime(session.updatedAt)}</span>
          ) : (
            <span className={`status-chip status-${session.status}`}>
              {session.status === 'running' && '运行中'}
              {session.status === 'waiting_approval' && (
                <>
                  <ShieldAlert size={11} /> 等你审批
                </>
              )}
              {session.status === 'waiting_input' && '等你回答'}
              {session.status === 'error' && '出错'}
            </span>
          )}
        </div>
        <div className="session-title">{session.title}</div>
        {!compact && (
          <div className="session-item-bottom">
            <span className="session-cwd">
              <Folder size={12} />
              {folderBasename(session.cwd)}
            </span>
            <span className="session-time">{formatRelativeTime(session.updatedAt)}</span>
          </div>
        )}
      </button>
    );
  };

  const tabCount = 1 + providers.length;

  return (
    <aside className="sidebar">
      <header className="sidebar-header">
        <div className="host-identity">
          <span className={`conn-dot ${phase}`} />
          <div className="host-identity-text">
            <strong>DeskPilot</strong>
            <span>
              {phase === 'connected'
                ? `${hostName || '本机'} · ${availableProviders.length} 个 Agent 在线`
                : phase === 'connecting'
                  ? '正在连接...'
                  : '未连接'}
            </span>
          </div>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn-new-compact"
            onClick={() => openCreateModal()}
            disabled={availableProviders.length === 0}
            title="新建会话"
          >
            <Plus size={14} />
            <span>新建</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onRefresh}
            title="刷新会话列表"
            aria-label="刷新会话列表"
          >
            <RefreshCw size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onOpenSettings}
            title="设置与连接"
            aria-label="设置与连接"
          >
            <Settings size={16} />
          </button>
        </div>
      </header>

      <div
        className="provider-tabs-grid"
        style={{ gridTemplateColumns: `repeat(${Math.min(tabCount, 5)}, minmax(0, 1fr))` }}
      >
        <button
          type="button"
          className={`provider-tab ${filterProvider === 'all' ? 'active' : ''}`}
          onClick={() => setFilterProvider('all')}
        >
          <span>全部</span>
          <em>{sessions.length}</em>
        </button>
        {providers.map((p) => {
          const count = sessions.filter((s) => s.provider === p.id).length;
          return (
            <button
              key={p.id}
              type="button"
              className={`provider-tab ${filterProvider === p.id ? 'active' : ''} ${
                !p.available ? 'offline' : ''
              }`}
              onClick={() => setFilterProvider(p.id)}
              title={p.reason || p.version || p.displayName}
            >
              <span>{shortProviderTabLabel(p.id)}</span>
              {p.available && <em>{count}</em>}
            </button>
          );
        })}
      </div>

      <div className="list-controls-row">
        <div className="search-box compact">
          <Search size={14} />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索项目或会话..."
          />
          {search && (
            <button type="button" className="clear-search" onClick={() => setSearch('')}>
              <X size={14} />
            </button>
          )}
        </div>

        <div className="group-toggle" role="tablist" aria-label="列表视图模式">
          <button
            type="button"
            className={`group-toggle-btn ${groupMode === 'project' ? 'active' : ''}`}
            onClick={() => onChangeGroupMode('project')}
            title="按项目目录分组"
          >
            <FolderKanban size={13} />
            <span>项目</span>
          </button>
          <button
            type="button"
            className={`group-toggle-btn ${groupMode === 'recent' ? 'active' : ''}`}
            onClick={() => onChangeGroupMode('recent')}
            title="按最近活跃时间排序"
          >
            <Clock size={13} />
            <span>时间</span>
          </button>
        </div>
      </div>

      <div className="session-scroll">
        {filteredSessions.length === 0 ? (
          <div className="empty-state">
            <Terminal size={28} />
            <p>
              {filterProvider !== 'all' &&
              !providers.find((p) => p.id === filterProvider)?.available
                ? providers.find((p) => p.id === filterProvider)?.reason || '该 Agent 未安装'
                : '暂无会话，点击右上角「+ 新建」开始一个远程任务'}
            </p>
          </div>
        ) : groupMode === 'recent' ? (
          <div className="quick-continue-list">
            {filteredSessions.map((session) => renderSessionCard(session, false))}
          </div>
        ) : (
          <>
            {quickContinueSessions.length > 0 && (
              <div className="home-section">
                <div className="home-section-label">最近继续 · 一键直达</div>
                <div className="quick-continue-list">
                  {quickContinueSessions.map((s) => renderSessionCard(s, true))}
                </div>
              </div>
            )}

            <div className="home-section">
              <div className="home-section-label">
                按项目分组（{projectGroups.length} 个项目）
              </div>
              <div className="project-groups-list">
                {projectGroups.map((group) => {
                  const expanded = isGroupExpanded(group);
                  return (
                    <div key={group.key} className="project-group">
                      <div className="project-group-header">
                        <button
                          type="button"
                          className="project-group-toggle"
                          onClick={() => toggleGroup(group)}
                        >
                          <span className="project-chevron">
                            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </span>
                          <span className="project-folder-icon">
                            {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
                          </span>
                          <div className="project-group-info">
                            <div className="project-group-title-row">
                              <strong>{group.name}</strong>
                              {group.tag && <span className="project-tag">{group.tag}</span>}
                              <span className="project-count">{group.sessions.length}</span>
                              {group.hasWaiting && (
                                <span className="group-dot waiting" title="待确认" />
                              )}
                              {group.hasRunning && (
                                <span className="group-dot running" title="运行中" />
                              )}
                              <span className="project-provider-dots">
                                {group.providers.map((pid) => (
                                  <span
                                    key={pid}
                                    className={`p-dot p-dot-${pid}`}
                                    title={providerBadgeLabel(pid)}
                                  />
                                ))}
                              </span>
                            </div>
                            <div className="project-preview-row">
                              <span className="project-preview-text">
                                {group.latestSession.title}
                              </span>
                              <span className="project-preview-time">
                                {formatRelativeTime(group.latestUpdatedAt)}
                              </span>
                            </div>
                          </div>
                        </button>
                        {!group.isVirtual && (
                          <button
                            type="button"
                            className="project-add-btn"
                            onClick={() =>
                              openCreateModal(
                                group.fullPath,
                                group.remoteHost,
                                group.latestSession.provider,
                              )
                            }
                            title={`在 ${group.name} 中新建会话`}
                            aria-label={`在 ${group.name} 中新建会话`}
                          >
                            <Plus size={14} />
                          </button>
                        )}
                      </div>

                      {expanded && (
                        <div className="project-group-body">
                          {!group.isVirtual && (
                            <div className="project-expanded-path">
                              {group.remoteHost
                                ? `SSH (${group.remoteHost}) · ${group.fullPath}`
                                : group.fullPath}
                            </div>
                          )}
                          {group.sessions.map((session) => renderSessionCard(session, true))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      {creating && (
        <div className="modal-backdrop" onClick={() => setCreating(false)}>
          <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                <Sparkles size={17} /> 新建远程 Agent 会话
              </h3>
              <button type="button" className="icon-btn" onClick={() => setCreating(false)}>
                <X size={18} />
              </button>
            </div>
            <form className="modal-form" onSubmit={handleCreateSubmit}>
              <label>
                <span>选择 Agent</span>
                <div className="provider-radio-grid">
                  {availableProviders.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`radio-card ${newProvider === p.id ? 'active' : ''}`}
                      onClick={() => setNewProvider(p.id)}
                    >
                      <strong>{p.displayName}</strong>
                      <span>{p.version || '就绪'}</span>
                    </button>
                  ))}
                </div>
              </label>

              <label>
                <span>
                  {newRemoteHost && (newProvider === 'codex' || newProvider === 'antigravity')
                    ? `SSH (${newRemoteHost}) 远端项目目录（cwd）`
                    : '电脑项目工作目录（cwd）'}
                </span>
                <input
                  type="text"
                  value={newCwd}
                  onChange={(e) => setNewCwd(e.target.value)}
                  placeholder="例如：d:\dev_workspace\my-project"
                  required
                />
              </label>

              <label>
                <span>首条指令（可选，留空仅创建会话）</span>
                <textarea
                  rows={3}
                  value={newPrompt}
                  onChange={(e) => setNewPrompt(e.target.value)}
                  placeholder="例如：检查一下 git status 并总结最近改动"
                />
              </label>

              <div className="modal-actions">
                <button type="button" className="btn-ghost" onClick={() => setCreating(false)}>
                  取消
                </button>
                <button type="submit" className="btn-primary">
                  立即启动
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </aside>
  );
};

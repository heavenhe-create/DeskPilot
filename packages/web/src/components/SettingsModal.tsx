import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  EyeOff,
  Laptop,
  LogOut,
  Mic,
  Plus,
  QrCode,
  RefreshCw,
  Shield,
  Sliders,
  X,
} from 'lucide-react';
import type { ProviderStatus } from '@deskpilot/protocol';
import { canUseBrowserNotifications, requestNotificationPermission } from '../lib/notifications';
import type {
  FontScale,
  GroupMode,
  SessionLimit,
  ThemeMode,
  UserPreferences,
  VoiceLang,
} from '../lib/preferences';
import { normalizeBaseUrl, type ConnectionPhase, type SavedHost } from '../lib/wsClient';

interface PairInfo {
  hostName: string;
  pairUrl: string;
  wsUrl: string;
  ip: string;
  port: number;
  networkMode: string;
  tailscaleIp?: string;
  qrSvg: string;
}

interface SettingsModalProps {
  activeHost: SavedHost;
  hostName: string;
  savedHosts: SavedHost[];
  phase: ConnectionPhase;
  latencyMs: number | null;
  providers: ProviderStatus[];
  cloudAsrProvider: string;
  prefs: UserPreferences;
  onUpdatePrefs: (patch: Partial<UserPreferences>) => void;
  onReconnect: () => void;
  onSwitchHost: (host: SavedHost) => void;
  onAddNewHost: () => void;
  onClose: () => void;
  onDisconnect: () => void;
}

function formatNetworkMode(mode?: string): string {
  if (!mode) return '直连';
  const lower = mode.toLowerCase();
  if (lower === 'tunnel:named') return 'Cloudflare 固定域名';
  if (lower === 'tunnel:pinggy') return '公网加密隧道 · Pinggy';
  if (lower === 'tunnel:cloudflare') return '公网加密隧道 · Cloudflare';
  if (lower === 'tunnel:ngrok') return '公网加密隧道 · ngrok';
  if (lower === 'tailscale') return 'Tailscale 私有网';
  if (lower === 'lan') return '局域网 Wi-Fi';
  if (lower === 'localhost') return '本机回环';
  return mode.toUpperCase();
}

function maskPairUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.searchParams.has('token')) {
      u.searchParams.set('token', '••••••••••••');
    }
    return decodeURIComponent(u.toString());
  } catch {
    return rawUrl.replace(/token=[^&]+/i, 'token=••••••••••••');
  }
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  activeHost,
  hostName,
  savedHosts,
  phase,
  latencyMs,
  providers,
  cloudAsrProvider,
  prefs,
  onUpdatePrefs,
  onReconnect,
  onSwitchHost,
  onAddNewHost,
  onClose,
  onDisconnect,
}) => {
  const [pairInfo, setPairInfo] = useState<PairInfo | null>(null);
  const [qrExpanded, setQrExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notifPerm, setNotifPerm] = useState<string>(
    canUseBrowserNotifications() ? Notification.permission : 'unsupported',
  );

  useEffect(() => {
    let active = true;
    fetch(`${normalizeBaseUrl(activeHost.baseUrl)}/api/pair-info`, {
      headers: { Authorization: `Bearer ${activeHost.token}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: PairInfo | null) => {
        if (active && data) setPairInfo(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeHost.baseUrl, activeHost.token]);

  const handleEnableNotif = async () => {
    const res = await requestNotificationPermission();
    setNotifPerm(res);
  };

  const handleCopyUrl = async () => {
    if (!pairInfo?.pairUrl) return;
    try {
      await navigator.clipboard.writeText(pairInfo.pairUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const otherHosts = savedHosts.filter((h) => h.id !== activeHost.id);

  return (
    <div className="modal-backdrop settings-backdrop" onClick={onClose}>
      <div className="settings-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" aria-hidden="true" />

        <div className="settings-sticky-header">
          <h3>
            <Sliders size={17} /> 设置与连接
          </h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
            <X size={18} />
          </button>
        </div>

        <div className="settings-scroll">
          {/* 1. Connection Overview Card */}
          <div className="conn-overview-card">
            <div className="conn-overview-top">
              <div className="conn-overview-title">
                <span className={`conn-dot ${phase}`} />
                <div>
                  <strong>{hostName || activeHost.name}</strong>
                  <span>{formatNetworkMode(pairInfo?.networkMode)}</span>
                </div>
              </div>
              <button
                type="button"
                className="btn-reconnect"
                onClick={onReconnect}
                title="立即重新建立 WebSocket 连接"
              >
                <RefreshCw size={13} className={phase === 'connecting' ? 'spin' : ''} />
                <span>重连</span>
              </button>
            </div>
            <div className="conn-overview-metrics">
              <span className="metric-pill">
                <Activity size={12} />
                {phase === 'connected'
                  ? latencyMs !== null
                    ? `延迟 ${latencyMs} ms`
                    : '已连接'
                  : phase === 'connecting'
                    ? '重连中...'
                    : '未连接'}
              </span>
              <span className="metric-pill muted">{activeHost.baseUrl.replace(/^https?:\/\//, '')}</span>
            </div>
          </div>

          {/* 2. Multi-Host Quick Switcher */}
          <div className="settings-group">
            <div className="settings-group-title">
              <Laptop size={13} /> 已保存的电脑
            </div>
            <div className="settings-card">
              <div className="host-switch-row current">
                <div className="host-switch-meta">
                  <strong>{hostName || activeHost.name}</strong>
                  <span>{activeHost.baseUrl}</span>
                </div>
                <span className="status-chip status-online">当前</span>
              </div>
              {otherHosts.map((host) => (
                <button
                  key={host.id}
                  type="button"
                  className="host-switch-row clickable"
                  onClick={() => {
                    onSwitchHost(host);
                    onClose();
                  }}
                >
                  <div className="host-switch-meta">
                    <strong>{host.name}</strong>
                    <span>{host.baseUrl}</span>
                  </div>
                  <span className="switch-hint">切换</span>
                </button>
              ))}
              <button type="button" className="host-add-row" onClick={onAddNewHost}>
                <Plus size={14} />
                <span>连接另一台电脑</span>
              </button>
            </div>
          </div>

          {/* 3. Voice & Notifications */}
          <div className="settings-group">
            <div className="settings-group-title">
              <Mic size={13} /> 语音与提醒
            </div>
            <div className="settings-card">
              {cloudAsrProvider !== 'none' ? (
                <>
                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>说完自动发送</strong>
                      <span>开启后语音结束直接发给电脑；关闭则先填入输入框</span>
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

                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>口令控制</strong>
                      <span>语音说“停止任务 / 新建会话 / 切换到xxx”直接执行动作</span>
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

                  <div className="pref-row">
                    <div className="pref-copy">
                      <strong>语音识别语言</strong>
                      <span>{`引擎：云端转写 (${cloudAsrProvider})`}</span>
                    </div>
                    <div className="seg-control">
                      {(
                        [
                          ['zh-CN', '中文'],
                          ['en-US', 'EN'],
                        ] as Array<[VoiceLang, string]>
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={prefs.voiceLang === val ? 'active' : ''}
                          onClick={() => onUpdatePrefs({ voiceLang: val })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              ) : (
                <div className="pref-row">
                  <div className="pref-copy">
                    <strong>语音输入</strong>
                    <span>
                      推荐直接使用手机键盘自带语音键；如需应用内直录，可在电脑端配置 OPENAI_API_KEY 或 GEMINI_API_KEY 自动解锁
                    </span>
                  </div>
                  <span className="status-chip status-idle">键盘语音</span>
                </div>
              )}

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>后台任务/审批系统通知</strong>
                  <span>
                    {notifPerm === 'granted'
                      ? '已开启，任务完成或需要审批时第一时间通知'
                      : notifPerm === 'denied'
                        ? '已被浏览器禁止，请在浏览器地址栏或系统设置中手动允许'
                        : notifPerm === 'unsupported'
                          ? '当前浏览器不支持系统通知（页内横幅提醒仍正常）'
                          : '开启后切到后台也能及时收到审批提醒'}
                  </span>
                </div>
                {notifPerm === 'default' ? (
                  <button type="button" className="btn-secondary small" onClick={handleEnableNotif}>
                    <Bell size={13} /> 开启
                  </button>
                ) : (
                  <span
                    className={`status-chip ${
                      notifPerm === 'granted' ? 'status-online' : 'status-idle'
                    }`}
                  >
                    {notifPerm === 'granted'
                      ? '已开启'
                      : notifPerm === 'denied'
                        ? '已禁止'
                        : '仅页内'}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 4. Display & Sessions */}
          <div className="settings-group">
            <div className="settings-group-title">外观、显示与会话</div>
            <div className="settings-card">
              <div className="pref-row">
                <div className="pref-copy">
                  <strong>外观主题</strong>
                  <span>深色石墨黑 / 户外清晰浅色，支持跟随系统自动切换</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['system', '自动'],
                      ['dark', '深色'],
                      ['light', '浅色'],
                    ] as Array<[ThemeMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.theme === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ theme: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>会话列表视图</strong>
                  <span>按项目文件夹归类，或按最近活跃时间平铺</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['project', '按项目'],
                      ['recent', '按时间'],
                    ] as Array<[GroupMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.groupMode === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ groupMode: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>拉取会话数量</strong>
                  <span>调整单次同步的历史会话上限</span>
                </div>
                <div className="seg-control">
                  {([50, 150, 300] as SessionLimit[]).map((num) => (
                    <button
                      key={num}
                      type="button"
                      className={prefs.sessionLimit === num ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ sessionLimit: num })}
                    >
                      {num}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>聊天字号</strong>
                  <span>适配手机阅读长回复与代码块</span>
                </div>
                <div className="seg-control">
                  {(
                    [
                      ['compact', '紧凑'],
                      ['normal', '标准'],
                      ['large', '偏大'],
                    ] as Array<[FontScale, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={prefs.fontScale === val ? 'active' : ''}
                      onClick={() => onUpdatePrefs({ fontScale: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pref-row">
                <div className="pref-copy">
                  <strong>默认展开执行步骤</strong>
                  <span>关闭时将思考与工具调用折叠为单行摘要</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.autoExpandSteps}
                  className={`toggle-switch ${prefs.autoExpandSteps ? 'on' : ''}`}
                  onClick={() => onUpdatePrefs({ autoExpandSteps: !prefs.autoExpandSteps })}
                >
                  <span />
                </button>
              </div>
            </div>
          </div>

          {/* 5. Local Agent Adapters */}
          <div className="settings-group">
            <div className="settings-group-title">本机已接入 Agent</div>
            <div className="settings-card">
              {providers.map((p) => (
                <div key={p.id} className="pref-row">
                  <div className="pref-copy">
                    <strong>{p.displayName}</strong>
                    <span>{p.available ? p.version || '已就绪' : p.reason || '未安装'}</span>
                  </div>
                  <span
                    className={`status-chip ${
                      p.available && p.connected
                        ? 'status-online'
                        : p.available
                          ? 'status-running'
                          : 'status-error'
                    }`}
                  >
                    {p.available ? (p.connected ? '在线' : '就绪') : '未安装'}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 6. Privacy-First Collapsible Pairing QR */}
          {pairInfo && (
            <div className="settings-group">
              <div className="settings-card">
                <button
                  type="button"
                  className="qr-accordion-head"
                  onClick={() => setQrExpanded((v) => !v)}
                >
                  <div className="qr-accordion-title">
                    <QrCode size={16} />
                    <div>
                      <strong>添加其他手机 / 查看配对码</strong>
                      <span>默认防窥折叠，包含本机访问令牌</span>
                    </div>
                  </div>
                  {qrExpanded ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
                </button>

                {qrExpanded && (
                  <div className="qr-accordion-body">
                    <div className="qr-privacy-warn">
                      <Shield size={13} />
                      <span>请勿公开截图或转发二维码，令牌等同本机执行权限</span>
                    </div>
                    <div className="qr-box clean">
                      <div
                        className="qr-svg"
                        dangerouslySetInnerHTML={{ __html: pairInfo.qrSvg }}
                      />
                      <div className="qr-meta">
                        <div className="masked-url">
                          <EyeOff size={12} />
                          <code>{maskPairUrl(pairInfo.pairUrl)}</code>
                        </div>
                        <button type="button" className="btn-secondary" onClick={handleCopyUrl}>
                          {copied ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copied ? '已复制完整链接' : '复制完整配对链接'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 7. Disconnect Footer */}
          <div className="settings-footer">
            <button type="button" className="btn-decline btn-full" onClick={onDisconnect}>
              <LogOut size={15} /> 退出当前连接
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

# DeskPilot — 掌上操控桌面 AI Agent

**DeskPilot** 是一个轻量级本地 Bridge 服务 + 内嵌移动端优先 PWA 控制端，让你在离开电脑时，直接用手机通过 **文字或语音** 实时查看、控制并审批运行在电脑及远端 SSH 主机上的 **Antigravity**、**Codex** 与 **Claude Code** 任务。

## 核心特性

- **一码直连，零装包体验**：电脑启动 `deskpilot` 后终端直接打印二维码；手机相机扫码打开即用（支持添加到主屏幕作为 PWA），首次配对后自动持久化令牌，下次打开秒连。
- **多 Agent + SSH 远端统一聚合**：单进程多 Adapter 架构，同时桥接本机与免密 SSH 远端主机上的：
  - **Antigravity**（复用本机 Google / Antigravity 订阅账号，无需 API Key；聚合本机与 SSH 远端 Antigravity 桌面端及 `agy` CLI 会话，支持实时监听与流式续聊）
  - **Codex**（原生 `codex app-server` v2 JSON-RPC 双向流式通信，聚合本机与 SSH 远端 Codex 会话，支持实时命令审批、文件修改审批与提问交互）
  - **Claude Code**（自动发现 `~/.claude/projects` 本地会话，支持 `--output-format stream-json` 实时流式续聊与中断）
  - 可选 `--ssh-hosts <host1,host2>` 额外挂载 SSH 远端主机，以及 `--demo` 沙箱模式离线体验审批与流式输出。
- **手机语音 + 文字双模式操控**：
  - 默认零配置使用浏览器/系统原生语音识别（支持 **「预览后发」** 和 **「说完直发」** 两种模式）。
  - 内置零延迟 **语音指令路由**（支持语音直接说「停止任务」「新建 Codex 会话」「切换到 xxx」「刷新列表」）。
  - 预留云端 ASR 接口（配置 `OPENAI_API_KEY` 或 `GEMINI_API_KEY` 即可自动启用 Whisper / Gemini 音频转写）。
- **任务生命周期归电脑**：手机锁屏、切后台或断网不会中断电脑上的 Agent；重连后自动拉取最新历史和状态，并在任务完成或等待审批时触发提醒。

## 快速开始

### 1. 环境要求
- Node.js `>= 20.10`
- pnpm `>= 9`
- 本机至少已安装并登录以下任意一种 CLI：`codex` / `claude` / `gemini`

### 2. 安装依赖并构建

```bash
pnpm install
pnpm build
```

### 3. 启动 DeskPilot Bridge

```bash
# 局域网启动（手机和电脑在同一 Wi-Fi，端口 3890）
deskpilot

# 出门 5G 远程控制（推荐！自动拉起免费公网 HTTPS 加密隧道，手机零安装扫码即用）
deskpilot --tunnel
# 也可显式指定隧道：deskpilot --tunnel cloudflare / pinggy / ngrok

# 使用 Tailscale 私有网络跨网远程控制
deskpilot --tailscale

# 开启内置 Demo Sandbox 一起体验审批卡片与流式输出
deskpilot --demo
```

启动后，用手机扫描终端打印的二维码即可进入 DeskPilot 移动控制端。

## 出门 5G 远程访问

- **方案一：公网加密隧道（手机零安装，最简单）**
  ```bash
  deskpilot --tunnel
  ```
  优先使用不限时免费的 **Cloudflare Quick Tunnel**（`https://*.trycloudflare.com`），若不可用会自动回退到基于系统内置 `ssh` 的 **Pinggy**；因为是 `https://` 加密地址，手机浏览器还会自动解锁网页语音麦克风权限。
- **方案二：Tailscale 私有内网（固定地址，点对点加密）**
  1. 在电脑和手机上安装并登录同一个 [Tailscale](https://tailscale.com/) 账号。
  2. 电脑上运行 `deskpilot --tailscale`，手机扫码一次即可长期复用。

## 项目结构

```text
deskpilot/
├── packages/
│   ├── protocol/   # @deskpilot/protocol — 统一 WebSocket JSON 协议 (v1) 与领域类型
│   ├── bridge/     # @deskpilot/bridge   — 本地守护服务、QR 命令行、Voice 路由与三大 Agent Adapter
│   └── web/        # @deskpilot/web      — 内嵌移动端优先 PWA（React + Vite + TypeScript）
```

## 安全说明

- 访问令牌持久化在 `~/.deskpilot/config.json`（权限 `0600`），可用 `--reset-token` 随时吊销并重新生成。
- 拥有该令牌等同于操作本机 AI Agent，**请勿将二维码或包含 Token 的链接分享给他人**。
- Codex 命令与文件修改默认采用 `on-request` 审批策略，危险操作需在手机端手动确认放行。

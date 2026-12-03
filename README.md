# DeskPilot — 掌上操控桌面 AI Agent

**DeskPilot** 是一个轻量级本地 Bridge 服务 + 内嵌移动端优先 PWA 控制端，让你在离开电脑时，直接用手机通过 **文字或语音** 实时查看、控制并审批运行在电脑及远端 SSH 主机上的 **Antigravity**、**Codex** 与 **Claude Code** 任务。

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="https://raw.githubusercontent.com/junnova/DeskPilot/main/docs/screenshots/session-list.png" alt="DeskPilot 会话列表" width="320" />
      <br />
      <sub>多 Agent &amp; SSH 聚合列表（模型、推理等级、实时处理状态）</sub>
    </td>
    <td align="center" width="50%">
      <img src="https://raw.githubusercontent.com/junnova/DeskPilot/main/docs/screenshots/chat-view.png" alt="DeskPilot 对话与审批" width="320" />
      <br />
      <sub>移动端实时流式对话、命令审批卡片与语音输入</sub>
    </td>
  </tr>
</table>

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
- 本机至少已安装并登录以下任意一种 CLI：`agy`（Antigravity）/ `codex` / `claude`

### 2. 安装方式

#### 方式 A：通过 npm 全局安装（推荐）
```bash
npm install -g deskpilot-cli
deskpilot --tunnel
```
或免安装直接体验：
```bash
npx deskpilot-cli --tunnel
```

#### 方式 B：从源码构建
```bash
git clone https://github.com/junnova/DeskPilot.git
cd DeskPilot
pnpm install
pnpm build
pnpm start -- --tunnel
```

### 3. 常用启动命令

```bash
# 局域网启动（手机和电脑在同一 Wi-Fi，端口 3890）
deskpilot

# 出门 5G 远程控制（推荐！自动拉起免费公网 HTTPS 加密隧道，手机零安装扫码即用）
deskpilot --tunnel
# 也可显式指定隧道：deskpilot --tunnel named / pinggy / cloudflare / ngrok

# 一键绑定自己的 Cloudflare 固定域名（永久免费，多台电脑可各自绑定不同子域名）
deskpilot setup-tunnel
# 非交互快捷方式：deskpilot setup-tunnel home.example.com

# 额外挂载 SSH 远端主机（Antigravity & Codex 共用；默认已自动发现 Codex 配好的 SSH）
deskpilot --tunnel --ssh-hosts dev-server,gpu-box

# 使用 Tailscale 私有网络跨网远程控制
deskpilot --tailscale

# 开启内置 Demo Sandbox 一起体验审批卡片与流式输出
deskpilot --demo
```

启动后，用手机扫描终端打印的二维码即可进入 DeskPilot 移动控制端。

## 出门 5G 远程访问与多电脑配置

- **方案一：自有域名 Cloudflare 永久隧道（最稳定，零确认页，支持多台电脑）**
  1. 在电脑安装 `cloudflared`（Windows：`winget install --id Cloudflare.cloudflared`，macOS：`brew install cloudflared`）。
  2. 运行一键配置向导：
     ```bash
     deskpilot setup-tunnel
     ```
  3. 有多台电脑时，**同一主域名下可免费创建任意多个二级子域名**，每台电脑各自执行一次即可（例如公司电脑绑定 `work.example.com`，家里电脑绑定 `home.example.com`）。手机端扫码后可在设置页一键切换多台主机。
  4. 日常直接运行 `deskpilot --tunnel` 即可自动使用已绑定的永久 HTTPS 域名。
- **方案二：零配置公网免费隧道（开箱即用）**
  ```bash
  deskpilot --tunnel
  ```
  未绑定自有域名时自动优先使用基于系统内置 `ssh` 的 **Pinggy** 或 **Cloudflare Quick Tunnel**（`https://*.trycloudflare.com`），手机无需装任何 App，扫码即用并自动解锁网页麦克风语音权限。
- **方案三：Tailscale 私有内网（固定地址，点对点加密）**
  1. 在电脑和手机上安装并登录同一个 [Tailscale](https://tailscale.com/) 账号。
  2. 电脑上运行 `deskpilot --tailscale`，手机扫码一次即可长期复用。

## 项目结构

```text
deskpilot/
├── packages/
│   ├── protocol/   # @deskpilot/protocol — 统一 WebSocket JSON 协议 (v1) 与领域类型
│   ├── bridge/     # deskpilot-cli       — 本地守护服务、CLI（含 setup-tunnel）、Voice 路由与 Agent Adapters
│   └── web/        # @deskpilot/web      — 内嵌移动端优先 PWA（React + Vite + TypeScript）
```

## 安全说明

- 访问令牌持久化在 `~/.deskpilot/config.json`（权限 `0600`），可用 `--reset-token` 随时吊销并重新生成。
- 拥有该令牌等同于操作本机 AI Agent，**请勿将二维码或包含 Token 的链接分享给他人**。
- Codex 命令与文件修改默认采用 `on-request` 审批策略，危险操作需在手机端手动确认放行。

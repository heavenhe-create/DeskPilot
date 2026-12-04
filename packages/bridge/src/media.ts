import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MessageAttachment } from '@deskpilot/protocol';
import { discoverCodexSshHosts, type CodexSshHostSpec } from './adapters/codex.js';
import { resolveCliBinary, spawnResolvedCli } from './utils/cliSpawn.js';

/**
 * Conservative limits aligned with Codex / Claude Code / Antigravity CLIs and
 * multimodal vision APIs so uploads never hit payload or format errors.
 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILE_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_MEDIA_PREVIEW_BYTES = 20 * 1024 * 1024; // 20 MB

/** Image formats natively accepted by multimodal vision endpoints (including Codex localImage). */
export const VISION_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const PREVIEW_IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

const EXT_TO_MIME: Record<string, string> = {
  ...PREVIEW_IMAGE_EXT_TO_MIME,
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
};

const ATTACHMENT_BLOCK_HEADER = '[DeskPilot 附件]';
const ATTACHMENT_BLOCK_HINT = '请直接使用文件读取工具查看上述路径中的附件内容。';

export class MediaError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function getUploadLimits() {
  return {
    maxAttachmentsPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
    maxImageBytes: MAX_IMAGE_UPLOAD_BYTES,
    maxFileBytes: MAX_FILE_UPLOAD_BYTES,
  };
}

export function inferMimeType(fileName: string, providedMime?: string): string {
  const cleanProvided = (providedMime || '').split(';')[0].trim().toLowerCase();
  if (cleanProvided && cleanProvided !== 'application/octet-stream') {
    if (cleanProvided === 'image/jpg') return 'image/jpeg';
    return cleanProvided;
  }
  const ext = path.extname(fileName).toLowerCase();
  return EXT_TO_MIME[ext] || 'application/octet-stream';
}

export function isVisionImageAttachment(mimeType: string, fileName?: string): boolean {
  const normalized = inferMimeType(fileName || '', mimeType);
  return VISION_IMAGE_MIME_TYPES.has(normalized);
}

export function isPreviewableImagePath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in PREVIEW_IMAGE_EXT_TO_MIME;
}

export function sanitizeUploadFileName(rawName: string): string {
  const base = path.basename(rawName || '').trim();
  // Keep readable unicode, letters, digits, dot, dash, underscore; replace everything else.
  const cleaned = base
    .replace(/[\r\n\t\0<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/_+/g, '_');

  if (!cleaned) return 'attachment.bin';
  if (cleaned.length <= 80) return cleaned;

  const ext = path.extname(cleaned).slice(0, 16);
  const stem = cleaned.slice(0, Math.max(1, 80 - ext.length));
  return `${stem}${ext}`;
}

export function sanitizeSessionFolder(sessionId?: string): string {
  const raw = (sessionId || 'general').trim();
  const safe = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return safe || 'general';
}

export function normalizeMediaPath(rawPath: string): string | null {
  const trimmed = (rawPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  let decoded = trimmed;
  if (/^file:\/\//i.test(decoded)) {
    decoded = decoded.replace(/^file:\/\//i, '');
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw if percent encoding is malformed
    }
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
  }

  // Must be an absolute POSIX or Windows path
  const isWindowsAbs = /^[A-Za-z]:[\\/]/.test(decoded);
  const isPosixAbs = decoded.startsWith('/');
  if (!isWindowsAbs && !isPosixAbs) return null;

  return decoded;
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveAllowedSshHost(
  remoteHost: string,
  extraSshHosts: string[] = [],
): CodexSshHostSpec | null {
  const target = remoteHost.trim();
  if (!target) return null;
  const known = discoverCodexSshHosts(extraSshHosts);
  return known.find((h) => h.alias === target) || null;
}

function buildSshArgs(spec: CodexSshHostSpec, remoteCommand: string): string[] {
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=30',
  ];
  if (spec.sshPort) {
    args.push('-p', String(spec.sshPort));
  }
  args.push(spec.alias, remoteCommand);
  return args;
}

export interface SaveUploadOptions {
  buffer: Buffer;
  fileName: string;
  mimeType?: string;
  sessionId?: string;
  remoteHost?: string;
  extraSshHosts?: string[];
}

export async function saveUploadedAttachment(options: SaveUploadOptions): Promise<MessageAttachment> {
  const { buffer } = options;
  if (!buffer || buffer.length === 0) {
    throw new MediaError(400, '上传的文件为空');
  }

  const safeName = sanitizeUploadFileName(options.fileName);
  const mimeType = inferMimeType(safeName, options.mimeType);
  const isImage = isVisionImageAttachment(mimeType, safeName);
  const maxBytes = isImage ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;

  if (buffer.length > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new MediaError(
      413,
      `${isImage ? '图片' : '文件'}超过上限（最大 ${limitMb} MB）`,
    );
  }

  const folder = sanitizeSessionFolder(options.sessionId);
  const id = crypto.randomUUID().slice(0, 12);
  const uniqueName = `${Date.now()}-${id.slice(0, 6)}-${safeName}`;
  const remoteHost = options.remoteHost?.trim() || undefined;

  if (remoteHost) {
    const spec = resolveAllowedSshHost(remoteHost, options.extraSshHosts);
    if (!spec) {
      throw new MediaError(403, `未识别的 SSH 远端主机: ${remoteHost}`);
    }
    const sshBin = resolveCliBinary('ssh');
    if (!sshBin) {
      throw new MediaError(500, '本机未找到 ssh 命令，无法上传附件到远端主机');
    }

    const remoteCmd = `dir="$HOME/.deskpilot/uploads/"${shellQuotePosix(folder)} && mkdir -p "$dir" && dest="$dir/"${shellQuotePosix(uniqueName)} && cat > "$dest" && printf '%s' "$dest"`;
    const remotePath = await new Promise<string>((resolve, reject) => {
      const child = spawnResolvedCli(sshBin, buildSshArgs(spec, remoteCmd), {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new MediaError(504, `上传附件到 ${remoteHost} 超时`));
        }
      }, 60_000);

      child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new MediaError(502, `SSH 上传失败: ${err.message}`));
        }
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          const errText = Buffer.concat(errChunks).toString('utf8').trim();
          reject(new MediaError(502, `SSH 上传到 ${remoteHost} 失败: ${errText || `exit ${code}`}`));
          return;
        }
        const savedPath = Buffer.concat(outChunks).toString('utf8').trim();
        if (!savedPath) {
          reject(new MediaError(502, `SSH 上传未返回远端文件路径`));
          return;
        }
        resolve(savedPath);
      });

      child.stdin?.on('error', () => {
        // handled by close/error
      });
      child.stdin?.end(buffer);
    });

    return {
      id,
      name: safeName,
      path: remotePath,
      mimeType,
      size: buffer.length,
      kind: isImage ? 'image' : 'file',
      remoteHost,
    };
  }

  const uploadDir = path.join(os.homedir(), '.deskpilot', 'uploads', folder);
  await fs.promises.mkdir(uploadDir, { recursive: true });
  const localPath = path.join(uploadDir, uniqueName);
  await fs.promises.writeFile(localPath, buffer);

  return {
    id,
    name: safeName,
    path: localPath,
    mimeType,
    size: buffer.length,
    kind: isImage ? 'image' : 'file',
  };
}

export interface ReadMediaOptions {
  rawPath: string;
  remoteHost?: string;
  extraSshHosts?: string[];
}

export async function readPreviewMedia(
  options: ReadMediaOptions,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const normalized = normalizeMediaPath(options.rawPath);
  if (!normalized) {
    throw new MediaError(400, '无效的图片路径');
  }

  const ext = path.extname(normalized).toLowerCase();
  const mimeType = PREVIEW_IMAGE_EXT_TO_MIME[ext];
  if (!mimeType) {
    throw new MediaError(403, '仅允许预览图片文件');
  }

  const remoteHost = options.remoteHost?.trim() || undefined;
  if (remoteHost) {
    const spec = resolveAllowedSshHost(remoteHost, options.extraSshHosts);
    if (!spec) {
      throw new MediaError(403, `未识别的 SSH 远端主机: ${remoteHost}`);
    }
    const sshBin = resolveCliBinary('ssh');
    if (!sshBin) {
      throw new MediaError(500, '本机未找到 ssh 命令');
    }

    const limitPlusOne = MAX_MEDIA_PREVIEW_BYTES + 1;
    const remoteCmd = `p=${shellQuotePosix(normalized)}; if [ ! -f "$p" ]; then exit 44; fi; head -c ${limitPlusOne} -- "$p"`;
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const child = spawnResolvedCli(sshBin, buildSshArgs(spec, remoteCmd), {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new MediaError(504, '读取远端图片超时'));
        }
      }, 20_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= limitPlusOne) {
          chunks.push(chunk);
        }
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new MediaError(502, `读取远端图片失败: ${err.message}`));
        }
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 44) {
          reject(new MediaError(404, '远端图片不存在'));
          return;
        }
        if (code !== 0) {
          reject(new MediaError(502, `读取远端图片失败 (exit ${code})`));
          return;
        }
        const buf = Buffer.concat(chunks);
        if (buf.length > MAX_MEDIA_PREVIEW_BYTES) {
          reject(new MediaError(413, '图片过大，超出预览上限'));
          return;
        }
        resolve(buf);
      });
    });

    return { buffer, mimeType };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(normalized);
  } catch {
    throw new MediaError(404, '图片文件不存在');
  }
  if (!stat.isFile()) {
    throw new MediaError(404, '目标不是文件');
  }
  if (stat.size > MAX_MEDIA_PREVIEW_BYTES) {
    throw new MediaError(413, '图片过大，超出预览上限');
  }

  const buffer = await fs.promises.readFile(normalized);
  return { buffer, mimeType };
}

/**
 * Formats user prompt + uploaded attachments into a deterministic block so
 * CLI agents (Antigravity / Claude Code / Codex non-image files) can read them,
 * and DeskPilot can round-trip them cleanly back into structured attachments.
 */
export function buildPromptWithAttachments(
  prompt: string,
  attachments: MessageAttachment[] | undefined,
): string {
  const trimmed = prompt.trim();
  const list = (attachments || []).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  if (list.length === 0) return trimmed;

  const lines = list.map((att) => `- ${att.kind}: ${att.name} -> ${att.path}`);
  const block = `${ATTACHMENT_BLOCK_HEADER}\n${lines.join('\n')}\n${ATTACHMENT_BLOCK_HINT}`;
  if (!trimmed) {
    return `请查看我上传的附件并协助处理。\n\n${block}`;
  }
  return `${trimmed}\n\n${block}`;
}

/**
 * Extracts DeskPilot attachment markers from persisted transcript text so
 * session history renders clean image thumbnails / file chips instead of raw paths.
 */
export function extractDeskPilotAttachmentsFromText(
  rawText: string,
  remoteHost?: string,
): { text: string; attachments: MessageAttachment[] } {
  if (!rawText || !rawText.includes(ATTACHMENT_BLOCK_HEADER)) {
    return { text: rawText, attachments: [] };
  }

  const headerIdx = rawText.indexOf(ATTACHMENT_BLOCK_HEADER);
  const before = rawText.slice(0, headerIdx).trimEnd();
  const tail = rawText.slice(headerIdx + ATTACHMENT_BLOCK_HEADER.length);
  const lines = tail.split(/\r?\n/);

  const attachments: MessageAttachment[] = [];
  let consumed = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line && i === 0) {
      consumed = i + 1;
      continue;
    }
    const m = line.match(/^-\s+(image|file):\s+(.+?)\s+->\s+(.+)$/);
    if (m) {
      const kind = m[1] === 'image' ? 'image' : 'file';
      const name = m[2].trim();
      const filePath = m[3].trim();
      attachments.push({
        id: `att-${attachments.length}-${name}`,
        name,
        path: filePath,
        mimeType: inferMimeType(name),
        kind,
        remoteHost,
      });
      consumed = i + 1;
      continue;
    }
    if (line === ATTACHMENT_BLOCK_HINT) {
      consumed = i + 1;
      continue;
    }
    break;
  }

  if (attachments.length === 0) {
    return { text: rawText, attachments: [] };
  }

  const after = lines.slice(consumed).join('\n').trim();
  let cleanedText = [before, after].filter(Boolean).join('\n\n').trim();
  if (cleanedText === '请查看我上传的附件并协助处理。') {
    cleanedText = '';
  }

  return { text: cleanedText, attachments };
}

/** Returns unique parent directories of local/remote attachments for CLI `--add-dir`. */
export function getAttachmentUploadDirs(attachments: MessageAttachment[] | undefined): string[] {
  if (!attachments || attachments.length === 0) return [];
  const dirs = new Set<string>();
  for (const att of attachments) {
    if (!att.path) continue;
    const isPosix = att.path.startsWith('/');
    const dir = isPosix ? path.posix.dirname(att.path) : path.win32.dirname(att.path);
    if (dir && dir !== '.' && dir !== '/') {
      dirs.add(dir);
    }
  }
  return Array.from(dirs);
}

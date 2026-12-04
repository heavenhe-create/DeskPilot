import type { MessageAttachment } from '@deskpilot/protocol';

export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILE_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB

const VISION_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const IMAGE_EXT_REGEX = /\.(png|jpe?g|webp|gif|bmp|svg|avif|ico)(\?.*)?$/i;
const VISION_EXT_REGEX = /\.(png|jpe?g|webp|gif)$/i;

export function isImageFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (VISION_IMAGE_MIMES.has(mime)) return true;
  if (!mime && VISION_EXT_REGEX.test(file.name)) return true;
  return false;
}

export function isPreviewableImageSource(rawSrc: string): boolean {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) {
    return IMAGE_EXT_REGEX.test(trimmed) || true;
  }
  return IMAGE_EXT_REGEX.test(trimmed);
}

export function buildMediaPreviewUrl(
  baseUrl: string,
  token: string,
  rawPath: string,
  remoteHost?: string,
): string | null {
  const trimmed = (rawPath || '').trim();
  if (!trimmed) return null;

  if (/^(https?:\/\/|data:image\/)/i.test(trimmed)) {
    return trimmed;
  }

  // Must be file:// or an absolute local/remote path
  const isFileUri = /^file:\/\//i.test(trimmed);
  const isAbsPath = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isFileUri && !isAbsPath) return null;

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('token', token);
  params.set('path', trimmed);
  if (remoteHost) {
    params.set('remoteHost', remoteHost);
  }
  return `${cleanBase}/api/media?${params.toString()}`;
}

export function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UploadAttachmentOptions {
  baseUrl: string;
  token: string;
  file: File;
  sessionId: string;
  remoteHost?: string;
}

export async function uploadAttachmentFile(
  options: UploadAttachmentOptions,
): Promise<MessageAttachment> {
  const { baseUrl, token, file, sessionId, remoteHost } = options;
  if (file.size <= 0) {
    throw new Error('不能上传空文件');
  }

  const visionImg = isImageFile(file);
  const maxBytes = visionImg ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;
  if (file.size > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`${file.name} 超过大小上限（最大 ${limitMb} MB）`);
  }

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('filename', file.name || 'attachment.bin');
  params.set('sessionId', sessionId);
  if (remoteHost) {
    params.set('remoteHost', remoteHost);
  }

  const res = await fetch(`${cleanBase}/api/uploads?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': file.type || 'application/octet-stream',
    },
    body: file,
  });

  if (!res.ok) {
    let errMsg = `上传失败 (HTTP ${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) errMsg = data.error;
    } catch {
      // ignore
    }
    throw new Error(errMsg);
  }

  const data = (await res.json()) as { attachment: MessageAttachment };
  return data.attachment;
}

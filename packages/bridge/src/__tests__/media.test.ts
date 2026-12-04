import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAntigravityTranscriptContent } from '../adapters/antigravity.js';
import {
  buildPromptWithAttachments,
  extractDeskPilotAttachmentsFromText,
  getAttachmentUploadDirs,
  isVisionImageAttachment,
  MAX_IMAGE_UPLOAD_BYTES,
  MediaError,
  normalizeMediaPath,
  readPreviewMedia,
  sanitizeSessionFolder,
  sanitizeUploadFileName,
  saveUploadedAttachment,
} from '../media.js';

describe('media upload and preview utilities', () => {
  it('sanitizes filenames and session folders against path traversal', () => {
    expect(sanitizeUploadFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeUploadFileName('截图 2026:01?.png')).toBe('截图_2026_01_.png');
    expect(sanitizeUploadFileName('...hidden')).toBe('hidden');
    expect(sanitizeSessionFolder('ssh::host-a::conv/123')).toBe('ssh_host-a_conv_123');
  });

  it('classifies only vision-safe image MIME types as native images', () => {
    expect(isVisionImageAttachment('image/png', 'a.png')).toBe(true);
    expect(isVisionImageAttachment('image/jpeg', 'a.jpg')).toBe(true);
    expect(isVisionImageAttachment('image/webp', 'a.webp')).toBe(true);
    expect(isVisionImageAttachment('image/gif', 'a.gif')).toBe(true);
    expect(isVisionImageAttachment('image/svg+xml', 'diagram.svg')).toBe(false);
    expect(isVisionImageAttachment('application/pdf', 'spec.pdf')).toBe(false);
  });

  it('round-trips DeskPilot attachment prompt markers cleanly', () => {
    const attachments = [
      {
        id: '1',
        name: 'ui.png',
        path: '/home/dev/.deskpilot/uploads/s1/ui.png',
        mimeType: 'image/png',
        kind: 'image' as const,
      },
      {
        id: '2',
        name: 'error.log',
        path: '/home/dev/.deskpilot/uploads/s1/error.log',
        mimeType: 'text/plain',
        kind: 'file' as const,
      },
    ];

    const withText = buildPromptWithAttachments('帮我排查这个报错', attachments);
    const parsedWithText = extractDeskPilotAttachmentsFromText(withText, 'dev-box');
    expect(parsedWithText.text).toBe('帮我排查这个报错');
    expect(parsedWithText.attachments).toHaveLength(2);
    expect(parsedWithText.attachments[0]).toMatchObject({
      name: 'ui.png',
      kind: 'image',
      remoteHost: 'dev-box',
    });
    expect(parsedWithText.attachments[1]).toMatchObject({
      name: 'error.log',
      kind: 'file',
      remoteHost: 'dev-box',
    });

    const attachmentOnly = buildPromptWithAttachments('', attachments);
    const parsedOnly = extractDeskPilotAttachmentsFromText(attachmentOnly);
    expect(parsedOnly.text).toBe('');
    expect(parsedOnly.attachments).toHaveLength(2);
  });

  it('extracts unique upload directories for --add-dir on Windows and POSIX paths', () => {
    const dirs = getAttachmentUploadDirs([
      {
        id: '1',
        name: 'a.png',
        path: '/home/dev/.deskpilot/uploads/s1/a.png',
        mimeType: 'image/png',
        kind: 'image',
      },
      {
        id: '2',
        name: 'b.log',
        path: '/home/dev/.deskpilot/uploads/s1/b.log',
        mimeType: 'text/plain',
        kind: 'file',
      },
      {
        id: '3',
        name: 'c.png',
        path: 'C:\\Users\\demo\\.deskpilot\\uploads\\s2\\c.png',
        mimeType: 'image/png',
        kind: 'image',
      },
    ]);
    expect(dirs).toEqual(['/home/dev/.deskpilot/uploads/s1', 'C:\\Users\\demo\\.deskpilot\\uploads\\s2']);
  });

  it('normalizes file:// URIs and rejects relative paths', () => {
    expect(normalizeMediaPath('file:///C:/Users/demo/a%20b.png')).toBe('C:/Users/demo/a b.png');
    expect(normalizeMediaPath('/tmp/demo.png')).toBe('/tmp/demo.png');
    expect(normalizeMediaPath('relative/path.png')).toBeNull();
  });

  it('saves local uploads, serves image previews, and rejects non-image previews', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const savedImg = await saveUploadedAttachment({
      buffer: pngBytes,
      fileName: 'sample.png',
      mimeType: 'image/png',
      sessionId: 'unit-test-session',
    });

    try {
      expect(savedImg.kind).toBe('image');
      expect(fs.existsSync(savedImg.path)).toBe(true);

      const preview = await readPreviewMedia({ rawPath: savedImg.path });
      expect(preview.mimeType).toBe('image/png');
      expect(preview.buffer.equals(pngBytes)).toBe(true);
    } finally {
      try {
        fs.rmSync(savedImg.path, { force: true });
      } catch {
        // ignore
      }
    }

    const savedLog = await saveUploadedAttachment({
      buffer: Buffer.from('hello log'),
      fileName: 'trace.log',
      mimeType: 'text/plain',
      sessionId: 'unit-test-session',
    });

    try {
      expect(savedLog.kind).toBe('file');
      await expect(readPreviewMedia({ rawPath: savedLog.path })).rejects.toMatchObject({
        statusCode: 403,
      });
    } finally {
      try {
        fs.rmSync(savedLog.path, { force: true });
      } catch {
        // ignore
      }
    }

    await expect(
      saveUploadedAttachment({
        buffer: Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES + 1),
        fileName: 'too-big.png',
        mimeType: 'image/png',
        sessionId: 'unit-test-session',
      }),
    ).rejects.toBeInstanceOf(MediaError);

    // Clean up test directory if empty
    try {
      fs.rmdirSync(path.join(os.homedir(), '.deskpilot', 'uploads', 'unit-test-session'));
    } catch {
      // ignore
    }
  });

  it('parses Antigravity USER_INPUT media attachments even when text is empty', () => {
    const transcript = JSON.stringify({
      step_index: 12,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T01:30:53Z',
      content: '<USER_REQUEST>\n\n</USER_REQUEST>',
      media: [{ mime_type: 'image/png', uri: '/home/dev/brain/shot.png' }],
    });

    const msgs = parseAntigravityTranscriptContent(transcript, 'ssh::devbox::conv-1');
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toBe('');
    expect(msgs[0].attachments).toHaveLength(1);
    expect(msgs[0].attachments?.[0]).toMatchObject({
      name: 'shot.png',
      path: '/home/dev/brain/shot.png',
      kind: 'image',
      remoteHost: 'devbox',
    });
  });
});

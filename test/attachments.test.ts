// ABOUTME: Attachment loading: the path must resolve inside the attachments root (symlinks included), the size
// cap and metadata mode return metadata only, and attachment refs reject malformed input.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAttachmentRef, parseAttachmentRef } from '../src/attachment-ref.ts';
import { AttachmentOutsideRoot, loadAttachment } from '../src/attachments.ts';
import type { AttachmentMeta, AttachmentRef, ChatGuid, MessageId } from '../src/types.ts';

const dir = mkdtempSync(join(tmpdir(), 'apple-messages-mcp-att-test-'));
const root = join(dir, 'Attachments');
mkdirSync(join(root, 'aa'), { recursive: true });
writeFileSync(join(root, 'aa', 'note.txt'), 'hello from a file');
writeFileSync(join(root, 'aa', 'blob.bin'), 'opaque');
writeFileSync(join(dir, 'secret.txt'), 'outside the root');
symlinkSync(join(dir, 'secret.txt'), join(root, 'aa', 'link.txt'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function meta(path: string, mimeType = 'text/plain'): AttachmentMeta {
  return { ref: 'x' as AttachmentRef, filename: 'f', mimeType, uti: null, bytes: 0, missing: false, path };
}
const opts = { mode: 'contents' as const, maxBytes: 1024, attachmentsRoot: root, tempRoot: dir };

test('a file inside the root loads', async () => {
  expect(await loadAttachment(meta(join(root, 'aa', 'note.txt')), opts)).toEqual({ kind: 'content', content: { type: 'text', text: 'hello from a file' } });
});

test('a path outside the root is refused, directly or through a symlink or ..', async () => {
  await expect(loadAttachment(meta(join(dir, 'secret.txt')), opts)).rejects.toBeInstanceOf(AttachmentOutsideRoot);
  await expect(loadAttachment(meta(join(root, 'aa', 'link.txt')), opts)).rejects.toBeInstanceOf(AttachmentOutsideRoot);
  await expect(loadAttachment(meta(join(root, 'aa', '..', '..', 'secret.txt')), opts)).rejects.toBeInstanceOf(AttachmentOutsideRoot);
});

test('over the cap, missing, metadata mode and unknown types return metadata only', async () => {
  const p = join(root, 'aa', 'note.txt');
  expect(await loadAttachment(meta(p), { ...opts, maxBytes: 4 })).toEqual({ kind: 'metadata_only', reason: 'over_size_cap' });
  expect(await loadAttachment(meta(join(root, 'aa', 'gone.txt')), opts)).toEqual({ kind: 'metadata_only', reason: 'missing' });
  expect(await loadAttachment(meta(p), { ...opts, mode: 'metadata' })).toEqual({ kind: 'metadata_only', reason: 'mode_metadata' });
  expect(await loadAttachment(meta(join(root, 'aa', 'blob.bin'), 'application/x-thing'), opts)).toEqual({ kind: 'metadata_only', reason: 'unsupported_type' });
});

test('attachment refs round-trip and reject garbage', () => {
  const parts = { chatGuid: 'iMessage;+;chat1' as ChatGuid, messageId: 42 as MessageId, createdAtMs: 1_700_000_000_000, index: 2 };
  expect(parseAttachmentRef(encodeAttachmentRef(parts))).toEqual(parts);
  expect(parseAttachmentRef('not/base64!')).toBeNull();
  expect(parseAttachmentRef(Buffer.from('a\nb\nc').toString('base64url'))).toBeNull();
});

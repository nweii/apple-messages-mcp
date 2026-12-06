// ABOUTME: Turns one permitted attachment into MCP content: images (HEIC→JPEG via sips), PDFs as embedded
// resources, text as text, voice memos as audio, video as a poster frame. Enforces the size cap and the root.
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import type { AttachmentMeta } from './types.js';

export type AttachmentContent =
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'text'; text: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

export type LoadResult =
  | { kind: 'content'; content: AttachmentContent; note?: string }
  | { kind: 'metadata_only'; reason: 'over_size_cap' | 'mode_metadata' | 'missing' | 'unsupported_type' | 'conversion_failed' };

/** The attachment's resolved path is outside the Attachments folder (a symlink or a crafted path). */
export class AttachmentOutsideRoot extends Error {}
/** The Attachments folder can't be read: Full Disk Access isn't granted for it. */
export class AttachmentsUnreadable extends Error {}

type Kind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'other';

const AUDIO_TYPES: Record<string, string> = { '.caf': 'audio/x-caf', '.m4a': 'audio/mp4', '.amr': 'audio/amr', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
const PASS_THROUGH_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const IMAGE_INLINE_MAX = 1.5 * 1024 * 1024;

function kindOf(meta: AttachmentMeta, path: string): Kind {
  const mime = meta.mimeType?.toLowerCase() ?? '';
  const ext = extname(path).toLowerCase();
  if (mime.startsWith('image/') || ['.heic', '.heif', '.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ['.mov', '.mp4', '.m4v'].includes(ext)) return 'video';
  if (mime.startsWith('audio/') || ext in AUDIO_TYPES) return 'audio';
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (mime.startsWith('text/') || mime === 'application/json' || ['.txt', '.md', '.csv', '.json', '.vcf'].includes(ext)) return 'text';
  return 'other';
}

/** realpath of `path` must sit inside realpath of `root`. */
export async function resolveInsideRoot(path: string, root: string): Promise<string> {
  let rootReal: string;
  let real: string;
  try {
    rootReal = await realpath(root);
    real = await realpath(path);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'EPERM' || code === 'EACCES') {
      throw new AttachmentsUnreadable(`Can't read ${root}. Grant Full Disk Access to the server binary for ~/Library/Messages.`);
    }
    throw error;
  }
  if (!real.startsWith(rootReal + sep)) throw new AttachmentOutsideRoot('Attachment path is outside the Messages attachments folder.');
  return real;
}

async function run(cmd: Array<string>): Promise<boolean> {
  const proc = Bun.spawn(cmd, { stdout: 'ignore', stderr: 'ignore' });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const code = await proc.exited;
  clearTimeout(timer);
  return code === 0;
}

async function withTempDir<T>(tempRoot: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tempRoot, 'apple-messages-mcp-att-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** JPEG at most 2048px on the long side, via sips. Null when sips fails. */
async function toJpeg(path: string, tempRoot: string): Promise<Buffer | null> {
  return withTempDir(tempRoot, async (dir) => {
    const out = join(dir, 'out.jpg');
    const ok = await run(['sips', '-s', 'format', 'jpeg', '-Z', '2048', path, '--out', out]);
    return ok ? readFile(out) : null;
  });
}

/** PNG poster frame via Quick Look. Null when qlmanage produces nothing. */
async function posterFrame(path: string, tempRoot: string): Promise<Buffer | null> {
  return withTempDir(tempRoot, async (dir) => {
    await run(['qlmanage', '-t', '-s', '1024', '-o', dir, path]);
    const png = (await readdir(dir)).find((f) => f.endsWith('.png'));
    return png ? readFile(join(dir, png)) : null;
  });
}

/**
 * Caller has already re-fetched the message through a Permit and matched the ref. This checks the path, then
 * converts by type. The size cap applies to what is returned: an image or video is converted first.
 */
export async function loadAttachment(
  meta: AttachmentMeta,
  opts: { mode: 'metadata' | 'contents'; maxBytes: number; attachmentsRoot: string; tempRoot: string },
): Promise<LoadResult> {
  if (opts.mode === 'metadata') return { kind: 'metadata_only', reason: 'mode_metadata' };
  if (meta.missing || !meta.path) return { kind: 'metadata_only', reason: 'missing' };
  let path: string;
  try {
    path = await resolveInsideRoot(meta.path, opts.attachmentsRoot);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return { kind: 'metadata_only', reason: 'missing' };
    throw error;
  }
  const size = (await stat(path)).size;
  const kind = kindOf(meta, path);
  const fits = (b: Buffer) => b.length <= opts.maxBytes;

  switch (kind) {
    case 'image': {
      const mime = meta.mimeType?.toLowerCase() ?? '';
      const passThrough = PASS_THROUGH_IMAGES.has(mime) && size <= IMAGE_INLINE_MAX;
      const data = passThrough ? await readFile(path) : await toJpeg(path, opts.tempRoot);
      if (!data) return { kind: 'metadata_only', reason: 'conversion_failed' };
      if (!fits(data)) return { kind: 'metadata_only', reason: 'over_size_cap' };
      const outMime = passThrough ? mime : 'image/jpeg';
      return { kind: 'content', content: { type: 'image', data: data.toString('base64'), mimeType: outMime } };
    }
    case 'video': {
      const frame = await posterFrame(path, opts.tempRoot);
      if (!frame) return { kind: 'metadata_only', reason: 'conversion_failed' };
      if (!fits(frame)) return { kind: 'metadata_only', reason: 'over_size_cap' };
      return {
        kind: 'content',
        content: { type: 'image', data: frame.toString('base64'), mimeType: 'image/png' },
        note: 'Video attachment: this is a poster frame, not the video.',
      };
    }
    default:
      break;
  }

  if (size > opts.maxBytes) return { kind: 'metadata_only', reason: 'over_size_cap' };
  switch (kind) {
    case 'audio': {
      const mimeType = meta.mimeType || AUDIO_TYPES[extname(path).toLowerCase()] || 'audio/mpeg';
      return { kind: 'content', content: { type: 'audio', data: (await readFile(path)).toString('base64'), mimeType } };
    }
    case 'pdf':
      return {
        kind: 'content',
        content: {
          type: 'resource',
          resource: { uri: `attachment:///${encodeURIComponent(meta.filename)}`, mimeType: 'application/pdf', blob: (await readFile(path)).toString('base64') },
        },
      };
    case 'text':
      return { kind: 'content', content: { type: 'text', text: await readFile(path, 'utf8') } };
    default:
      return { kind: 'metadata_only', reason: 'unsupported_type' };
  }
}

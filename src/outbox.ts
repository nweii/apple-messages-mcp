// ABOUTME: Send policy and the draft store. Decides send-now vs draft per MESSAGES_SEND, holds immutable
// drafts until approved, discarded or expired, enforces the hourly cap at dispatch, and audits each send.
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SendConfig } from './config.js';
import type { Access, Standing } from './access.js';
import { chatLabel } from './access.js';
import { deliveryError } from './delivery.js';
import type { Delivery } from './delivery.js';
import { SendUncertain } from './imsg.js';
import type { Imsg } from './imsg.js';
import type { OutgoingFile, SendTarget } from './types.js';

export type SendOn = Exclude<SendConfig, { mode: 'off' }>;

export interface SendRequest {
  delivery?: Delivery;
  /** Any allowlist entry form, a guid, or a new phone/email. */
  target: string;
  text: string | null;
  /** Already base64-decoded and size-checked at the tool boundary. */
  files: Array<OutgoingFile>;
}

/** Immutable once created. A different message is a different draft with a different id. */
export interface Draft {
  readonly delivery?: Delivery;
  readonly id: string;
  readonly target: SendTarget;
  readonly text: string | null;
  readonly files: ReadonlyArray<OutgoingFile>;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly requestedBy: string | null;
}

/**
 * Draft lifecycle. Transitions only move forward; approve() on a non-pending draft returns its current state,
 * so a double click or a retried POST never sends twice.
 *   pending → sending → sent | failed | uncertain
 *   pending → discarded | expired (expired is derived from expiresAt, never stored)
 */
export type DraftState =
  | { status: 'pending' }
  | { status: 'sending' }
  | { status: 'sent'; at: Date; scheduledFor?: string }
  | { status: 'failed'; error: string }
  | { status: 'uncertain' } // may have gone out; never retried
  | { status: 'discarded' }
  | { status: 'expired' };

export type SubmitOutcome =
  | { kind: 'sent' }
  | { kind: 'draft'; approvalUrl: string; expiresAt: Date }
  | { kind: 'rate_limited'; retryAfter: Date }
  | { kind: 'rejected'; reason: string }
  | { kind: 'failed'; error: string }
  | { kind: 'uncertain' };

/** Pure policy: the whole MESSAGES_SEND table in one exhaustive switch. */
export function decideDelivery(mode: SendOn['mode'], target: SendTarget, standing: Standing): 'now' | 'draft' {
  switch (mode) {
    case 'direct':
      return 'now';
    case 'approve':
      return 'draft';
    case 'allowlist':
      return target.kind === 'chat' && standing === 'allowlisted' ? 'now' : 'draft';
  }
}

/** Sliding one-hour log of dispatch times. Counts every mode's sends; owned solely by the Outbox. */
export interface HourlyCap {
  /** Reserve a slot at `now` or report when one frees up. */
  take(now: Date): { ok: true } | { ok: false; retryAfter: Date };
}

const HOUR_MS = 60 * 60 * 1000;
const MAX_PENDING_DRAFTS = 20;

export function createHourlyCap(perHour: number): HourlyCap {
  const log: Array<number> = [];
  return {
    take(now) {
      const t = now.getTime();
      while (log.length && log[0] <= t - HOUR_MS) log.shift();
      if (log.length >= perHour) return { ok: false, retryAfter: new Date(log[0] + HOUR_MS) };
      log.push(t);
      return { ok: true };
    },
  };
}

export interface SendAuditEvent {
  chatGuid: string | null;
  recipients: Array<string>;
  attachmentCount: number;
  mode: SendOn['mode'];
  path: 'immediate' | 'approved';
  outcome: 'sent' | 'failed' | 'uncertain' | 'rate_limited' | 'drafted' | 'discarded';
}

export interface DraftView {
  draft: Draft;
  state: DraftState;
  recipientLabel: string;
}

export interface Outbox {
  /** Tool entry point. */
  submit(req: SendRequest, requestedBy: string | null, now: Date): Promise<SubmitOutcome>;

  // Approval page only.
  pending(now: Date): Array<DraftView>;
  get(id: string, now: Date): DraftView | null;
  /** Checks expiry, then the hourly cap, then dispatches. Idempotent per id. */
  approve(id: string, now: Date): Promise<DraftState | { status: 'rate_limited'; retryAfter: Date } | null>;
  discard(id: string, now: Date): DraftState | null;
}

function recipientsOf(target: SendTarget): Array<string> {
  return target.kind === 'chat' ? [...target.chat.participants] : [target.handle];
}

function labelOf(target: SendTarget): string {
  return target.kind === 'chat' ? chatLabel(target.chat) : `${target.handle} (new conversation)`;
}

export function createOutbox(deps: {
  send: SendOn;
  access: Pick<Access, 'resolveTarget'>;
  imsg: Pick<Imsg, 'send'>;
  baseUrl: string;
  tempRoot: string;
  audit: (event: SendAuditEvent) => void;
}): Outbox {
  const cap = createHourlyCap(deps.send.perHour);
  const drafts = new Map<string, Draft>();
  const states = new Map<string, DraftState>();
  const draftMs = deps.send.draftMinutes * 60 * 1000;

  function stateOf(draft: Draft, now: Date): DraftState {
    const s = states.get(draft.id) ?? { status: 'pending' };
    return s.status === 'pending' && draft.expiresAt <= now ? { status: 'expired' } : s;
  }

  function view(draft: Draft, now: Date): DraftView {
    return { draft, state: stateOf(draft, now), recipientLabel: labelOf(draft.target) };
  }

  function audit(target: SendTarget, fileCount: number, path: SendAuditEvent['path'], outcome: SendAuditEvent['outcome']) {
    deps.audit({
      chatGuid: target.kind === 'chat' ? target.chat.guid : null,
      recipients: recipientsOf(target),
      attachmentCount: fileCount,
      mode: deps.send.mode,
      path,
      outcome,
    });
  }

  /** Files first, text last, one imsg.send each; temp files removed afterwards. Never retries. */
  async function dispatch(target: SendTarget, text: string | null, files: ReadonlyArray<OutgoingFile>, now: Date, delivery?: Delivery): Promise<DraftState> {
    if (delivery) {
      const error = deliveryError(delivery, text, files.length, now);
      if (error) return {status: 'failed', error};
    }
    const paths: Array<string> = [];
    let dir: string | null = null;
    let sentParts = 0;
    try {
      if (files.length) {
        const tempDir = await mkdtemp(join(deps.tempRoot, 'apple-messages-mcp-send-'));
        dir = tempDir;
        await chmod(tempDir, 0o700);
        for (const [i, file] of files.entries()) {
          const path = join(tempDir, `${i}-${safeFilename(file.filename)}`);
          await writeFile(path, file.bytes, { mode: 0o600 });
          if (delivery) {
            paths.push(path);
            continue;
          }
          await deps.imsg.send(target, { filePath: path });
          sentParts++;
        }
      }
      if (delivery) {
        await deps.imsg.send(target, {delivery, paths, text: text ?? undefined});
        return {status: 'sent', at: new Date(), scheduledFor: delivery.kind === 'scheduled' ? delivery.send_at : undefined};
      }
      if (text) await deps.imsg.send(target, { text });
      return { status: 'sent', at: new Date() };
    } catch (error) {
      if (error instanceof SendUncertain) return { status: 'uncertain' };
      const detail = error instanceof Error ? error.message : String(error);
      return { status: 'failed', error: sentParts ? `${detail} (after ${sentParts} attachment(s) went out)` : detail };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function outcomeName(s: DraftState): SendAuditEvent['outcome'] {
    if (s.status === 'sent') return 'sent';
    if (s.status === 'uncertain') return 'uncertain';
    return 'failed';
  }

  return {
    async submit(req, requestedBy, now) {
      if (req.delivery?.kind === 'scheduled' && !deps.send.sendLater) {
        return { kind: 'rejected', reason: 'Send Later is disabled. Scheduling passes text in local process arguments.' };
      }
      if (req.delivery) {
        const reason = deliveryError(req.delivery, req.text, req.files.length, now);
        if (reason) return {kind: 'rejected', reason};
      } else if (!req.text?.trim() && req.files.length === 0) return { kind: 'rejected', reason: 'Nothing to send: add text or an attachment.' };
      const resolved = await deps.access.resolveTarget(req.target, now);
      if ('error' in resolved) return { kind: 'rejected', reason: resolved.error };
      const { target, standing } = resolved;
      if (req.delivery && target.kind !== 'chat') {
        return {kind: 'rejected', reason: 'Advanced delivery requires an existing iMessage chat.'};
      }

      if (decideDelivery(deps.send.mode, target, standing) === 'now') {
        const slot = cap.take(now);
        if (!slot.ok) {
          audit(target, req.files.length, 'immediate', 'rate_limited');
          return { kind: 'rate_limited', retryAfter: slot.retryAfter };
        }
        const result = await dispatch(target, req.text, req.files, now, req.delivery);
        audit(target, req.files.length, 'immediate', outcomeName(result));
        if (result.status === 'sent') return { kind: 'sent' };
        if (result.status === 'uncertain') return { kind: 'uncertain' };
        return { kind: 'failed', error: result.status === 'failed' ? result.error : 'send failed' };
      }

      const open = [...drafts.values()].filter((d) => stateOf(d, now).status === 'pending').length;
      if (open >= MAX_PENDING_DRAFTS) {
        return { kind: 'rejected', reason: 'Too many drafts are waiting for approval. Try again later.' };
      }
      const draft: Draft = Object.freeze({
        id: randomBytes(12).toString('base64url'),
        target,
        delivery: structuredClone(req.delivery),
        text: req.text,
        files: Object.freeze([...req.files]),
        createdAt: now,
        expiresAt: new Date(now.getTime() + draftMs),
        requestedBy,
      });
      drafts.set(draft.id, draft);
      states.set(draft.id, { status: 'pending' });
      audit(target, req.files.length, 'immediate', 'drafted');
      return { kind: 'draft', approvalUrl: `${deps.baseUrl}/approvals/d/${draft.id}`, expiresAt: draft.expiresAt };
    },

    pending(now) {
      return [...drafts.values()].flatMap((d) => (stateOf(d, now).status === 'pending' ? [view(d, now)] : []));
    },

    get(id, now) {
      const d = drafts.get(id);
      return d ? view(d, now) : null;
    },

    async approve(id, now) {
      const draft = drafts.get(id);
      if (!draft) return null;
      const current = stateOf(draft, now);
      if (current.status !== 'pending') return current;
      const slot = cap.take(now);
      if (!slot.ok) {
        audit(draft.target, draft.files.length, 'approved', 'rate_limited');
        return { status: 'rate_limited', retryAfter: slot.retryAfter };
      }
      states.set(id, { status: 'sending' });
      const result = await dispatch(draft.target, draft.text, draft.files, now, draft.delivery);
      states.set(id, result);
      audit(draft.target, draft.files.length, 'approved', outcomeName(result));
      return result;
    },

    discard(id, now) {
      const draft = drafts.get(id);
      if (!draft) return null;
      const current = stateOf(draft, now);
      if (current.status !== 'pending') return current;
      states.set(id, { status: 'discarded' });
      // Drop the content; the id stays so a stale link shows "discarded" instead of "not found".
      drafts.set(id, Object.freeze({ ...draft, delivery: undefined, text: null, files: Object.freeze([]) }));
      audit(draft.target, draft.files.length, 'approved', 'discarded');
      return { status: 'discarded' };
    },
  };
}

/** Basename with path separators and control characters removed, so a filename can't escape the temp dir. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // oxlint-disable-next-line no-control-regex -- intentionally strips ASCII control characters from attachment filenames.
  const cleaned = base.replaceAll(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').slice(0, 120);
  return cleaned || 'attachment';
}

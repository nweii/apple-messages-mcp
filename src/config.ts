// ABOUTME: Parses MESSAGES_* and server env vars into one validated Config at startup. Every other module
// receives the typed Config; none reads process.env. Invalid values fail startup rather than falling back.
import { execFileSync } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

export type AccessMode = 'allowlist' | 'ask' | 'all';
export type AttachmentMode = 'none' | 'metadata' | 'contents';
export type SendMode = 'off' | 'approve' | 'allowlist' | 'direct';

/**
 * Sending is a discriminated union so `off` carries no send knobs and code that needs a cap or draft lifetime
 * must first narrow away `off`. imsg.ts derives its rpc method allowlist from `send.mode`, so the two can't
 * disagree.
 */
export type SendConfig =
  | { mode: 'off' }
  | { mode: 'approve' | 'allowlist' | 'direct'; perHour: number; draftMinutes: number; sendLater?: boolean };

export const IMSG_PINNED_VERSION = '0.22.0';

export interface Config {
  port: number;
  host: string;
  baseUrl: string;
  /** Browser-facing origin for the owner's approval links. Defaults to the MCP origin. */
  approvalBaseUrl: string;
  access: AccessMode;
  historyApprovalDays?: number;
  wideSearch: 'off' | 'ask';
  feedback: 'off' | 'on';
  /** Raw allowlist text. Parsed by access.ts, which owns entry grammar. */
  allowlistText: string;
  approvalHours: number;
  /** null means no limit (MESSAGES_MAX_DAYS=0). */
  maxDays: number | null;
  attachments: AttachmentMode;
  attachmentMaxBytes: number;
  send: SendConfig;
  approvalPassword: string;
  tokenStorePath: string;
  logDir: string;
  imsgBin: string;
  imsgContactsSource: string;
  attachmentsRoot: string;
  addressBookDir: string;
  testMode: boolean;
}

type Env = Record<string, string | undefined>;

/** Read only the named login Keychain item. The child processes that read Messages never receive its value. */
function approvalPasswordFromKeychain(service: string): string {
  return execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', userInfo().username, '-w'], {
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
  }).replace(/\r?\n$/, '');
}

function oneOf<T extends string>(env: Env, key: string, allowed: ReadonlyArray<T>, fallback: T, problems: Array<string>): T {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  // SAFETY: every element of `allowed` is a T; widening to ReadonlyArray<string> only enables includes().
  if ((allowed as ReadonlyArray<string>).includes(raw)) {
    // SAFETY: `raw` was just proven to be an element of `allowed` (ReadonlyArray<T>).
    return raw as T;
  }
  problems.push(`${key} must be one of ${allowed.join('|')}, got "${raw}"`);
  return fallback;
}

function nonNegInt(env: Env, key: string, fallback: number, problems: Array<string>): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    problems.push(`${key} must be a whole number, got "${raw}"`);
    return fallback;
  }
  return Number(raw);
}

function positiveInt(env: Env, key: string, fallback: number, problems: Array<string>): number {
  const n = nonNegInt(env, key, fallback, problems);
  if (n === 0) problems.push(`${key} must be at least 1`);
  return n;
}

/** Reads and validates env. Throws with every problem listed, not just the first. */
export function loadConfig(env: Env, keychainPassword = approvalPasswordFromKeychain): Config {
  const problems: Array<string> = [];
  const port = positiveInt(env, 'PORT', 3460, problems);
  const baseUrl = (env.MCP_BASE_URL?.trim() || `http://localhost:${port}`).replace(/\/+$/, '');
  const approvalBaseUrl = (env.MESSAGES_APPROVAL_ORIGIN?.trim() || baseUrl).replace(/\/+$/, '');
  try {
    const url = new URL(approvalBaseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== approvalBaseUrl) throw new Error();
  } catch {
    problems.push('MESSAGES_APPROVAL_ORIGIN must be an HTTP(S) origin with no path, query or credentials');
  }
  const access = oneOf(env, 'MESSAGES_ACCESS', ['allowlist', 'ask', 'all'] as const, 'ask', problems);
  const wideSearch = oneOf(env, 'MESSAGES_WIDE_SEARCH', ['off', 'ask'] as const, 'off', problems);
  const feedback = oneOf(env, 'MESSAGES_FEEDBACK', ['off', 'on'] as const, 'off', problems);
  const historyApprovalDays = env.MESSAGES_HISTORY_APPROVAL_DAYS ? positiveInt(env, 'MESSAGES_HISTORY_APPROVAL_DAYS', 7, problems) : undefined;
  if (historyApprovalDays && access !== 'all') problems.push('MESSAGES_HISTORY_APPROVAL_DAYS requires all-chat access');
  if (wideSearch === 'ask' && access !== 'ask' && !historyApprovalDays) problems.push('MESSAGES_WIDE_SEARCH=ask requires MESSAGES_ACCESS=ask');
  const sendLater = oneOf(env, 'MESSAGES_SEND_LATER', ['off', 'on'] as const, 'off', problems);
  const sendMode = oneOf(env, 'MESSAGES_SEND', ['off', 'approve', 'allowlist', 'direct'] as const, 'off', problems);
  const maxDays = nonNegInt(env, 'MESSAGES_MAX_DAYS', 30, problems);
  let approvalPassword = env.APPROVAL_PASSWORD ?? '';
  const keychainItem = env.MESSAGES_APPROVAL_KEYCHAIN_ITEM?.trim();
  if (keychainItem && approvalPassword) {
    problems.push('Configure only one of APPROVAL_PASSWORD and MESSAGES_APPROVAL_KEYCHAIN_ITEM');
  } else if (keychainItem) {
    try {
      approvalPassword = keychainPassword(keychainItem);
    } catch {
      problems.push('Cannot read MESSAGES_APPROVAL_KEYCHAIN_ITEM from the login Keychain');
    }
  }
  if (!approvalPassword.trim()) problems.push('APPROVAL_PASSWORD or MESSAGES_APPROVAL_KEYCHAIN_ITEM is required for OAuth sign-in and /approvals');

  const send: SendConfig =
    sendMode === 'off'
      ? { mode: 'off' }
      : {
          mode: sendMode,
          sendLater: sendLater === 'on',
          perHour: positiveInt(env, 'MESSAGES_SEND_PER_HOUR', 20, problems),
          draftMinutes: positiveInt(env, 'MESSAGES_DRAFT_MINUTES', 60, problems),
        };

  const config: Config = {
    port,
    host: env.HOST?.trim() || '127.0.0.1',
    baseUrl,
    approvalBaseUrl,
    access,
    wideSearch, historyApprovalDays,
    feedback,
    allowlistText: env.MESSAGES_ALLOWLIST ?? '',
    approvalHours: positiveInt(env, 'MESSAGES_APPROVAL_HOURS', 24, problems),
    maxDays: maxDays === 0 ? null : maxDays,
    attachments: oneOf(env, 'MESSAGES_ATTACHMENTS', ['none', 'metadata', 'contents'] as const, 'contents', problems),
    attachmentMaxBytes: positiveInt(env, 'MESSAGES_ATTACHMENT_MAX_MB', 25, problems) * 1024 * 1024,
    send,
    approvalPassword,
    tokenStorePath: env.TOKEN_STORE_PATH?.trim() || './tokens.json',
    logDir: env.LOG_DIR?.trim() || './logs',
    imsgContactsSource: env.IMSG_CONTACTS_SOURCE ?? 'addressbook',
    imsgBin: env.IMSG_BIN?.trim() || 'imsg',
    attachmentsRoot: env.MESSAGES_ATTACHMENTS_ROOT?.trim() || join(homedir(), 'Library/Messages/Attachments'),
    addressBookDir: env.MESSAGES_ADDRESSBOOK_DIR?.trim() || join(homedir(), 'Library/Application Support/AddressBook'),
    testMode: env.MESSAGES_TEST === '1',
  };

  if (problems.length) throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  return config;
}

/** Startup warnings derived from config (access=all, send=direct, allowlist empty). */
export function configWarnings(config: Config): Array<string> {
  const warnings: Array<string> = [];
  if (config.access === 'all') warnings.push('MESSAGES_ACCESS=all: every chat is readable without approval.');
  if (config.send.mode === 'direct') warnings.push('MESSAGES_SEND=direct: agents can send to anyone without approval.');
  if (config.access !== 'all' && !config.allowlistText.trim()) {
    warnings.push('MESSAGES_ALLOWLIST is empty. No chats are preapproved for all connections.');
  }
  return warnings;
}

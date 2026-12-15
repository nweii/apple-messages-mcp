// ABOUTME: Config parsing (defaults, every problem reported at once) and sleep detection with a driven clock.
import { expect, test } from 'bun:test';
import { configWarnings, loadConfig } from '../src/config.ts';
import { watchSleep } from '../src/wake.ts';

test('defaults follow the spec', () => {
  const c = loadConfig({ APPROVAL_PASSWORD: 'x' });
  expect(c).toMatchObject({ access: 'ask', wideSearch: 'off', feedback: 'off', approvalHours: 24, maxDays: 30, attachments: 'contents', attachmentMaxBytes: 25 * 1024 * 1024, send: { mode: 'off' }, port: 3460, host: '127.0.0.1' });
  expect(loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_FEEDBACK: 'on' }).feedback).toBe('on');
  expect(loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_WIDE_SEARCH: 'ask' }).wideSearch).toBe('ask');
  expect(() => loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_WIDE_SEARCH: 'ask', MESSAGES_ACCESS: 'allowlist' })).toThrow('requires MESSAGES_ACCESS=ask');
  const split = loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_APPROVAL_ORIGIN: 'https://approvals.example.com/' });
  expect(split.baseUrl).toBe('http://localhost:3460');
  expect(split.approvalBaseUrl).toBe('https://approvals.example.com');
  expect(() => loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_APPROVAL_ORIGIN: 'https://example.com/path' })).toThrow('MESSAGES_APPROVAL_ORIGIN');
  expect(loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_MAX_DAYS: '0' }).maxDays).toBeNull();
  expect(loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_SEND: 'approve' }).send).toEqual({ mode: 'approve', perHour: 20, draftMinutes: 60, sendLater: false });
});

test('every invalid value is reported, and a missing password fails startup', () => {
  expect(() => loadConfig({ MESSAGES_ACCESS: 'open', MESSAGES_MAX_DAYS: '-1' })).toThrow(
    /MESSAGES_ACCESS[\s\S]*MESSAGES_MAX_DAYS[\s\S]*APPROVAL_PASSWORD/,
  );
});

test('a named Keychain item can supply the approval password without exporting it to the environment', () => {
  const env = { MESSAGES_APPROVAL_KEYCHAIN_ITEM: 'fixture-item' };
  expect(loadConfig(env, (item) => item === 'fixture-item' ? 'fixture-password' : '').approvalPassword).toBe('fixture-password');
  expect(env).not.toHaveProperty('APPROVAL_PASSWORD');
  expect(() => loadConfig(env, () => { throw new Error('some private detail'); })).toThrow('Cannot read MESSAGES_APPROVAL_KEYCHAIN_ITEM');
  expect(() => loadConfig({ ...env, APPROVAL_PASSWORD: 'fixture' }, () => 'unused')).toThrow('Configure only one');
});

test('risky settings produce startup warnings', () => {
  const w = configWarnings(loadConfig({ APPROVAL_PASSWORD: 'x', MESSAGES_ACCESS: 'all', MESSAGES_SEND: 'direct' }));
  expect(w.join(' ')).toContain('MESSAGES_ACCESS=all');
  expect(w.join(' ')).toContain('MESSAGES_SEND=direct');
});

test('a late tick is a wake: the hook runs and tools get a note for ten minutes', () => {
  let woke = 0;
  const t0 = new Date('2026-11-18T12:00:00Z');
  const wake = watchSleep({ onWake: () => void woke++, now: () => t0, startTimer: false });
  wake.tick(new Date(t0.getTime() + 60_000));
  expect(woke).toBe(0);
  const back = new Date(t0.getTime() + 60 * 60_000);
  wake.tick(back);
  expect(woke).toBe(1);
  expect(wake.lastSleep()?.to).toEqual(back);
  expect(wake.note(new Date(back.getTime() + 5 * 60_000))).toContain('woke from sleep');
  expect(wake.note(new Date(back.getTime() + 11 * 60_000))).toBeNull();
});

// ABOUTME: Chat access rules: allowlist grammar and resolution, the empty allowlist, search filtering, the
// MAX_DAYS floor, and ask-mode requests, grants and their expiry.
import { describe, expect, test } from 'bun:test';
import { createAccess, decideRead, parseAllowlist, resolveAllowlist } from '../src/access.ts';
import type { AccessMode } from '../src/config.ts';
import { createImsg } from '../src/imsg.ts';
import { fakeImsg, NOW } from './fake-imsg.ts';
import { SavedGrants } from '../src/saved-grants.ts';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { TEST_DIR } from './setup.ts';

const HOUR = 60 * 60 * 1000;
const READER = { clientId: 'a', clientName: 'Claude' };
const OTHER = { clientId: 'b', clientName: 'Claude' };

function setup(allowlistText: string, access: AccessMode = 'ask', maxDays: number | null = 30, saved?: SavedGrants) {
  const fake = fakeImsg();
  const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'off' } });
  let clock = NOW;
  const acc = createAccess({
    config: { access, allowlistText, approvalHours: 24, maxDays, baseUrl: 'https://msg.example.test' },
    listAllChats: () => imsg.listAllChats(),
    saved,
    now: () => clock,
  });
  return { fake, imsg, access: acc, setClock: (d: Date) => (clock = d) };
}

describe('allowlist grammar', () => {
  test('parses each entry form; formatting and case are ignored', () => {
    const { entries, errors } = parseAllowlist(
      ' +1 (555) 123-0001 ,FRIEND@Example.com\n group: Weekend Crew\ngroup: +15551230003 & b@example.com, iMessage;+;chat100, not a thing',
    );
    expect(entries.map((e) => e.kind)).toEqual(['handle', 'handle', 'groupName', 'groupMembers', 'guid']);
    expect(entries[0]).toMatchObject({ handle: '+15551230001' });
    expect(entries[1]).toMatchObject({ handle: 'friend@example.com' });
    expect(errors).toEqual(['not a thing']);
  });

  test('resolution reports entries matching none or several chats', async () => {
    const { imsg } = setup('');
    const chats = await imsg.listAllChats();
    const { entries } = parseAllowlist('+15551230001, group: Nobody, group: +15551230003 & b@example.com');
    const { guids, problems } = resolveAllowlist(entries, chats);
    // The handle names both its iMessage and SMS threads.
    expect([...guids].sort() as Array<string>).toEqual(['SMS;-;+15551230001', 'iMessage;+;chat200', 'iMessage;-;+15551230001']);
    expect(problems).toEqual([
      { raw: '+15551230001', matches: 2 },
      { raw: 'group: Nobody', matches: 0 },
    ]);
  });

  test('decideRead table', () => {
    expect(decideRead('allowlist', 'unreadable')).toBe('denied');
    expect(decideRead('ask', 'unreadable')).toBe('needs_approval');
    expect(decideRead('ask', 'granted')).toBe('allowed');
    expect(decideRead('all', 'all')).toBe('allowed');
  });
});

describe('visibility', () => {
  test('a missing or empty allowlist shows no chats and permits none', async () => {
    const { access } = setup('', 'allowlist');
    expect(await access.visibleChats(NOW)).toEqual([]);
    expect((await access.check('iMessage;+;chat100', NOW, null)).kind).toBe('denied');
  });

  test('list shows allowlisted chats only; all mode shows every chat', async () => {
    expect((await setup('group: Weekend Crew').access.visibleChats(NOW)).map((c) => c.guid as string)).toEqual(['iMessage;+;chat100']);
    expect(await setup('', 'all').access.visibleChats(NOW)).toHaveLength(5);
  });

  test('search drops hits from unreadable chats and before the floor, and counts them', async () => {
    const { imsg, access } = setup('group: Weekend Crew');
    const hits = await imsg.searchAll('in', 100); // "old message in N", "my reply in N", "ignore ... in"? matches by "in"
    const { kept, dropped } = await access.filterSearch(hits, NOW);
    expect(kept.every((m) => m.chatGuid === 'iMessage;+;chat100')).toBe(true);
    expect(kept.some((m) => m.createdAt.getTime() < NOW.getTime() - 30 * 24 * HOUR)).toBe(false);
    expect(dropped).toBe(hits.length - kept.length);
    expect(dropped).toBeGreaterThan(0);
  });

  test('MESSAGES_MAX_DAYS=0 means no floor', async () => {
    const { imsg, access } = setup('group: Weekend Crew', 'ask', null);
    const { kept } = await access.filterSearch(await imsg.searchAll('old message in 3', 10), NOW);
    expect(kept).toHaveLength(1);
  });
});

describe('ask mode', () => {
  test('Always allow lasts past a restart for one chat and connection until the owner revokes it', async () => {
    const path = join(TEST_DIR, 'restart-grants.sqlite');
    const before = new SavedGrants(path);
    before.remember(READER);
    const first = setup('', 'ask', 30, before);
    const guid = 'iMessage;-;+15551230001';
    const request = await first.access.check(guid, NOW, READER);
    if (request.kind !== 'needs_approval') throw new Error('expected a read request');
    const id = request.url.split('/').pop()!;
    expect(first.access.alwaysAllowRequest(id, NOW)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    before.close();
    const reopened = new SavedGrants(path);
    try {
      const app = setup('', 'ask', 30, reopened);
      const later = new Date(NOW.getTime() + 2 * 24 * HOUR);
      expect((await app.access.visibleChats(later, READER)).map((c) => String(c.guid))).toEqual([guid]);
      expect(await app.access.visibleChats(later, OTHER)).toBeEmpty();
      expect(await setup('', 'allowlist', 30, reopened).access.visibleChats(later, READER)).toBeEmpty();
      const verdict = await app.access.check(guid, later, READER);
      if (verdict.kind !== 'permit') throw new Error('expected saved read access');
      expect(verdict.permit.earliest?.getTime()).toBe(later.getTime() - 30 * 24 * HOUR);
      app.access.revokeGrant(id);
      expect(app.access.alwaysAllowRequest(id, later)).toBe(false);
      expect(await app.access.visibleChats(later, READER)).toBeEmpty();
    } finally { reopened.close(); }
  });
  test('unlisted chat returns an approval URL; approving makes it readable until the grant expires', async () => {
    const { access } = setup('group: Weekend Crew');
    const first = await access.check('stranger@example.com', NOW, READER);
    if (first.kind !== 'needs_approval') throw new Error(`expected needs_approval, got ${first.kind}`);
    expect(first.url).toStartWith('https://msg.example.test/approvals/r/');
    // A repeat request for the same chat reuses the open request.
    const again = await access.check('stranger@example.com', NOW, READER);
    expect(again).toEqual(first);
    expect(access.pendingRequests(NOW)).toHaveLength(1);

    const id = first.url.split('/').pop()!;
    const grant = access.approveRequest(id, NOW)!;
    expect(access.approveRequest(id, NOW)).toEqual(grant); // idempotent
    expect((await access.check('stranger@example.com', NOW, READER)).kind).toBe('permit');
    expect((await access.check('stranger@example.com', NOW, null)).kind).toBe('denied');
    expect(access.pendingRequests(NOW)).toHaveLength(0);

    const later = new Date(NOW.getTime() + 25 * HOUR);
    expect((await access.check('stranger@example.com', later, READER)).kind).toBe('needs_approval');
  });

  test('connections with identical names get independent requests, search access and revocation', async () => {
    const { access, imsg } = setup('');
    const chat = 'iMessage;-;stranger@example.com';
    const first = await access.check(chat, NOW, READER);
    const second = await access.check(chat, NOW, OTHER);
    if (first.kind !== 'needs_approval' || second.kind !== 'needs_approval') throw new Error('expected requests');
    expect(first.url).not.toEqual(second.url);
    const grant = access.approveRequest(first.url.split('/').pop()!, NOW)!;
    expect(await access.visibleChats(NOW, OTHER)).toBeEmpty();
    expect((await access.search(imsg, 'reply', 10, NOW, OTHER)).messages).toBeEmpty();
    expect((await access.search(imsg, 'reply', 10, NOW, READER)).messages).toHaveLength(1);
    access.approveRequest(second.url.split('/').pop()!, NOW);
    access.revokeGrant(grant.id);
    expect((await access.check(chat, NOW, READER)).kind).toBe('needs_approval');
    expect((await access.check(chat, NOW, OTHER)).kind).toBe('permit');
  });

  test('allowlist mode refuses unlisted chats without creating a request', async () => {
    const { access } = setup('group: Weekend Crew', 'allowlist');
    expect((await access.check('stranger@example.com', NOW, null)).kind).toBe('denied');
    expect(access.pendingRequests(NOW)).toHaveLength(0);
  });
});

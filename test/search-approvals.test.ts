// ABOUTME: Exercises one-time search consent against artificial results at the boundaries of the
// approved window, including denial, revocation, expiry and the limit on outstanding requests.
import { expect, test } from 'bun:test';
import { SearchApprovals } from '../src/search-approvals.ts';
import { createImsg } from '../src/imsg.ts';
import { fakeImsg, NOW } from './fake-imsg.ts';

const reader = { clientId: 'one' };
const minute = 60_000;

test('collection applies the pinned end, the live age limit and the approved row count', async () => {
  const imsg = createImsg({ spawn: fakeImsg().spawn, send: { mode: 'off' } });
  const [sample] = await imsg.searchAll('reply', 1);
  const ago = (minutes: number) => ({ ...sample!, createdAt: new Date(NOW.getTime() - minutes * minute) });
  const rows = [-1, 0, 200, 400, 1440 - 1, 1440 + 1].map(ago);
  const searches = new SearchApprovals(1, { searchAll: async () => rows });
  const request = searches.request(reader, 'reply', 2, NOW)!;
  expect(request.start.getTime()).toBe(NOW.getTime() - 1440 * minute);
  const later = new Date(NOW.getTime() + 5 * minute);
  expect(searches.approve(request.id, later)).toBe(true);
  const result = await searches.collect(reader, request.id, later);
  expect(result).toEqual({ kind: 'results', messages: [ago(0), ago(200)], capped: true });
  const limited = searches.request(reader, 'reply', 20, NOW)!;
  searches.approve(limited.id, later);
  expect(await searches.collect(reader, limited.id, later)).toEqual({
    kind: 'results', messages: [ago(0), ago(200), ago(400)], capped: false,
  });
  imsg.close();
});

test('denying, revoking or missing the fifteen-minute deadline prevents execution', async () => {
  const searches = new SearchApprovals(null, { searchAll: async () => { throw new Error('should not run'); } });
  for (const approved of [false, true]) {
    const request = searches.request(reader, 'reply', 1, NOW)!;
    expect(NOW.getTime() - request.start.getTime()).toBe(30 * 1440 * minute);
    if (approved) searches.approve(request.id, NOW);
    searches.discard(request.id);
    expect(await searches.collect(reader, request.id, NOW)).toEqual({ kind: 'unavailable' });
  }
  const expires = new Date(NOW.getTime() + 15 * minute);
  for (let i = 0; i < 20; i++) {
    const request = searches.request(reader, 'reply', 1, NOW)!;
    searches.approve(request.id, NOW);
  }
  expect(searches.request(reader, 'reply', 1, NOW)).toBeUndefined();
  const [expired] = searches.list(NOW);
  expect(await searches.collect(reader, expired!.id, expires)).toEqual({ kind: 'unavailable' });
  expect(searches.approve(expired!.id, expires)).toBe(false);
  expect(searches.list(expires)).toBeEmpty();
  expect(searches.request(reader, 'reply', 1, expires)).toBeDefined();
});

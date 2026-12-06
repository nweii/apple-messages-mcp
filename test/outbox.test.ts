// ABOUTME: Send modes end to end through the outbox with a fake imsg: approve drafts everything, allowlist
// sends at once only to allowlisted chats, direct sends at once; expiry, double approval, the cap, uncertainty.
import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { createAccess } from '../src/access.ts';
import { createImsg } from '../src/imsg.ts';
import { createOutbox, decideDelivery } from '../src/outbox.ts';
import type { SendAuditEvent, SendOn } from '../src/outbox.ts';
import { decodeFiles } from '../src/tools/send.ts';
import type { Handle } from '../src/types.ts';
import { fakeImsg, NOW } from './fake-imsg.ts';

const MIN = 60 * 1000;

function setup(mode: SendOn['mode'], perHour = 20) {
  const fake = fakeImsg();
  const send = { mode, perHour, draftMinutes: 60 };
  const imsg = createImsg({ spawn: fake.spawn, send });
  const access = createAccess({
    config: { access: 'ask', allowlistText: 'group: Weekend Crew', approvalHours: 24, maxDays: 30, baseUrl: 'https://msg.example.test' },
    listAllChats: () => imsg.listAllChats(),
    now: () => NOW,
  });
  const events: Array<SendAuditEvent> = [];
  const outbox = createOutbox({ send, access, imsg, baseUrl: 'https://msg.example.test', tempRoot: tmpdir(), audit: (e) => events.push(e) });
  const sends = () => fake.writes.filter((w) => w.method === 'send');
  return { fake, outbox, events, sends };
}

const toGroup = { target: 'group: Weekend Crew', text: 'hello', files: [] };
const toStranger = { target: 'stranger@example.com', text: 'hello', files: [] };
const toNew = { target: '+1 555 123 9999', text: 'hello', files: [] };

describe('decideDelivery', () => {
  test('matches the send rules table', () => {
    const chat = { kind: 'chat' as const, chat: {} as never };
    const fresh = { kind: 'new' as const, handle: '+1' as Handle };
    expect(decideDelivery('approve', chat, 'allowlisted')).toBe('draft');
    expect(decideDelivery('allowlist', chat, 'allowlisted')).toBe('now');
    expect(decideDelivery('allowlist', chat, 'granted')).toBe('draft');
    expect(decideDelivery('allowlist', fresh, 'unreadable')).toBe('draft');
    expect(decideDelivery('direct', fresh, 'unreadable')).toBe('now');
  });
});

describe('approve mode', () => {
  test('every send becomes a draft; only approving it sends', async () => {
    const { outbox, sends } = setup('approve');
    const outcome = await outbox.submit(toGroup, 'Claude', NOW);
    if (outcome.kind !== 'draft') throw new Error(`expected draft, got ${outcome.kind}`);
    expect(outcome.approvalUrl).toStartWith('https://msg.example.test/approvals/d/');
    expect(sends()).toHaveLength(0);
    const id = outcome.approvalUrl.split('/').pop()!;
    expect((await outbox.approve(id, NOW))?.status).toBe('sent');
    expect(sends()).toHaveLength(1);
    expect(sends()[0].params).toMatchObject({ chat_guid: 'iMessage;+;chat100', text: 'hello' });
  });

  test('approving twice sends once', async () => {
    const { outbox, sends } = setup('approve');
    const o = await outbox.submit(toGroup, null, NOW);
    const id = (o as { approvalUrl: string }).approvalUrl.split('/').pop()!;
    const [a, b] = await Promise.all([outbox.approve(id, NOW), outbox.approve(id, NOW)]);
    expect([a?.status, b?.status].sort((x, y) => String(x).localeCompare(String(y)))).toEqual(['sending', 'sent']);
    expect((await outbox.approve(id, NOW))?.status).toBe('sent');
    expect(sends()).toHaveLength(1);
  });

  test('an expired draft cannot be sent; a discarded one neither', async () => {
    const { outbox, sends } = setup('approve');
    const id1 = ((await outbox.submit(toGroup, null, NOW)) as { approvalUrl: string }).approvalUrl.split('/').pop()!;
    expect((await outbox.approve(id1, new Date(NOW.getTime() + 61 * MIN)))?.status).toBe('expired');
    const id2 = ((await outbox.submit(toGroup, null, NOW)) as { approvalUrl: string }).approvalUrl.split('/').pop()!;
    expect(outbox.discard(id2, NOW)?.status).toBe('discarded');
    expect((await outbox.approve(id2, NOW))?.status).toBe('discarded');
    expect(sends()).toHaveLength(0);
  });
});

describe('allowlist mode', () => {
  test('sends at once only to always-allowed chats', async () => {
    const { outbox, sends } = setup('allowlist');
    expect((await outbox.submit(toGroup, null, NOW)).kind).toBe('sent');
    expect((await outbox.submit(toStranger, null, NOW)).kind).toBe('draft');
    expect((await outbox.submit(toNew, null, NOW)).kind).toBe('draft');
    expect(sends()).toHaveLength(1);
  });
});

describe('direct mode', () => {
  test('sends at once, including to a new recipient', async () => {
    const { outbox, sends, events } = setup('direct');
    expect((await outbox.submit(toNew, null, NOW)).kind).toBe('sent');
    expect(sends()[0].params).toMatchObject({ to: '+15551239999' });
    expect(events[0]).toMatchObject({ recipients: ['+15551239999'], outcome: 'sent', mode: 'direct' });
    expect(JSON.stringify(events)).not.toContain('hello');
  });

  test('-32001 is reported as uncertain and never retried', async () => {
    const { outbox, fake, sends } = setup('direct');
    fake.errors.set('send', -32_001);
    expect((await outbox.submit(toNew, null, NOW)).kind).toBe('uncertain');
    expect(sends()).toHaveLength(1);
  });

  test('files go first, then text, each as its own send', async () => {
    const { outbox, sends } = setup('direct');
    const file = { filename: '../../evil.png', bytes: new Uint8Array([1, 2, 3]), mimeType: null };
    expect((await outbox.submit({ target: toNew.target, text: 'caption', files: [file] }, null, NOW)).kind).toBe('sent');
    expect(sends().map((s) => Object.keys(s.params).sort())).toEqual([['file', 'to'], ['text', 'to']]);
    expect(String(sends()[0].params.file)).toEndWith('/0-evil.png');
  });
});

describe('send attachment limits', () => {
  test('each file and the message total must fit the cap, like email', () => {
    const file = (n: number) => ({ filename: `f${n}.bin`, data_base64: Buffer.alloc(600).toString('base64') });
    expect(decodeFiles([file(1)], 1000)).toHaveLength(1);
    expect(() => decodeFiles([file(1), file(2)], 1000)).toThrow(/total/);
  });
});

describe('hourly cap', () => {
  for (const mode of ['approve', 'allowlist', 'direct'] as const) {
    test(`stops sends in ${mode} mode`, async () => {
      const { outbox, sends } = setup(mode, 2);
      const results: Array<string> = [];
      for (let i = 0; i < 3; i++) {
        const o = await outbox.submit(toGroup, null, NOW);
        if (o.kind === 'draft') {
          const r = await outbox.approve(o.approvalUrl.split('/').pop()!, NOW);
          results.push(r?.status ?? 'null');
        } else results.push(o.kind);
      }
      expect(results).toEqual(['sent', 'sent', 'rate_limited']);
      expect(sends()).toHaveLength(2);
      // An hour later a slot frees up.
      const o = await outbox.submit(toGroup, null, new Date(NOW.getTime() + 61 * MIN));
      if (o.kind === 'draft') expect((await outbox.approve(o.approvalUrl.split('/').pop()!, new Date(NOW.getTime() + 61 * MIN)))?.status).toBe('sent');
      else expect(o.kind).toBe('sent');
    });
  }
});

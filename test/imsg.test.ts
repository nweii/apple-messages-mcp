// ABOUTME: imsg client behavior through the fake spawn seam: the rpc method allowlist (a disallowed send never
// reaches stdin), out-of-order responses, error-code mapping, respawn after exit, and wire parsing.
import { describe, expect, test } from 'bun:test';
import { allowedMethods, createImsg, ImsgError, ImsgUnavailable, MethodNotAllowed, SendUncertain } from '../src/imsg.ts';
import { createAccess } from '../src/access.ts';
import type { Chat, Handle, SendTarget } from '../src/types.ts';
import { fakeImsg, NOW } from './fake-imsg.ts';

const newTarget: SendTarget = { kind: 'new', handle: '+15551239999' as Handle };

describe('rpc method allowlist', () => {
  test('with sending off, send is rejected and nothing is written to stdin', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'off' } });
    await expect(imsg.send(newTarget, { text: 'hi' })).rejects.toBeInstanceOf(MethodNotAllowed);
    expect(fake.writes).toHaveLength(0);
    expect(fake.spawns).toBe(0);
  });

  test('the allowlist never contains read-state or mutation methods, in any send mode', () => {
    for (const mode of ['off', 'approve', 'allowlist', 'direct'] as const) {
      const set = allowedMethods(mode === 'off' ? { mode } : { mode, perHour: 1, draftMinutes: 1 });
      for (const m of ['read', 'tapback', 'typing', 'chats.create', 'message.edit', 'poll.send', 'send.attachment']) {
        expect(set.has(m)).toBe(false);
      }
      expect(set.has('send')).toBe(mode !== 'off');
    }
  });

  test('with sending on, send goes through as a chat_guid or to request', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'direct', perHour: 5, draftMinutes: 5 } });
    await imsg.send(newTarget, { text: 'hi' });
    expect(fake.writes[0]).toMatchObject({ method: 'send', params: { to: '+15551239999', text: 'hi' } });
  });
});

describe('transport', () => {
  test('matches out-of-order responses by id', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'off' } });
    fake.hold = true;
    const a = imsg.status();
    const b = imsg.listAllChats();
    await Promise.resolve();
    fake.release(); // answers chats.list first, then status
    expect((await a).version).toBe('0.21.1');
    expect((await b).length).toBe(5);
  });

  test('-32002 maps to ImsgUnavailable; -32001 on send maps to SendUncertain', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'direct', perHour: 5, draftMinutes: 5 } });
    fake.errors.set('chats.list', -32_002);
    await expect(imsg.listAllChats()).rejects.toBeInstanceOf(ImsgUnavailable);
    fake.errors.set('send', -32_001);
    await expect(imsg.send(newTarget, { text: 'x' })).rejects.toBeInstanceOf(SendUncertain);
  });

  test('-32004 restarts the child so the next call gets a fresh one', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'direct', perHour: 5, draftMinutes: 5 } });
    fake.errors.set('send', -32_004);
    await expect(imsg.send(newTarget, { text: 'x' })).rejects.toBeInstanceOf(ImsgError);
    fake.errors.clear();
    await imsg.status();
    expect(fake.spawns).toBe(2);
  });

  test('a child that exits rejects pending calls (sends as uncertain) and is respawned lazily', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'direct', perHour: 5, draftMinutes: 5 } });
    fake.exitOn = 'send';
    await expect(imsg.send(newTarget, { text: 'x' })).rejects.toBeInstanceOf(SendUncertain);
    fake.exitOn = null;
    expect((await imsg.status()).databaseReady).toBe(true);
    expect(fake.spawns).toBe(2);
  });
});

describe('parsing and permits', () => {
  test('history clamps the window to the permit floor and parses messages oldest first', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'off' } });
    const access = createAccess({
      config: { access: 'allowlist', allowlistText: '+1 (555) 123-0001', approvalHours: 24, maxDays: 30, baseUrl: 'http://x' },
      listAllChats: () => imsg.listAllChats(),
      now: () => NOW,
    });
    const verdict = await access.check('iMessage;-;+15551230001', NOW, null);
    if (verdict.kind !== 'permit') throw new Error('expected permit');
    const msgs = await imsg.history(verdict.permit, { window: { start: new Date(0), end: NOW }, limit: 100 });
    const req = fake.writes.find((w) => w.method === 'messages.history')!;
    expect(new Date(req.params.start as string).getTime()).toBe(NOW.getTime() - 30 * 86_400_000);
    expect(msgs.map((m) => m.id)).toEqual([102, 103] as never);
    expect(msgs[0].isFromMe).toBe(true);
    expect(msgs[0].sender.handle).toBeNull();
    expect(msgs[1].attachments[0].filename).toBe('photo.jpg');
  });

  test('chat parsing normalizes participants and prefers the group title', async () => {
    const fake = fakeImsg();
    const imsg = createImsg({ spawn: fake.spawn, send: { mode: 'off' } });
    const chats: Array<Chat> = await imsg.listAllChats();
    expect(chats.find((c) => c.rowId === 3)!.displayName).toBe('Weekend Crew');
    expect(chats.find((c) => c.rowId === 1)!.displayName).toBe('Alex Sample');
  });
});

// ABOUTME: Checks the installed imsg method catalog on startup and binary replacement, never on a timer.
import { realpathSync, statSync, watch } from 'node:fs';
import { z } from 'zod';
import { basename, dirname } from 'node:path';
import { createImsg, implementedMethods, spawnImsg } from './imsg.js';
import type { ImsgStatus } from './imsg.js';

// Reviewed in 0.22.0 and deliberately outside the MCP. This list grants no permissions.
const reviewed = new Set([
  'bridge.events.subscribe', 'chats.create', 'chats.delete', 'chats.get', 'chats.markUnread',
  'contacts.setNamePhoto', 'contacts.shareContactCard', 'contacts.shouldShareContact',
  'group.addParticipant', 'group.leave', 'group.removeParticipant', 'group.rename', 'group.setIcon',
  'handles.check', 'initialize', 'message.delete', 'message.edit', 'message.notifyAnyways',
  'message.send_status', 'message.unsend', 'messages.after', 'messages.poll.send', 'messages.poll.unvote',
  'messages.poll.vote', 'messages.stats', 'poll.send', 'poll.unvote', 'poll.vote', 'polls.unvote',
  'read', 'send.attachment', 'send.sticker', 'send.tracked', 'tapback', 'typing', 'watch.subscribe', 'watch.unsubscribe',
]);

export interface UpgradeNotice {
  installed_version: string;
  unreviewed_methods: Array<string>;
}

const methodList = z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u)).min(1).max(2048);

export function compareCatalog(status: ImsgStatus): UpgradeNotice | undefined {
  const catalog = methodList.safeParse(status.supportedMethods);
  if (!catalog.success) return undefined;
  return {
    installed_version: status.version,
    unreviewed_methods: [...new Set(catalog.data)].filter(name => !implementedMethods.has(name) && !reviewed.has(name)).sort((a, b) => a.localeCompare(b)),
  };
}

function identity(path: string) {
  try {
    const target = realpathSync(path);
    const stat = statSync(target);
    return [target, stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
  } catch {
    return undefined; // Homebrew unlinks the old keg before linking the new one.
  }
}

async function probe(path: string) {
  const client = createImsg({ spawn: spawnImsg(path, ''), send: { mode: 'off' }, timeoutMs: 5000 });
  try {
    return await client.status();
  } finally {
    client.close();
  }
}

export function monitorUpgrades(bin: string | undefined, inspect = probe, log = console.warn) {
  const path = bin && (bin.includes('/') ? bin : Bun.which(bin));
  let seen = path ? identity(path) : undefined;
  let notice: UpgradeNotice | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  let watcher: ReturnType<typeof watch> | undefined;

  function record(report: UpgradeNotice) {
    const next = report.unreviewed_methods.length ? report : undefined;
    if (next && JSON.stringify(next) !== JSON.stringify(notice)) {
      log(`[imsg] Review new RPC methods in ${next.installed_version}: ${next.unreviewed_methods.join(', ')}`);
    }
    notice = next;
  }

  function schedule(attempt = 0) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void check(attempt), 400 * 2 ** attempt);
  }

  async function check(attempt: number) {
    if (!path || stopped || running) return;
    const current = identity(path);
    if (current && current === seen) return;
    running = true;
    try {
      const report = current && compareCatalog(await inspect(path));
      if (!stopped && report && identity(path) === current) {
        record(report);
        seen = current;
        return;
      }
    } catch {
      // A replacement may be visible before it can start. Keep the previous findings.
    } finally {
      running = false;
    }
    if (attempt < 3) schedule(attempt + 1);
    else if (!stopped) log('[imsg] Could not check the installed RPC catalog after replacement.');
  }

  return {
    start(initial?: ImsgStatus) {
      const report = initial && compareCatalog(initial);
      if (report) record(report);
      if (!path) return;
      if (!initial) seen = undefined;
      const unavailable = () => log('[imsg] Upgrade watch unavailable. Restart to check the installed catalog.');
      try {
        watcher = watch(dirname(path), { persistent: false }, (_, filename) => {
          if (!filename || filename === basename(path)) schedule();
        });
        watcher.on('error', unavailable);
      } catch {
        unavailable();
      }
      if (!seen || identity(path) !== seen) schedule();
    },
    notice: () => notice,
    stop() {
      stopped = true;
      clearTimeout(timer);
      watcher?.close();
    },
  };
}

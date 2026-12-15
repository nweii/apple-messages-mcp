// ABOUTME: Assembles apple-messages-mcp: loads Config, builds the imsg client, access, outbox, contacts and sleep
// watcher, then mounts the kit app (DCR OAuth, /mcp, /health), the approval page and /health/messages.
import express from 'express';
import type { Express, Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createApp as createKitApp, createAuditLog, createAuth } from 'mcp-server-kit';
import type { Auth } from 'mcp-server-kit';
import { allowlistHash, createAccess } from './access.js';
import { pairingRoutes } from './pairing.js';
import type { Reader } from './access.js';
import { approvalsRouter } from './approvals.js';
import { configWarnings, IMSG_PINNED_VERSION, loadConfig } from './config.js';
import type { Config } from './config.js';
import { contactLabels, openContacts } from './contacts.js';
import { monitorUpgrades } from './upgrades.js';
import { createImsg, scheduleWith, spawnImsg } from './imsg.js';
import type { Imsg, ImsgStatus, Spawn } from './imsg.js';
import { createOutbox } from './outbox.js';
import { SearchApprovals } from './search-approvals.js';
import { SavedGrants } from './saved-grants.js';
import { registerMessagesTools } from './tools/index.js';
import { watchSleep } from './wake.js';
import type { Wake } from './wake.js';
import pkg from '../package.json' with { type: 'json' };

export interface Built {
  app: Express;
  auth: Auth;
  imsg: Imsg;
  wake: Wake;
  config: Config;
  shutdown: () => void;
}

/** Bytes for one message's attachments at the cap, base64-encoded (4/3), plus 1 MB for text and JSON framing. */
export function mcpBodyLimit(attachmentMaxBytes: number): number {
  return Math.ceil((attachmentMaxBytes * 4) / 3) + 1024 * 1024;
}

async function folderReadable(path: string): Promise<boolean> {
  try {
    await readdir(path);
    return true;
  } catch {
    return false;
  }
}

function bearerMatches(req: Request, expected: string | undefined): boolean {
  if (!expected) return false;
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * `overrides` is the test seam: a pre-parsed config, a fake imsg spawn, a fixed clock and a health token
 * source. Production passes nothing and everything comes from process.env.
 */
export async function createApp(overrides: {
  config?: Config;
  spawn?: Spawn;
  now?: () => Date;
  healthToken?: () => string | undefined;
} = {}): Promise<Built> {
  const config = overrides.config ?? loadConfig(process.env);
  const now = overrides.now ?? (() => new Date());
  const healthToken = overrides.healthToken ?? (() => process.env.HEALTH_TOKEN?.trim() || undefined);
  const tempRoot = tmpdir();

  const imsg = createImsg({
    schedule: overrides.spawn || config.send.mode === 'off' || !config.send.sendLater ? undefined : scheduleWith(config.imsgBin),
    spawn: overrides.spawn ?? spawnImsg(config.imsgBin, config.imsgContactsSource),
    send: config.send,
  });
  const audit = createAuditLog({ logDir: config.logDir, suppressWrites: () => config.testMode });
  const registry = new SavedGrants(join(dirname(config.tokenStorePath), 'chat-access.sqlite'));
  const saved = config.access === 'ask' ? registry : undefined;
  const access = createAccess({ config: { ...config, baseUrl: config.approvalBaseUrl }, listAllChats: () => imsg.listAllChats(), saved, now });
  const searches = config.wideSearch === 'ask' ? new SearchApprovals(config.maxDays, imsg) : null;
  const outbox =
    config.send.mode === 'off'
      ? null
      : createOutbox({
          send: config.send,
          access,
          imsg,
          baseUrl: config.approvalBaseUrl,
          tempRoot,
          // Recipients, counts, mode and outcome only: the event type has no field that could carry text.
          audit: (event) => audit.logToolCall({ tool: 'send_dispatch', args: event, ok: event.outcome !== 'failed', duration_ms: 0 }),
        });
  const contacts = openContacts(config.addressBookDir);
  const wake = watchSleep({
    onWake: async () => {
      imsg.restart();
      await access.refresh();
    },
    now,
    startTimer: !config.testMode,
  });

  const auth = createAuth({
    baseUrl: config.baseUrl,
    displayName: 'apple-messages-mcp',
    tokenStorePath: config.tokenStorePath,
    approvalPassword: config.approvalPassword,
    approvalPrompt: 'Allow this client to read your iMessages (within the limits this server sets)?',
    dynamicClientRegistration: {},
    testMode: config.testMode,
    // The SDK rate limiter keys on client IP; under test every request shares 127.0.0.1.
    disableRateLimit: config.testMode,
  });

  function connections() {
    const registered = new Set(auth.listDynamicClients().map(c => c.client_id));
    return registry.connections().filter(r => registered.has(r.clientId));
  }
  function retire(id: string, next?: Reader, selected: Array<string> = []) {
    registry.retire(id, next, selected, () => {
      if (!auth.revokeDynamicClient(id).removed) throw new Error('Connection has already been disconnected.');
    });
    access.retireReader(id, next, selected);
    for (const search of searches?.list(now()) ?? []) if (search.reader.clientId === id) searches?.discard(search.id);
  }
  const pairs = pairingRoutes({
    auth, origin: new URL(config.baseUrl).origin, now, connections, retire,
    remember: reader => registry.remember(reader),
    grants: id => [
      ...(saved?.list() ?? []).filter(g => g.clientId === id).map(g => ({id: g.id, name: g.chatName})),
      ...access.grants(now()).filter(g => g.reader.clientId === id).map(g => ({id: g.id, name: g.chatName, until: g.expiresAt})),
    ],
  });
  const resolveLabels = (labels: Array<string>) => contactLabels(config.addressBookDir, labels);
  const upgrades = monitorUpgrades(overrides.spawn || config.testMode ? undefined : config.imsgBin);
  const registerTools = registerMessagesTools({ upgradeNotice: upgrades.notice, resolveLabels, config, imsg, access, searches, outbox, contacts, wake, audit, now, tempRoot });
  const kitApp = createKitApp({
    name: 'apple-messages-mcp',
    version: pkg.version,
    auth: { ...auth, routes: express.Router().use(pairs, auth.routes) },
    get healthToken() {
      return healthToken();
    },
    healthProbe: async () => {
      await imsg.status();
    },
    registerTools(server, caller) {
      if (caller?.clientId) registry.remember(caller, now());
      registerTools(server, caller);
    },
    testMode: config.testMode,
  });

  // The kit parses JSON with Express's 100 KB default, too small for send_message attachments. When sending is
  // on, an outer app parses /mcp bodies first with room for one message's attachments at the size cap; the kit's
  // parser then sees the body already parsed and skips. See docs/design/kit-workarounds.md.
  const app = express();
  if (config.send.mode !== 'off') app.post('/mcp', express.json({ limit: mcpBodyLimit(config.attachmentMaxBytes) }));
  app.use(kitApp);

  // Behind a tunnel on loopback: trust that one hop so req.ip is the real client for rate limits.
  app.set('trust proxy', 'loopback');
  kitApp.set('trust proxy', 'loopback');

  app.use('/approvals', approvalsRouter({
    access, searches, outbox, saved, config, now,
    upgradeNotice: upgrades.notice,
    contactLabels: resolveLabels,
    connections, disconnect: id => retire(id),
  }));

  app.get('/health/messages', async (req: Request, res: Response) => {
    const expected = healthToken();
    if (!expected) {
      res.status(404).end();
      return;
    }
    if (!bearerMatches(req, expected)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const status = await imsg.status().catch(() => null);
    const sleep = wake.lastSleep();
    res.json({
      imsg_version: status?.version ?? null,
      messages_db: status?.databaseReady ?? false,
      attachments: await folderReadable(config.attachmentsRoot),
      contacts: contacts.readable(),
      last_sleep: sleep ? { from: sleep.from.toISOString(), to: sleep.to.toISOString() } : null,
    });
  });

  upgrades.start(await logStartup(config, imsg, access, contacts.readable()));

  return {
    app,
    auth,
    imsg,
    wake,
    config,
    shutdown: () => {
      upgrades.stop();
      wake.stop();
      imsg.close();
      registry.close();
    },
  };
}

/** Logs settings warnings, the imsg version against the pin, allowlist problems and folder readability. Never throws. */
async function logStartup(
  config: Config,
  imsg: Imsg,
  access: ReturnType<typeof createAccess>,
  contactsReadable: boolean,
): Promise<ImsgStatus | undefined> {
  let status: ImsgStatus | undefined;
  const log = config.testMode ? () => {} : (line: string) => console.log(line);
  for (const w of configWarnings(config)) log(`[config] warning: ${w}`);
  log(`[config] access=${config.access} wide_search=${config.wideSearch} feedback=${config.feedback} send=${config.send.mode} attachments=${config.attachments} allowlist sha256=${allowlistHash(config.allowlistText)}`);
  try {
    status = await imsg.status();
    if (status.version !== IMSG_PINNED_VERSION) log(`[imsg] warning: running ${status.version}, tested with ${IMSG_PINNED_VERSION}`);
    else log(`[imsg] version ${status.version}`);
    log(`[imsg] Messages database ${status.databaseReady ? 'readable' : 'NOT readable: grant Full Disk Access for ~/Library/Messages'}`);
    const resolution = await access.refresh();
    for (const p of resolution.problems) log(`[allowlist] "${p.raw}" matches ${p.matches} chats`);
    log(`[allowlist] ${resolution.guids.size} chats allowed`);
  } catch (error) {
    log(`[imsg] not available at startup: ${error instanceof Error ? error.message : String(error)}`);
  }
  log(`[attachments] folder ${(await folderReadable(config.attachmentsRoot)) ? 'readable' : 'NOT readable'}`);
  log(`[contacts] AddressBook ${contactsReadable ? 'readable' : 'NOT readable'}`);
  return status;
}

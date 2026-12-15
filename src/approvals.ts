// ABOUTME: The owner can review chat access, one-time searches and outgoing drafts at /approvals.
// The HTTP layer checks sign-in and CSRF while the underlying stores enforce each decision.
import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chatLabel } from './access.js';
import type { Access, Reader } from './access.js';
import type { UpgradeNotice } from './upgrades.js';
import type { Config } from './config.js';
import type { Connection, SavedGrants } from './saved-grants.js';
import type { Chat } from './types.js';
import { escapeHtml, page, time } from './approval-page.js';
import type { Outbox, DraftState } from './outbox.js';
import type { SearchApprovals } from './search-approvals.js';

const COOKIE = 'messages_approvals';
const SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const IMAGE_PREVIEW = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

const indexLink = '<a href="/approvals">All approvals</a>';

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function formBody(req: Request): Record<string, unknown> {
  // SAFETY: Express urlencoded/json middleware parses form posts into a plain object; non-objects collapse to {}.
  return req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function stateLabel(s: DraftState): string {
  switch (s.status) {
    case 'pending':
      return 'Waiting for approval';
    case 'sending':
      return 'Sending…';
    case 'sent':
      if (s.scheduledFor) return `Scheduled for ${s.scheduledFor}`;
      return `Sent at ${s.at.toISOString()}`;
    case 'failed':
      return `Failed: ${s.error}`;
    case 'uncertain':
      return 'May or may not have been sent. Check Messages before sending again.';
    case 'discarded':
      return 'Discarded';
    case 'expired':
      return 'Expired';
  }
}

export function approvalsRouter(deps: {
  upgradeNotice: () => UpgradeNotice | undefined;
  access: Access;
  searches: SearchApprovals | null;
  /** null when MESSAGES_SEND=off: draft routes answer 404. */
  outbox: Outbox | null;
  saved?: SavedGrants;
  contactLabels?: (labels: Array<string>) => Map<string, string>;
  config: Pick<Config, 'historyApprovalDays' | 'approvalPassword' | 'approvalBaseUrl' | 'approvalHours' | 'access' | 'maxDays' | 'attachments'>;
  connections: () => Array<Connection>;
  disconnect: (id: string) => void;
  /** Random per process: a restart signs the user out, matching in-memory grants and drafts. */
  sessionSecret?: Buffer;
  now?: () => Date;
}): Router {
  const router = Router();
  const secret = deps.sessionSecret ?? randomBytes(32);
  const clock = deps.now ?? (() => new Date());
  const origin = new URL(deps.config.approvalBaseUrl).origin;
  const secure = origin.startsWith('https://');
  const hours = deps.config.approvalHours;
  const duration = `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const history = deps.config.maxDays ? `Last ${deps.config.maxDays} ${deps.config.maxDays === 1 ? 'day' : 'days'}` : 'Full history';
  const attachmentScope = { none: 'Hidden', metadata: 'File details only', contents: 'File details and contents' }[deps.config.attachments];
  const attempts = new Map<string, { count: number; resetAt: number }>();

  const sign = (value: string) => createHmac('sha256', secret).update(value).digest('base64url');

  function session(req: Request): { nonce: string; csrf: string } | null {
    const raw = readCookie(req, COOKIE);
    const [exp, nonce, mac] = raw?.split('.') ?? [];
    if (!exp || !nonce || !mac || !constantTimeEqual(mac, sign(`${exp}.${nonce}`))) return null;
    if (Number(exp) <= clock().getTime()) return null;
    return { nonce, csrf: sign(`csrf.${nonce}`) };
  }

  function csrfField(req: Request): string {
    const s = session(req);
    return s ? `<input type="hidden" name="csrf" value="${s.csrf}">` : '';
  }

  function button(req: Request, action: string, label: string, hidden: Record<string, string> = {}, style = '', context = ''): string {
    const extra = Object.entries(hidden)
      .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
      .join('');
    const name = context ? ` aria-label="${escapeHtml(`${label} ${context}`)}"` : '';
    return `<form method="post" action="${escapeHtml(action)}">${csrfField(req)}${extra}<button class="${style}"${name}>${escapeHtml(label)}</button></form>`;
  }

  function loginPage(next: string, error?: string): string {
    return page(
      'Sign in',
      `<h1>Sign in to manage access</h1>
<form class="fields" method="post" action="/approvals/login"><input type="hidden" name="next" value="${escapeHtml(next)}">
<label for="password">Approval password</label><input id="password" name="password" type="password" autocomplete="current-password" required enterkeyhint="go"${error ? ' aria-describedby="login-error"' : ''}>
${error ? `<p id="login-error" class="error" role="alert">${escapeHtml(error)}</p>` : ''}<button class="primary">Sign in</button></form>`,
    );
  }

  function readDecision(req: Request, id: string): string {
    const path = `/approvals/r/${id}`;
    return `<form class="read-decision" method="post" action="${path}/allow">${csrfField(req)}
<fieldset><legend>Duration</legend><div class="durations">
<label><input type="radio" name="duration" value="temporary" checked> ${duration}</label>
<label><input type="radio" name="duration" value="always"> Until revoked</label></div></fieldset>
<div class="decisions"><button type="submit">Allow</button><button type="submit" formaction="${path}/deny">Deny</button></div></form>`;
  }

  router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    // Same-origin forms need their Origin for the CSRF check. Other sites receive no referrer.
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'");
    if (req.method !== 'POST') return next();
    // Same-origin check: browsers send Origin on POST; Sec-Fetch-Site backs it up.
    const o = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if ((o && o !== origin) || (site && site !== 'same-origin' && site !== 'none')) {
      res.status(403).send(page('Forbidden', '<p>Cross-site request refused.</p>'));
      return;
    }
    next();
  });

  router.post('/login', (req, res) => {
    const ip = req.ip ?? '?';
    const now = clock().getTime();
    const entry = attempts.get(ip);
    const record = entry && entry.resetAt > now ? entry : { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    const body = formBody(req);
    const next = typeof body.next === 'string' && /^\/approvals(\/[A-Za-z0-9_\-/]*)?$/.test(body.next) ? body.next : '/approvals';
    if (record.count >= LOGIN_MAX_ATTEMPTS) {
      res.status(429).send(loginPage(next, 'Too many attempts. Try again in a few minutes.'));
      return;
    }
    if (!constantTimeEqual(typeof body.password === 'string' ? body.password : '', deps.config.approvalPassword)) {
      record.count++;
      attempts.set(ip, record);
      res.status(401).send(loginPage(next, 'Incorrect password.'));
      return;
    }
    attempts.delete(ip);
    const exp = String(now + SESSION_MS);
    const nonce = randomBytes(16).toString('base64url');
    const cookie = `${COOKIE}=${exp}.${nonce}.${sign(`${exp}.${nonce}`)}; Path=/approvals; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', cookie);
    res.redirect(303, next);
  });

  // Everything below needs a session; POSTs also need the session's CSRF token.
  router.use((req: Request, res: Response, next: NextFunction) => {
    const s = session(req);
    if (!s) {
      if (req.method === 'GET') res.status(401).send(loginPage(req.originalUrl.split('?')[0]));
      else res.status(401).send(loginPage('/approvals', 'Your session ended. Sign in again.'));
      return;
    }
    if (req.method === 'POST') {
      const csrf = formBody(req).csrf;
      const token = typeof csrf === 'string' ? csrf : '';
      if (!constantTimeEqual(token, s.csrf)) {
        res.status(403).send(page('Forbidden', '<p>Missing or invalid form token. Reload the page and try again.</p>'));
        return;
      }
    }
    next();
  });

  router.post('/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/approvals; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
    res.redirect(303, '/approvals');
  });

  router.get('/', async (req, res) => {
    // Keep revocation available even when imsg is offline.
    await deps.access.refresh().catch(() => undefined);
    const upgrade = deps.upgradeNotice();
    const labels = deps.access.ownerLabels();
    const now = clock();
    const requests = deps.access.pendingRequests(now);
    const searches = deps.searches?.list(now) ?? [];
    const grants = deps.access.grants(now);
    const saved = deps.saved?.list() ?? [];
    const configured = deps.access.configuredChats();
    const readers = deps.connections();
    const drafts = deps.outbox?.pending(now) ?? [];
    const requestsHtml = requests.length
      ? requests
          .map((r) => `<div class="record"><div><a href="/approvals/r/${r.id}"><strong><bdi>${escapeHtml(r.chatName)}</bdi></strong></a><div class="muted">Read request · ${escapeHtml(r.requestedBy ?? r.clientId)}</div></div>${time(r.createdAt)}</div>`)
          .join('')
      : '';
    const current = (g: { guid: Chat['guid']; chatName: string }) => labels.get(g.guid) ?? g.chatName;
    const names = deps.contactLabels?.([...grants, ...saved].flatMap(g => [g.chatName, current(g)]).concat(configured.map(chatLabel)));
    const display = (label: string) => names?.get(label) ?? label;
    const heading = (g: { guid: Chat['guid']; chatName: string }) => {
      const title = display(current(g));
      const original = display(g.chatName);
      return `<strong><bdi>${escapeHtml(title)}</bdi></strong>` +
        (original === title ? '' : `<div class="muted">Approved as <bdi>${escapeHtml(original)}</bdi></div>`);
    };
    const grantsHtml = grants.map((g) =>
      `<div class="record"><div>${heading(g)}<div class="status">${escapeHtml(connectionLabel(g.reader, readers))} · Until ${time(g.expiresAt)}</div></div>
<div>${button(req, `/approvals/r/${g.id}/always`, 'Always allow', {}, '', display(current(g)))} ${button(req, '/approvals/grants/remove', 'Revoke', { id: g.id }, 'quiet', display(current(g)))}</div></div>`,
    ).join('') + saved.map((g) =>
      `<div class="record"><div>${heading(g)}<div class="status">${escapeHtml(connectionLabel(g, readers))} · Always allowed</div></div>
${button(req, '/approvals/grants/remove', 'Revoke', { id: g.id }, 'quiet', display(current(g)))}</div>`,
    ).join('');
    const draftsHtml = deps.outbox
      ? `<h2>Messages waiting to send</h2>${
          drafts.length
            ? drafts.map((d) => `<section><a href="/approvals/d/${d.draft.id}">To ${escapeHtml(d.recipientLabel)}</a><div class="muted">Expires ${d.draft.expiresAt.toISOString()}</div></section>`).join('')
            : '<p class="muted">None.</p>'
        }`
      : '';
    res.send(
      page(
        'Approvals',
        `<h1>Message access</h1>
${upgrade ? `<section><h2>New imsg methods to review</h2><p>Installed imsg ${escapeHtml(upgrade.installed_version)} includes methods this server does not expose.</p><code>${escapeHtml(upgrade.unreviewed_methods.join(', '))}</code></section>` : ''}
<h2>Requests</h2>${requestsHtml}
${searches.map((s) => `<div class="record"><div><a href="/approvals/s/${s.id}"><strong>${escapeHtml(s.query)}</strong></a><div class="muted">One-time search · ${s.approved ? 'Awaiting collection' : 'Awaiting approval'}</div></div></div>`).join('')}
${deps.access.historyRequests(now).map(r => `<div class="record"><a href="/approvals/h/${r.id}">${escapeHtml(r.chatName)} · ${r.approved ? 'Manage older message access' : 'Review older message access'}</a></div>`).join('')}
${!deps.access.historyRequests(now).length && !requests.length && !searches.length ? '<p class="muted">No pending requests.</p>' : ''}
<div class="section-head"><h2>Allowed chats</h2>${deps.saved ? '<a href="/approvals/chats">Add a chat</a>' : ''}</div>
${deps.config.access === 'all' ? (deps.config.historyApprovalDays ? `<p>All chats · Last ${deps.config.historyApprovalDays} days. Older messages require approval.</p>` : '<p>Server settings allow every connection to read every chat.</p>') : ''}
${grantsHtml || (deps.saved && !configured.length ? '<p class="muted">No chats allowed yet.</p>' : '')}
${configured.length ? `<details><summary>Allowed in server settings (${configured.length})</summary><p>These chats are shared with every connection through MESSAGES_ALLOWLIST.</p><ul>${configured.map((c) => `<li>${escapeHtml(display(chatLabel(c)))}</li>`).join('')}</ul></details>` : ''}
${draftsHtml}<p><a href="/approvals/connections">Manage connections</a></p>`, button(req, '/approvals/logout', 'Sign out', {}, 'quiet'),
      ),
    );
  });

  router.get('/connections', (req, res) => {
    const readers = deps.connections();
    const rows = readers.map(r => `<div class="record"><div><strong>${escapeHtml(connectionLabel(r, readers))}</strong>
<div class="muted">${r.lastUsed ? 'Last used ' + time(new Date(r.lastUsed)) : 'Last used time unavailable'}</div></div>
${button(req, '/approvals/connections/disconnect', 'Disconnect', { clientId: r.clientId }, '', r.clientName)}</div>`).join('');
    res.send(page('Manage connections', `<h1>Manage connections</h1>${rows ? '<p>Disconnecting removes this connection and its chat grants.</p>' + rows : '<p>No paired clients.</p>'}`, indexLink));
  });
  router.post('/connections/disconnect', (req, res) => {
    const clientId = formBody(req).clientId;
    const reader = deps.connections().find(r => r.clientId === clientId);
    if (!reader) { res.sendStatus(404); return; }
    deps.disconnect(reader.clientId);
    res.redirect(303, '/approvals/connections');
  });

  router.get('/r/:id', (req, res) => {
    const request = deps.access.getRequest(req.params.id, clock());
    if (!request) {
      res.status(404).send(page('Not found', '<p>This request has expired or was already handled.</p><p><a href="/approvals">All approvals</a></p>'));
      return;
    }
    res.send(
      page(
        'Read request',
        `<h1><bdi>${escapeHtml(request.chatName)}</bdi></h1>
<p class="lede"><bdi>${escapeHtml(request.requestedBy ?? request.clientId)}</bdi> wants to read this chat.</p>
<dl class="facts"><div><dt>Chat</dt><dd>${escapeHtml(chatDescription(request.chat))}</dd></div>
<div><dt>History</dt><dd>${history}</dd></div><div><dt>Attachments</dt><dd>${attachmentScope}</dd></div></dl>
${connectionDetails(request.clientId)}
${readDecision(req, request.id)}`, indexLink,
      ),
    );
  });

  router.post('/r/:id/allow', (req, res) => {
    const duration = formBody(req).duration;
    if (duration === 'always') { approveAlways(req, res); return; }
    if (duration !== undefined && duration !== 'temporary') { res.sendStatus(400); return; }
    const grant = deps.access.approveRequest(req.params.id, clock());
    if (!grant) {
      res.status(404).send(page('Not found', '<p>This request has expired or was already handled.</p>'));
      return;
    }
    res.send(page('Chat access granted', `<h1>Chat access granted</h1><p>${escapeHtml(grant.reader.clientName ?? grant.reader.clientId)} can read ${escapeHtml(grant.chatName)} until ${time(grant.expiresAt)}.</p>`, indexLink));
  });

  router.post('/r/:id/deny', (req, res) => {
    deps.access.denyRequest(req.params.id);
    res.redirect(303, '/approvals');
  });

  function approveAlways(req: Request, res: Response): void {
    if (!deps.access.alwaysAllowRequest(String(req.params.id), clock())) {
      res.status(404).send(page('Request unavailable', '<p>This request has expired or was already handled.</p><p><a href="/approvals">All approvals</a></p>'));
      return;
    }
    res.redirect(303, '/approvals');
  }
  router.post('/r/:id/always', approveAlways);

  router.post('/grants/remove', (req, res) => {
    const rawId = formBody(req).id;
    const id = typeof rawId === 'string' ? rawId : '';
    if (id) deps.access.revokeGrant(id);
    res.redirect(303, '/approvals');
  });

  // Only the owner can search for chat names and choose a connection in advance of a read request.
  function connectionLabel(reader: { clientId: string; clientName?: string | null }, readers: Array<Reader>): string {
    if (!reader.clientName) return reader.clientId;
    return readers.some((r) => r.clientId !== reader.clientId && r.clientName === reader.clientName)
      ? `${reader.clientName} · ${reader.clientId.slice(-8)}` : reader.clientName;
  }

  function connectionDetails(id: string): string {
    return `<details><summary>Connection details</summary><p class="muted">Apps using this connection share its access.</p><code>${escapeHtml(id)}</code></details>`;
  }

  function chatDescription(chat: Chat): string {
    const handles = chat.participants.map((h) => h.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '+1 ($1) $2-$3'));
    return [chat.guid.split(';')[0], ...handles].filter(Boolean).join(' · ');
  }

  function chatPicker(req: Request, readers: Array<Reader>, query = '', selected?: Reader, chats?: Array<Chat>): string {
    const options = readers.map((r) =>
      `<option value="${escapeHtml(r.clientId)}"${r.clientId === selected?.clientId ? ' selected' : ''}>${escapeHtml(connectionLabel(r, readers))}</option>`,
    ).join('');
    const searchForm = `<form class="fields" method="post" action="/approvals/chats/find">${csrfField(req)}
${readers.length === 1 ? `<p>Allow <strong>${escapeHtml(connectionLabel(readers[0], readers))}</strong> to read a chat.</p><input type="hidden" name="clientId" value="${escapeHtml(readers[0].clientId)}">` : `<label for="connection">Connection</label><select id="connection" name="clientId" required>${options}</select>`}
<label for="query">Chat name, phone number, or email</label><input id="query" name="query" type="search" value="${escapeHtml(query)}" maxlength="160" enterkeyhint="search" required>
<button class="primary">Find chats</button></form>`;
    const temporary = new Map(deps.access.grants(clock()).filter(g => g.reader.clientId === selected?.clientId).map(g => [g.guid, g]));
    function grantActions(reader: Reader, chat: Chat): string {
      if (deps.saved?.has(reader.clientId, chat.guid)) return 'Always allowed';
      const fields = { clientId: reader.clientId, guid: chat.guid };
      const active = temporary.get(chat.guid);
      const limited = active ? `Allowed until ${time(active.expiresAt)}` :
        button(req, '/approvals/chats/add', `Allow for ${duration}`, { ...fields, duration: 'temporary' }, '', chatLabel(chat));
      const always = button(req, '/approvals/chats/add', 'Always allow', { ...fields, duration: 'always' }, '', chatLabel(chat));
      return `<div class="grant-actions">${limited} ${always}</div>`;
    }
    const matches = selected && chats ? `<h2>Matching chats</h2>${chats.length ? chats.slice(0, 20).map((c) =>
      `<div class="record"><div><strong><bdi>${escapeHtml(chatLabel(c))}</bdi></strong><div class="muted">${escapeHtml(chatDescription(c))}</div>
${c.isGroup ? `<details><summary>Chat ID</summary><code>${escapeHtml(c.guid)}</code></details>` : ''}</div>
${grantActions(selected, c)}</div>`,
    ).join('') : `<p>No chats found for “${escapeHtml(query)}”. Try another name or number.</p>`}${chats.length > 20 ? '<p>Showing the first 20. Narrow your search to see more.</p>' : ''}` : '';
    const scope = selected && chats?.length ? `<p><bdi>${escapeHtml(connectionLabel(selected, readers))}</bdi> will be able to read the chat you choose.</p><dl class="facts"><div><dt>History</dt><dd>${history}</dd></div><div><dt>Attachments</dt><dd>${attachmentScope}</dd></div></dl>${connectionDetails(selected.clientId)}` : '';
    return page('Add a chat', `<h1>Add a chat</h1>${readers.length ? searchForm + scope + matches : '<p>Connect an MCP client and let it load the tool list. Its connection will appear here.</p>'}`, indexLink);
  }

  router.use('/chats', (_req, res, next) => {
    if (!deps.saved) { res.sendStatus(404); return; }
    next();
  });
  router.get('/chats', (req, res) => { res.send(chatPicker(req, deps.connections())); });
  router.post('/chats/find', async (req, res) => {
    const body = formBody(req);
    const readers = deps.connections();
    const reader = readers.find((r) => r.clientId === body.clientId);
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!reader || !query || query.length > 160) { res.sendStatus(400); return; }
    try {
      const chats = await deps.access.findOwnerChats(query, deps.contactLabels);
      res.send(chatPicker(req, readers, query, reader, chats));
    } catch {
      res.status(503).send(page('Chats unavailable', '<p>Messages could not load the chat list.</p><p><a href="/approvals/chats">Try again</a></p>'));
    }
  });
  router.post('/chats/add', async (req, res, next) => {
    const body = formBody(req);
    const reader = deps.connections().find((r) => r.clientId === body.clientId);
    if (!reader || typeof body.guid !== 'string') { res.sendStatus(400); return; }
    const duration = body.duration === undefined ? 'always' : body.duration;
    if (duration !== 'temporary' && duration !== 'always') { res.sendStatus(400); return; }
    try {
      if (!(await deps.access.allowOwnerSelection(body.guid, reader, duration))) { res.sendStatus(404); return; }
      res.redirect(303, '/approvals');
    } catch (error) { next(error); }
  });

  router.get('/h/:id', (req,res) => {
    const r = deps.access.historyRequests(clock()).find(item => item.id === req.params.id);
    if (!r) { res.status(404).send(page('Unavailable','<p>This history request has expired or was removed.</p>')); return; }
    const client = deps.connections().find(c => c.clientId === r.clientId);
    const path = '/approvals/h/'+r.id;
    res.send(page('Older message access', `<h1>${escapeHtml(r.chatName)}</h1>
<p>${escapeHtml(client?.clientName ?? r.clientId)} requests older messages and available attachments.</p>
<h2>Messages sent between</h2><p>${time(r.start)} and ${time(r.end)}</p>
${r.approved ? '<p>Permission expires '+time(r.expires)+'</p>' : `<form method="post" action="${path}">${csrfField(req)}
<label for="hours">Permission expires after</label><select id="hours" name="hours"><option value="24">24 hours</option><option value="168">7 days</option></select>
<button type="submit">Allow access</button></form>`}
${button(req,path+'/deny',r.approved ? 'Revoke access' : 'Deny')}`,indexLink));
  });
  router.post('/h/:id', (req,res) => {
    const hours = formBody(req).hours;
    if (hours !== '24' && hours !== '168') { res.sendStatus(400); return; }
    if (!deps.access.decideHistory(req.params.id,clock(),hours === '24' ? 24 : 168)) { res.sendStatus(404); return; }
    res.redirect(303,'/approvals/h/'+req.params.id);
  });
  router.post('/h/:id/deny', (req,res) => {
    deps.access.decideHistory(req.params.id,clock(),null);
    res.redirect(303,'/approvals');
  });

  router.get('/s/:id', (req, res) => {
    const search = deps.searches?.get(req.params.id, clock());
    if (!search) {
      res.status(404).send(page('Search unavailable', '<p>This search request is unavailable.</p>'));
      return;
    }
    const title = search.approved ? 'Search approved' : 'Allow one search across all chats?';
    res.send(page(title, `<h1>${title}</h1><pre>${escapeHtml(search.query)}</pre>
<p>Share up to ${search.limit} matching messages with ${escapeHtml(search.reader.clientName ?? search.reader.clientId)}.
The app can collect them once. Opening a conversation or attachment takes its own permission.</p>
<dl class="facts"><div><dt>From</dt><dd>${time(search.start)}</dd></div><div><dt>Through</dt><dd>${time(search.end)}</dd></div><div><dt>Expires</dt><dd>${time(search.expiresAt)}</dd></div></dl>
${connectionDetails(search.reader.clientId)}<div class="decisions">
${search.approved ? '' : button(req, `/approvals/s/${search.id}/allow`, 'Allow this search once')}
${button(req, `/approvals/s/${search.id}/deny`, search.approved ? 'Revoke' : 'Deny')}</div>`, indexLink));
  });

  router.post('/s/:id/allow', (req, res) => {
    if (!deps.searches?.approve(req.params.id, clock())) {
      res.status(404).send(page('Search unavailable', '<p>This search request is unavailable.</p>'));
      return;
    }
    res.redirect(303, `/approvals/s/${req.params.id}`);
  });

  router.post('/s/:id/deny', (req, res) => {
    deps.searches?.discard(req.params.id);
    res.redirect(303, '/approvals');
  });

  // ---- Drafts -----------------------------------------------------------------------------------

  router.use('/d', (_req, res, next) => {
    if (!deps.outbox) {
      res.status(404).send(page('Not found', '<p>Sending is turned off on this server.</p>'));
      return;
    }
    next();
  });

  router.get('/d/:id', (req, res) => {
    const outbox = deps.outbox;
    if (!outbox) { res.sendStatus(404); return; }
    const v = outbox.get(req.params.id, clock());
    if (!v) {
      res.status(404).send(page('Not found', '<p>No such message.</p>'));
      return;
    }
    const { draft, state } = v;
    const files = draft.files
      .map((f, n) => {
        const ext = f.filename.split('.').pop()?.toLowerCase() ?? '';
        const href = `/approvals/d/${draft.id}/file/${n}`;
        const preview = IMAGE_PREVIEW.has(ext) ? `<img src="${href}" alt="">` : '';
        return `<section>${preview}<a href="${href}">${escapeHtml(f.filename)}</a> <span class="muted">${f.bytes.length} bytes</span></section>`;
      });
    const delivery = draft.delivery;
    const format = (t: string, ranges?: Array<{start: number; length: number; styles: Array<string>}>) =>
      `<pre>${escapeHtml(t)}</pre>` + (ranges ?? []).map(r =>
        `<div>${escapeHtml(r.styles.join(', '))} · <bdi>${escapeHtml(t.slice(r.start, r.start + r.length))}</bdi> (${r.start}–${r.start+r.length})</div>`).join('');
    let preview = (draft.text ? format(draft.text) : '') + files.join('');
    if (delivery?.kind === 'multipart') {
      preview = '<h2>One multipart message</h2>' + delivery.parts.map(part =>
        'text' in part ? format(part.text, part.text_formatting) : files[part.attachment]).join('');
    } else if (delivery?.kind === 'balloon') {
      preview = '<h2>App balloon</h2>' + Object.entries(delivery).map(([key,value]) =>
        `<div>${escapeHtml(key)} · <bdi>${escapeHtml(value)}</bdi></div>`).join('');
    } else if (delivery) {
      preview = (delivery.kind === 'scheduled' ? `<h2>Schedule for ${escapeHtml(delivery.send_at)}</h2>` : '') +
        format(draft.text ?? '', delivery.text_formatting);
    }
    const recipients = draft.target.kind === 'chat' ? draft.target.chat.participants.join(', ') : draft.target.handle;
    const actions =
      state.status === 'pending'
        ? `${button(req, `/approvals/d/${draft.id}/send`, delivery?.kind === 'scheduled' ? 'Schedule' : 'Send')}${button(req, `/approvals/d/${draft.id}/discard`, 'Discard')}`
        : `<p><strong>${escapeHtml(stateLabel(state))}</strong></p>`;
    res.send(
      page(
        'Message to send',
        `<h1>Send this message?</h1><section><div>To <strong>${escapeHtml(v.recipientLabel)}</strong></div>
<div class="muted">${escapeHtml(recipients)}</div></section>${preview}
<div class="muted">Expires ${draft.expiresAt.toISOString()}${draft.requestedBy ? ` · requested by ${escapeHtml(draft.requestedBy)}` : ''}</div>
${actions}<p><a href="/approvals">All approvals</a></p>`,
      ),
    );
  });

  router.get('/d/:id/file/:n', (req, res) => {
    const outbox = deps.outbox;
    if (!outbox) { res.sendStatus(404); return; }
    const v = outbox.get(req.params.id, clock());
    const file = v?.draft.files[Number(req.params.n)];
    if (!file) {
      res.status(404).end();
      return;
    }
    const ext = file.filename.split('.').pop()?.toLowerCase() ?? '';
    const type = IMAGE_PREVIEW.has(ext) ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'application/octet-stream';
    res.setHeader('Content-Type', type);
    if (type === 'application/octet-stream') res.setHeader('Content-Disposition', 'attachment');
    res.send(Buffer.from(file.bytes));
  });

  router.post('/d/:id/send', async (req, res) => {
    const outbox = deps.outbox;
    if (!outbox) { res.sendStatus(404); return; }
    const result = await outbox.approve(req.params.id, clock());
    if (!result) {
      res.status(404).send(page('Not found', '<p>No such message.</p>'));
      return;
    }
    const text = result.status === 'rate_limited' ? `Hourly send limit reached. Try again after ${result.retryAfter.toISOString()}.` : stateLabel(result);
    res.send(page('Send', `<p>${escapeHtml(text)}</p><p><a href="/approvals/d/${req.params.id}">Back to the message</a> · <a href="/approvals">All approvals</a></p>`));
  });

  router.post('/d/:id/discard', (req, res) => {
    const outbox = deps.outbox;
    if (!outbox) { res.sendStatus(404); return; }
    outbox.discard(req.params.id, clock());
    res.redirect(303, '/approvals');
  });

  return router;
}

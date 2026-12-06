// ABOUTME: Lets the owner resolve same-name pairings after the OAuth kit validates the password and callback.
// A short-lived form holds the validated callback server-side until the owner keeps or replaces a connection.
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import type { Auth } from 'mcp-server-kit';
import type { Reader } from './access.js';
import type { Connection } from './saved-grants.js';
import { escapeHtml, page, time } from './approval-page.js';

interface ReadGrant { id: string; name: string; until?: Date }
interface Pairing {
  reader: Reader;
  callback: string;
  expires: number;
  choices: Map<string, Array<ReadGrant>>;
}

function formBody(req: { body?: unknown }): Record<string, unknown> {
  // SAFETY: Express urlencoded/json middleware parses form posts into a plain object; non-objects collapse to {}.
  return req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
}

export function pairingRoutes(deps: {
  auth: Auth; origin: string; now: () => Date;
  connections: () => Array<Connection>;
  remember: (reader: Reader) => void;
  grants: (id: string) => Array<ReadGrant>;
  retire: (id: string, next: Reader, selected: Array<string>) => void;
}): Router {
  const router = Router();
  const pending = new Map<string, Pairing>();
  const prune = () => {
    for (const [key, p] of pending) if (p.expires <= deps.now().getTime()) pending.delete(key);
  };
  router.post('/authorize', (req, res, next) => {
    // All validation, password failures and OAuth errors remain the kit's responsibility.
    const redirect = res.redirect.bind(res);
    // SAFETY: Express's res.redirect has overloaded signatures; this wrapper intercepts only string-URL redirects.
    res.redirect = ((first: number | string, second?: string) => {
      if (typeof first === 'number') return redirect(first, second ?? '/');
      const body = formBody(req);
      const url = new URL(first, deps.origin);
      const client = deps.auth.listDynamicClients().find(c => c.client_id === body.client_id);
      if (!client || url.searchParams.has('error') || !url.searchParams.has('code')) return redirect(first);
      const clientName = client.client_name?.trim();
      const reader = { clientId: client.client_id, clientName };
      const known = deps.connections();
      const matches = known.filter(r => clientName && r.clientName === clientName && r.clientId !== reader.clientId);
      if (!clientName || !matches.length || known.some(r => r.clientId === reader.clientId)) {
        deps.remember(reader);
        return redirect(first);
      }
      prune();
      if (pending.size >= 64) return res.status(429).send('Too many pending pairings. Try again later.');
      const ticket = randomBytes(32).toString('base64url');
      const choices = new Map(matches.map(r => [r.clientId, deps.grants(r.clientId)]));
      pending.set(ticket, { reader, callback: first, choices, expires: deps.now().getTime() + 5 * 60_000 });
      const ticketField = `<input type="hidden" name="ticket" value="${ticket}">`;
      const forms = matches.map(r => {
        const grants = choices.get(r.clientId) ?? [];
        const matchName = r.clientName ?? r.clientId;
        const checks = grants.map(g => `<label><input type="checkbox" name="carry" value="${escapeHtml(g.id)}"> ${escapeHtml(g.name)} · ${g.until ? 'Until ' + time(g.until) : 'Until revoked'}</label>`).join('');
        return `<section><strong>${escapeHtml(matchName)}${matches.length > 1 ? ' · ' + escapeHtml(r.clientId.slice(-8)) : ''}</strong>
<div class="muted">${r.lastUsed ? 'Last used ' + time(new Date(r.lastUsed)) : 'Last use unavailable'}</div>
<form method="post" class="fields" action="/pair">${ticketField}<input type="hidden" name="old" value="${escapeHtml(r.clientId)}">
${checks ? `<fieldset><legend>Chat access to carry over</legend>${checks}</fieldset><p>Unselected grants end when you replace this connection.</p>` : '<p>No individual chat grants.</p>'}
<button${grants.length ? '' : ' class="primary"'}>Replace connection</button></form></section>`;
      }).join('');
      res.set({'Cache-Control':'no-store','Referrer-Policy':'same-origin','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"});
      return res.status(200).send(page('Pair connection', `<h1>Pair ${escapeHtml(clientName)}</h1><p>An existing connection uses this name. Replacing it disconnects the old client.</p>${forms}
<form method="post" action="/pair">${ticketField}<button name="keep" value="both">Keep both</button></form>`));
    }) as typeof res.redirect;
    next();
  });
  router.post('/pair', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if ((req.headers.origin && req.headers.origin !== deps.origin) || req.headers['sec-fetch-site'] === 'cross-site') { res.sendStatus(403); return; }
    prune();
    const body = formBody(req);
    const key = typeof body.ticket === 'string' ? body.ticket : '';
    const p = key ? pending.get(key) : undefined;
    if (!p || !deps.auth.listDynamicClients().some(c => c.client_id === p.reader.clientId)) { res.status(410).send('Pairing expired. Connect again.'); return; }
    if (body.keep === 'both' && !body.old) deps.remember(p.reader);
    else {
      const old = typeof body.old === 'string' ? body.old : '';
      const shown = old ? p.choices.get(old) : undefined;
      const rawCarry = body.carry;
      const selected: Array<string> = Array.isArray(rawCarry)
        ? rawCarry.filter((item): item is string => typeof item === 'string')
        : typeof rawCarry === 'string'
          ? [rawCarry]
          : [];
      if (!shown || selected.some(id => !shown.some(g => g.id === id))) { res.sendStatus(400); return; }
      if (!deps.connections().some(r => r.clientId === old) || deps.grants(old).some(g => !shown.some(s => s.id === g.id))) {
        res.status(409).send('The connection or its grants changed. Connect again to review them.'); return;
      }
      deps.retire(old, p.reader, selected);
    }
    pending.delete(key);
    res.redirect(303, p.callback);
  });
  return router;
}

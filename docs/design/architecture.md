# apple-messages-mcp architecture

## Module map

| Module | Owns |
| --- | --- |
| `src/config.ts` | Reads env once into a typed `Config`. `SendConfig` is a union: `{mode:'off'} | {mode:'approve'|'allowlist'|'direct', perHour, draftMinutes}`. |
| `src/types.ts` | Domain types: `ChatGuid`, `Handle`, `Chat`, `Message`, `AttachmentMeta`, `AttachmentRef`, `Permit`, `SendTarget`. No imsg JSON shapes. |
| `src/upgrades.ts` | Watches the executable directory, debounces matching replacements and compares target path and file identity before a short-lived, send-disabled status probe. The startup status covers missed events. Retries transient replacement failures three times. Shutdown closes the watcher and cancels pending retries. |
| `src/imsg.ts` | One long-lived `imsg rpc` child, lazily (re)spawned on next call after exit; pending calls reject on exit. Private wire method map (read: `status`, `chats.list`, `messages.history`, `messages.search`, `messages.scheduled`, `icloud.status`; explicit account action: `icloud.sync`; send: `send`, `send.rich`, `send.multipart`, `send.balloon` only when send mode isn't off). Runtime method allowlist derived from `config.send`, checked before writing to stdin. Request id matching (out-of-order responses), error codes (-32002 db unavailable, -32001 may-have-sent → `uncertain`, -32004 poisoned → restart). Parses JSON into domain types. A `spawn`/transport seam for tests so a test can prove a rejected send never reaches stdin. `restart()` for wake. |
| `src/access.ts` | Resolves the allowlist, mints each `Permit`, enforces the age limit, and searches permitted history. Temporary grants are bound to a verified OAuth client ID and a chat GUID. Pending requests are deduplicated by that pair and capped at 20. The owner approves or revokes an individual grant by request ID. A gateway with one upstream client ID shares its chat grants across downstream agents. |
| `src/search-approvals.ts` | Holds up to 20 single-use searches in memory. Each request binds an opaque ID, OAuth client ID, literal query, date window and maximum result count. Claiming an approved request consumes it before imsg runs. Denial, expiry and restart discard it. |
| `src/saved-grants.ts` | In ask mode, persists authenticated connections observed by the kit and owner-approved reads in SQLite beside the OAuth token store. A unique pair of OAuth client ID and chat GUID grants read standing only. The other access modes ignore this store. |
| `src/outbox.ts` | Send-mode table as one pure exhaustive `decideDelivery(mode, standing)` → `send_now|draft`. Immutable `readonly` drafts (no update method; a different message is a new draft). Lifecycle only moves forward: `pending → sending → sent|failed|uncertain`, plus `discarded`, `expired` (derived from expiresAt at read time). `approve(id)` on a non-pending draft returns its current state (double click can't send twice). Hourly cap counted at dispatch, every mode and path. Attachments: base64 decoded + size-capped in tools/send.ts; outbox writes them to a private temp dir (0700), sends files first then text last for ordinary sends or stages every file before a single ordered multipart send, deletes temp files after send/discard. Never retries. Send audit (recipients, attachment count, mode, outcome; never text). Not constructed when send mode is off. |
| `src/approvals.ts` | The owner's approval pages at `/approvals`. Password sign-in issues a signed session cookie. Actions require a CSRF token and check the browser origin. The index links to chat requests, active grants, one-time searches and optional drafts. Each search at `/approvals/s/:id` shows its connection, query, dates and limit and can be denied or revoked until collection. All sender and client text is HTML-escaped. |
| `src/attachments.ts` | Resolve path, `realpath` must be inside `~/Library/Messages/Attachments` (root configurable for tests). Size cap. Convert: images → image content (HEIC/HEIF → JPEG with `sips`), text files → text, PDF → embedded resource (`application/pdf` blob), audio (voice memos: caf/m4a/amr) → audio content, video → poster frame JPEG (`qlmanage -t` or `sips` fallback; metadata + note if neither works). Over cap → metadata + note. |
| `src/contacts.ts` | Read-only `bun:sqlite` lookup across `~/Library/Application Support/AddressBook/**/AddressBook-v22.abcddb` (ZABCDRECORD names, ZABCDPHONENUMBER, ZABCDEMAILADDRESS). Open with `readonly: true`. Query by name/phone/email substring. Returns `{name, handles[]}`. |
| `src/wake.ts` | One-minute interval timer; if it fires >2 min late, record sleep (slept_at estimate, woke_at), log, call `imsg.restart()` and `access.refresh()`. `note(now)` returns the wake note for 10 minutes after waking. `lastSleep()` for `/health/messages`. Injected clock for tests. |
| `src/tools/define.ts` | `defineTool(server, deps, name, def, handler)`: the only place that builds tool results. Handler returns `{ data, audit: {chat_guid?, count?, filtered?, mode?, outcome?, recipients?, attachments?}, content? }`. defineTool builds content + structuredContent (kit `jsonResult` or custom content for image/audio/resource), appends the wake note, and writes the audit record with the kit's `logToolCall` from the named audit fields only (args are NOT logged verbatim; message text never reaches the log). |
| `src/tools/*.ts` | `messages.ts` registers chat and scheduled lists, history, ordinary search and optional one-time search tools. `attachments.ts` registers get_attachment with MESSAGES_ATTACHMENTS=contents. `contacts.ts` registers search_contacts. `feedback.ts` registers report_feedback with MESSAGES_FEEDBACK=on. `send.ts` registers send_message when sending is enabled. |
| `src/app.ts`, `src/server.ts` | Wiring on `mcp-server-kit`: `createAuth({baseUrl, displayName:'apple-messages-mcp', tokenStorePath, approvalPassword, dynamicClientRegistration: {}, testMode, disableRateLimit: testMode})` with no clientId; `createApp({name, version, auth, healthToken (live getter), healthProbe (imsg status), registerTools, testMode})`; mount `/approvals` router and `GET /health/messages` (same health bearer) reporting `{last_sleep, imsg_version}`. `trust proxy` loopback. Startup: log imsg version vs pinned `0.22.0` (warn on mismatch), log warnings for `MESSAGES_ACCESS=all` and `MESSAGES_SEND=direct`, log allowlist hash. `server.ts` uses `startServer` with `onShutdown: auth.saveTokens()`. |
| `scripts/list-chats.ts` | Admin CLI: lists every chat (guid, name, participants) through imsg directly, for picking allowlist entries. |

## Tool contracts

Read tools: `annotations: { readOnlyHint: true, openWorldHint: false }`.

- `report_feedback` (only when `MESSAGES_FEEDBACK=on`) appends product feedback to the instance’s feedback log and acknowledges a successful write. Tool-call audit records omit the report text.
- `get_access_info {}` returns the private management URL, access mode, reading policy and sending availability without querying contacts or creating a request. The same policy fields accompany every chat list. Access info also reports the imsg version and named capabilities derived from the intersection of `status.methods` and server policy. Edit history requires the history method and version 0.22 or newer. Send Later reports configuration only because it uses the CLI. Unknown methods stay inaccessible. If supported, the server reads `icloud.status` for progress.
- `sync_icloud {}` appears when the latest status advertises both iCloud methods. A call rechecks support and skips an active sync. Concurrent requests share one promise, with a one-minute cooldown after dispatch across all clients. No automatic sync. The owner page refreshes grant labels by GUID, preserves the approved label, and keeps revocation available if refresh fails. Names in the list use the private page’s contact resolver.
- `list_chats {}` → `{ chats: [{ guid, name, participants, is_group, last_message_at, unread_count }] }` (allowlisted + granted; under `all`, every chat).
- `read_chat { chat, start?, end?, limit?, unread_only?, include_edit_history? }` → `{ chat, window, messages: [{ id, sent_at, from: { name, handle, is_me }, sender_text, attachments: [{ attachment_id, filename, mime_type, bytes }] }] }`. Default window last 7 days, limit 100. History includes message and reply GUIDs without quoted parent text, reactions within the permitted window, edited and unsent timestamps and group title changes (null means removal). Optional edit history returns surviving versions under `sender_text` plus `unsent_parts`. Window clamped to MAX_DAYS. `chat` accepts any allowlist entry form or a guid. Unlisted in `ask` → `{ approval_required: { url, chat_name } }` (normal result, not an error). `allowlist` mode → refused. Attachment metadata omitted when MESSAGES_ATTACHMENTS=none.
- `search_messages { query, limit? }` returns `{ messages, capped }`. Restricted mode checks up to 1,000 recent rows in each readable chat inside the age limit, using text-only history. `capped` indicates an incomplete scan or more readable matches than requested. Unrestricted mode uses imsg's native 100-hit search.
- `search_all_chats_once { query, limit? }` returns an approval link and request ID. A later call with only `{ request_id }` returns matching messages for the same authenticated connection once the owner approves. Both steps must complete within 15 minutes. The end is fixed when requested and the lookback is the shorter of 30 days and MAX_DAYS. The tool filters imsg's newest 100 matches and returns at most the approved count (default 10, maximum 20). Results include sender and text. Chat history and attachments still require chat access.
- `get_attachment { attachment_id }` → content per type + metadata (`sender_text` for text files). Re-reads the message via access.check + imsg.history(permit, ±1s window), matches by message id.
- `search_contacts { query }` → `{ contacts: [{ name, handles }] }`.
- `list_scheduled { chat }` requires a current chat permit. Filter the first 1,000 global rows by exact GUID and permit dates inside the transport. Return only `sender_text` and `scheduled_at` per row. Report `possibly_truncated` at the scan limit.
- `send_message { to, text?, delivery?, attachments?: [{ filename, data_base64 }] }` → `{ status: 'sent' | 'scheduled' | 'awaiting_approval', scheduled_at?, approval_url?, expires_at? }`. Annotations: readOnlyHint false, destructiveHint false, idempotentHint false, openWorldHint true.

The `delivery` union in `src/delivery.ts` selects rich text, multipart, scheduled text or a third-party balloon for an existing chat. Drafts preserve the options and the approval page renders the payload in order. Validate again at dispatch. Send Later uses a separate CLI process because imsg 0.22 lacks an RPC for scheduling. Check for `--send-at` before dispatch and require the exact timestamp in the response. Missing confirmation is uncertain. All modes use the same authorization, approval and rate limits.

The RPC child defaults to `IMSG_CONTACTS_SOURCE=addressbook` for headless sender names. Directory search and approval labels still use `src/contacts.ts`.

Message text is always in `sender_text`, never in server prose. Reading never marks read (no `read` method exists in imsg.ts).

## Settings (env)

`MESSAGES_WIDE_SEARCH` is `off` by default. Setting it to `ask` requires `MESSAGES_ACCESS=ask`. `MESSAGES_FEEDBACK` is `off` by default (`on` registers `report_feedback`). `MESSAGES_APPROVAL_ORIGIN` sets the browser-facing origin for approval links and CSRF. It defaults to `MCP_BASE_URL`.

The owner supplies the password through either `APPROVAL_PASSWORD` or `MESSAGES_APPROVAL_KEYCHAIN_ITEM`. The latter reads a generic-password item for the current macOS account at startup. A missing credential or conflicting sources fail startup.

The owner can approve a read for a limited time, save it until revoked, or deny it at `/approvals/r/:id`. The dashboard lists active grants and exposes revocation and promotion of temporary reads. The owner can search chat metadata at `/approvals/chats` to grant a connection temporary or permanent access to one exact chat before a request. The picker offers previously authenticated, still-registered clients. Reads saved from the page have `granted` standing and cannot trigger automatic delivery under the allowlist send policy. Environment entries apply to every connection and are identified as server settings. Pages share the script-free, responsive document in `src/approval-page.ts`.

`MESSAGES_ACCESS` allowlist|ask|all (default ask). `MESSAGES_ALLOWLIST` (comma/newline separated; whitespace around separators ignored; phone formatting ignored → E.164-ish digits; emails lowercased; `group: Name`; `group: a & b`; raw guid). `MESSAGES_APPROVAL_HOURS` 24. `MESSAGES_MAX_DAYS` 30 (0 = none). `MESSAGES_ATTACHMENTS` none|metadata|contents (contents). `MESSAGES_ATTACHMENT_MAX_MB` 25 (per returned attachment, and per sent message's attachments in total). `MESSAGES_SEND` off|approve|allowlist|direct (off). `MESSAGES_SEND_LATER` off|on (off). The outbox rejects disabled schedules before drafting and the transport enforces the same flag before CLI dispatch. `MESSAGES_SEND_PER_HOUR` 20. `MESSAGES_DRAFT_MINUTES` 60. Plus `PORT` (3460), `MCP_BASE_URL`, `APPROVAL_PASSWORD`, `TOKEN_STORE_PATH`, `HEALTH_TOKEN`, `LOG_DIR`, `IMSG_BIN` (default `imsg`), `MESSAGES_TEST=1`.

Send rules table (`decideDelivery`):

| mode | always (allowlisted) | readable (granted / all) | unreadable or new |
| --- | --- | --- | --- |
| approve | draft | draft | draft |
| allowlist | send now | draft | draft |
| direct | send now | send now | send now |

Hourly cap applies to every actual dispatch.

## Required tests (`bun test`, fake imsg via the spawn seam; no real chat.db)

- rpc method allowlist: with sending off, a `send` request is rejected and nothing is written to stdin; `read`, `tapback` can't be requested at all.
- An empty allowlist exposes no chat history or search hits. Restricted search queries only permitted chats and applies MAX_DAYS.
- Temporary chat access covers only the requesting connection, including list, search and attachment reads. Test expiry and independent revocation for clients with identical display names.
- Saved reads survive reopening the database, stay scoped to one connection and chat, and are revocable immediately. Test owner authentication, CSRF, proactive selection, stale and repeated approvals, and the send policy with saved reads.
- One-time searches require owner sign-in and CSRF protection. Test different logins, changed query/limit, concurrent collection, fixed dates, expiry, denial and revocation. A successful search grants no conversation access.
- each send mode: approve sends only from the page; allowlist sends at once only to always-allowed chats; direct sends at once; expired draft can't be sent; double approve sends once; hourly cap stops sends in every mode; -32001 → uncertain, no retry.
- With sending off, MCP `tools/list` on the assembled app shows no `send_message` (HTTP test through DCR register + authorize with approval password, like the kit's tests, since seedTestToken needs clientId).
- approval page: requires password; POST without CSRF token refused.
- a test that fails if `as Permit` (or constructing a Permit) appears outside `src/access.ts` (grep src).
- attachments path containment (a path outside the root is refused).

## Partial access (macOS 27.3 folder-scoped Full Disk Access)

macOS 27.3 guides users to grant Full Disk Access per folder and offers "ask every time". Treat each data source independently: the Messages database (imsg -32002), the Attachments folder and the AddressBook folder can each be unreadable while the others work. A tool whose source is unreadable returns a clear isError result naming the folder that needs access; other tools keep working. `/health/messages` reports `{ messages_db, attachments, contacts }` readability (imsg `status` database.ready; fs.access on the Attachments root and AddressBook dir), and startup logs the same. README: on 27.3+, grant the compiled binary `~/Library/Messages` and `~/Library/Application Support/AddressBook`, choose "always allow" (a headless LaunchAgent can't answer prompts); grants made before 27.3 stay in effect. Test: unreadable AddressBook path and a fake imsg returning -32002.

## Paired connections

The owner's page lists paired OAuth clients and last use. One client is preselected when adding a chat. Multiple clients are distinguished by their verified registration IDs. A same-name pairing offers replacement or independent access after OAuth password validation. Only explicitly selected grants move, preserving temporary expiry. The kit revokes the old registration and its bearer tokens. Pending chat and search requests expire on disconnect.

### Older message access

With all-chat access, `MESSAGES_HISTORY_APPROVAL_DAYS` sets the rolling history available without approval. `MESSAGES_MAX_DAYS` remains the absolute limit (zero permits any date with approval). A dated read outside the rolling window returns a private approval link. The owner sees the message dates and grants the requesting connection access to that chat and date range for 24 hours or 7 days. The grant covers attachments from those messages, can be revoked, and expires on restart. With wide-search approvals enabled, a dated search outside the rolling window requires a separate, single-use approval for the query, dates and result limit.

## Reviewing RPC additions

Compare `status.supported_methods` against the MCP's implemented methods and the reviewed exclusions in `src/upgrades.ts` (initial catalog from 0.22.0). The usable `methods` subset varies with local bridge and database access. Missing or malformed catalogs cannot clear a pending review during a run.

The authenticated owner page and `get_access_info.imsg_upgrade` show the installed version and all currently unreviewed names. A restart rebuilds the report from the installed catalog. To acknowledge an addition, implement its typed adapter and access checks or add its name to the reviewed exclusions, then rebuild. Never dispatch a method from the comparison result.

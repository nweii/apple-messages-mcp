// ABOUTME: Read-only contact lookup over the AddressBook SQLite stores (bun:sqlite, readonly). imsg rpc has no
// contacts method, so this is the one data source outside imsg; it never touches chats or messages.
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { normalizeHandle } from './handles.js';
import type { Handle } from './types.js';

export interface Contact {
  name: string;
  handles: Handle[];
}

/** The AddressBook folder can't be read: Full Disk Access isn't granted for it. */
export class ContactsUnreadable extends Error {}

export interface Contacts {
  /** Substring match on name, email, or phone digits. At most `limit` results. */
  search(query: string, limit: number): Contact[];
  /** Whether the AddressBook folder can be listed, for /health/messages and startup. */
  readable(): boolean;
}

const DB_NAME = 'AddressBook-v22.abcddb';

const QUERY = `
  SELECT r.Z_PK AS pk, r.ZFIRSTNAME AS first, r.ZLASTNAME AS last, r.ZORGANIZATION AS org, r.ZNICKNAME AS nick,
         p.ZFULLNUMBER AS phone, NULL AS email
    FROM ZABCDRECORD r JOIN ZABCDPHONENUMBER p ON p.ZOWNER = r.Z_PK
  UNION ALL
  SELECT r.Z_PK, r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, r.ZNICKNAME, NULL, e.ZADDRESS
    FROM ZABCDRECORD r JOIN ZABCDEMAILADDRESS e ON e.ZOWNER = r.Z_PK`;

interface Row {
  pk: number;
  first: string | null;
  last: string | null;
  org: string | null;
  nick: string | null;
  phone: string | null;
  email: string | null;
}

function databases(dir: string): string[] {
  let sources: string[];
  try {
    sources = readdirSync(join(dir, 'Sources'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      throw new ContactsUnreadable(
        `Can't read ${dir}. Grant Full Disk Access to the server binary for ~/Library/Application Support/AddressBook.`,
      );
    }
    sources = [];
  }
  return [join(dir, DB_NAME), ...sources.map((s) => join(dir, 'Sources', s, DB_NAME))].filter((p) => existsSync(p));
}

function readAll(dir: string): Contact[] {
  const byKey = new Map<string, Contact>();
  for (const path of databases(dir)) {
    let db: Database;
    try {
      db = new Database(path, { readonly: true });
    } catch (err) {
      throw new ContactsUnreadable(`Can't open the AddressBook database: ${(err as Error).message}`);
    }
    try {
      for (const row of db.query(QUERY).all() as Row[]) {
        const name = [row.first, row.last].filter(Boolean).join(' ') || row.org || row.nick;
        const handle = normalizeHandle(row.phone ?? row.email ?? '');
        if (!name || !handle) continue;
        const key = `${path}#${row.pk}`;
        const contact = byKey.get(key) ?? { name, handles: [] };
        if (!contact.handles.includes(handle)) contact.handles.push(handle);
        byKey.set(key, contact);
      }
    } finally {
      db.close();
    }
  }
  // The same person often appears in several sources (iCloud, local): merge on name + shared handle.
  const merged: Contact[] = [];
  for (const c of byKey.values()) {
    const twin = merged.find((m) => m.name === c.name && m.handles.some((h) => c.handles.includes(h)));
    if (twin) {
      for (const h of c.handles) if (!twin.handles.includes(h)) twin.handles.push(h);
    } else {
      merged.push({ name: c.name, handles: [...c.handles] });
    }
  }
  return merged;
}

/** Resolve participant-only labels in one read. Shared handles and unavailable names keep their original label. */
export function contactLabels(dir: string, labels: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const participants = labels.map(label => ({ label, parts: label.split(', ') }))
    .filter(({ parts }) => parts.every(part => normalizeHandle(part)));
  if (!participants.length) return result;
  const names = new Map<Handle, string | null>();
  try {
    for (const contact of readAll(dir)) {
      for (const handle of contact.handles) {
        if (!names.has(handle)) names.set(handle, contact.name);
        else if (names.get(handle) !== contact.name) names.set(handle, null);
      }
    }
  } catch {
    return result;
  }
  for (const { label, parts } of participants) {
    result.set(label, parts.map(part => names.get(normalizeHandle(part)!) ?? part).join(', '));
  }
  return result;
}

/** Opens the stores fresh on every search, so a Full Disk Access grant takes effect without a restart. */
export function openContacts(addressBookDir: string): Contacts {
  return {
    search(query, limit) {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const digits = q.replace(/\D/g, '');
      const matches = readAll(addressBookDir).filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.handles.some((h) => h.includes(q) || (digits.length >= 4 && h.replace(/\D/g, '').includes(digits))),
      );
      return matches.slice(0, limit);
    },
    readable() {
      try {
        readdirSync(addressBookDir);
        return true;
      } catch {
        return false;
      }
    },
  };
}

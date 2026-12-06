// ABOUTME: Contact lookup against a fixture AddressBook database (never the real one): name, phone and email
// matching, merging the same person across sources, and an unreadable folder.
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contactLabels, ContactsUnreadable, openContacts } from '../src/contacts.ts';

const dir = mkdtempSync(join(tmpdir(), 'apple-messages-mcp-ab-'));
afterAll(() => {
  chmodSync(join(dir, 'locked'), 0o700);
  chmodSync(join(dir, 'locked', 'Sources'), 0o700);
  rmSync(dir, { recursive: true, force: true });
});

function addressBook(path: string, people: Array<{ first: string; last: string; phones: Array<string>; emails: Array<string> }>) {
  const db = new Database(path, { create: true });
  db.run('CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT)');
  db.run('CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT)');
  db.run('CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT)');
  people.forEach((p, i) => {
    db.run('INSERT INTO ZABCDRECORD VALUES (?, ?, ?, NULL, NULL)', [i + 1, p.first, p.last]);
    for (const ph of p.phones) db.run('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (?, ?)', [i + 1, ph]);
    for (const e of p.emails) db.run('INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (?, ?)', [i + 1, e]);
  });
  db.close();
}

const book = join(dir, 'book');
mkdirSync(join(book, 'Sources', 'one'), { recursive: true });
mkdirSync(join(book, 'Sources', 'two'), { recursive: true });
addressBook(join(book, 'Sources', 'one', 'AddressBook-v22.abcddb'), [
  { first: 'Alex', last: 'Sample', phones: ['(555) 123-0001'], emails: [] },
  { first: 'Jordan', last: 'Example', phones: [], emails: ['Jordan@Example.com'] },
]);
addressBook(join(book, 'Sources', 'two', 'AddressBook-v22.abcddb'), [
  { first: 'Alex', last: 'Sample', phones: ['+1 555 123 0001'], emails: ['alex@example.com'] },
]);

test('finds by name, phone digits or email, merging the same person across sources', () => {
  const contacts = openContacts(book);
  expect(contacts.search('alex', 10) as unknown).toEqual([{ name: 'Alex Sample', handles: ['+15551230001', 'alex@example.com'] }]);
  expect(contacts.search('123-0001', 10).map((c) => c.name)).toEqual(['Alex Sample']);
  expect(contacts.search('jordan@example', 10) as unknown).toEqual([{ name: 'Jordan Example', handles: ['jordan@example.com'] }]);
  expect(contacts.search('nobody', 10)).toEqual([]);
});

test('an unreadable AddressBook folder raises a clear error', () => {
  const locked = join(dir, 'locked');
  mkdirSync(join(locked, 'Sources'), { recursive: true });
  chmodSync(join(locked, 'Sources'), 0o000);
  chmodSync(locked, 0o000);
  const contacts = openContacts(locked);
  expect(contacts.readable()).toBe(false);
  expect(() => contacts.search('alex', 10)).toThrow(ContactsUnreadable);
});

test('allowed chat labels resolve exact participants and preserve group titles and unknown handles', () => {
  const labels = ['+15551230001', 'Jordan@example.com, +15550000000', 'Book Club', '1230001'];
  expect(labels.map(label => contactLabels(book, labels).get(label) ?? label)).toEqual([
    'Alex Sample', 'Jordan Example, +15550000000', 'Book Club', '1230001',
  ]);
});

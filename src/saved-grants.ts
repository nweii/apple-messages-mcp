// ABOUTME: Keeps owner-approved, lasting chat reads and the OAuth connections seen by the server in SQLite.
// Each grant names one connection and one exact Messages chat. Message contents never enter this database.
import { Database } from 'bun:sqlite';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Reader } from './access.js';
import type { ChatGuid } from './types.js';

export type Connection = Reader & { lastUsed: number | null };

export interface SavedGrant {
  id: string;
  clientId: string;
  clientName: string | null;
  guid: ChatGuid;
  chatName: string;
}

export class SavedGrants {
  private readonly db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    this.db = new Database(path);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS connections (clientId TEXT PRIMARY KEY, clientName TEXT);
      CREATE TABLE IF NOT EXISTS read_grants (
        id TEXT PRIMARY KEY, clientId TEXT NOT NULL REFERENCES connections(clientId), guid TEXT NOT NULL,
        chatName TEXT NOT NULL, UNIQUE (clientId, guid)
      );
    `);
    if (!this.db.query<{name: string}, []>('PRAGMA table_info(connections)').all().some(c => c.name === 'lastUsed')) {
      this.db.exec('ALTER TABLE connections ADD COLUMN lastUsed INTEGER');
    }
  }

  remember(reader: Reader, now?: Date): void {
    this.db.query(`INSERT INTO connections (clientId, clientName, lastUsed) VALUES (?, ?, ?) ON CONFLICT(clientId) DO UPDATE
      SET clientName = excluded.clientName, lastUsed = COALESCE(excluded.lastUsed, connections.lastUsed)`)
      .run(reader.clientId, reader.clientName ?? null, now?.getTime() ?? null);
  }

  connections(): Array<Connection> {
    return this.db.query<{ clientId: string; clientName: string | null; lastUsed: number | null }, []>(
      'SELECT clientId, clientName, lastUsed FROM connections ORDER BY clientName COLLATE NOCASE, clientId',
    ).all().map(({ clientId, clientName, lastUsed }) => ({ clientId, clientName: clientName ?? undefined, lastUsed }));
  }

  list(): Array<SavedGrant> {
    return this.db.query<SavedGrant, []>(`SELECT g.*, c.clientName FROM read_grants g JOIN connections c USING (clientId)
      ORDER BY g.chatName COLLATE NOCASE, c.clientName COLLATE NOCASE`).all();
  }

  has(clientId: string, guid: ChatGuid): boolean {
    return this.db.query('SELECT 1 FROM read_grants WHERE clientId = ? AND guid = ?').get(clientId, guid) !== null;
  }

  forClient(clientId: string): Set<ChatGuid> {
    const rows = this.db.query<{ guid: ChatGuid }, [string]>('SELECT guid FROM read_grants WHERE clientId = ?').all(clientId);
    return new Set(rows.map((r) => r.guid));
  }

  save(id: string, clientId: string, guid: ChatGuid, chatName: string): void {
    this.db.query(`INSERT INTO read_grants (id, clientId, guid, chatName) VALUES (?, ?, ?, ?)
      ON CONFLICT(clientId, guid) DO NOTHING`).run(id, clientId, guid, chatName);
  }

  remove(id: string): void {
    this.db.query('DELETE FROM read_grants WHERE id = ?').run(id);
  }

  retire(old: string, next: Reader | undefined, selected: Array<string>, revoke: () => void): void {
    this.db.transaction(() => {
      if (next) {
        this.remember(next);
        const move = this.db.query('UPDATE OR IGNORE read_grants SET clientId = ? WHERE id = ? AND clientId = ?');
        for (const id of selected) move.run(next.clientId, id, old);
      }
      this.db.query('DELETE FROM read_grants WHERE clientId = ?').run(old);
      this.db.query('DELETE FROM connections WHERE clientId = ?').run(old);
      revoke();
    })();
  }

  close(): void {
    this.db.close();
  }
}

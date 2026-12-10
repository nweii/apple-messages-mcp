// ABOUTME: Holds time-limited approval requests for a single search across chats. Each approval belongs to
// an authenticated connection, an exact query and a fixed time window. It never grants access to a chat.
import { randomBytes } from 'node:crypto';
import type { Reader } from './access.js';
import type { Imsg } from './imsg.js';
import type { Message } from './types.js';

export const MAX_SEARCH_RESULTS = 20;
const REQUEST_TTL_MS = 15 * 60 * 1000;
const MAX_REQUESTS = 20;

export interface SearchRequest {
  id: string;
  reader: Reader;
  query: string;
  limit: number;
  start: Date;
  end: Date;
  expiresAt: Date;
  explicitWindow?: boolean;
  approved: boolean;
}

type SearchResult =
  | { kind: 'unavailable' }
  | { kind: 'pending'; request: SearchRequest }
  | { kind: 'results'; messages: Array<Message>; capped: boolean };

export class SearchApprovals {
  private readonly requests = new Map<string, SearchRequest>();
  private readonly lookbackMs: number;

  constructor(private readonly maxDays: number | null, private readonly imsg: Pick<Imsg, 'searchAll'>) {
    this.lookbackMs = Math.min(maxDays ?? 30, 30) * 24 * 60 * 60 * 1000;
  }

  list(now: Date): Array<SearchRequest> {
    for (const [id, request] of this.requests) {
      if (request.expiresAt <= now) this.requests.delete(id);
    }
    return [...this.requests.values()];
  }

  get(id: string, now: Date): SearchRequest | undefined {
    const request = this.requests.get(id);
    if (request && request.expiresAt > now) return request;
    this.requests.delete(id);
  }

  request(reader: Reader, query: string, limit: number, now: Date, window?: { start: Date; end: Date }): SearchRequest | undefined {
    if (window && (window.start >= window.end || window.end > now || (this.maxDays && window.start.getTime() < now.getTime()-this.maxDays*86_400_000))) return;
    if (this.list(now).length >= MAX_REQUESTS) return;
    const request: SearchRequest = {
      id: randomBytes(18).toString('base64url'), reader, query, limit,
      start: window?.start ?? new Date(now.getTime() - this.lookbackMs), end: window?.end ?? now, explicitWindow: Boolean(window),
      expiresAt: new Date(now.getTime() + REQUEST_TTL_MS), approved: false,
    };
    this.requests.set(request.id, request);
    return request;
  }

  approve(id: string, now: Date): boolean {
    const request = this.get(id, now);
    if (!request) return false;
    request.approved = true;
    return true;
  }

  discard(id: string): void {
    this.requests.delete(id);
  }

  async collect(reader: Reader, id: string, now: Date): Promise<SearchResult> {
    const request = this.get(id, now);
    if (!request || request.reader.clientId !== reader.clientId) return { kind: 'unavailable' };
    if (!request.approved) return { kind: 'pending', request };
    // Claim before I/O so two simultaneous retries can never execute the same approved search.
    this.requests.delete(id);
    const hits = await this.imsg.searchAll(request.query, 100);
    const floor = Math.max(request.start.getTime(), now.getTime() - (request.explicitWindow ? (this.maxDays ?? Infinity)*86_400_000 : this.lookbackMs));
    const messages = hits.filter((m) => m.createdAt.getTime() >= floor && m.createdAt <= request.end);
    return { kind: 'results', messages: messages.slice(0, request.limit), capped: messages.length > request.limit };
  }
}

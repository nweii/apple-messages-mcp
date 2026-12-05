// ABOUTME: Normalizes phone numbers and email addresses into one comparable Handle form, shared by allowlist
// parsing, send targets, imsg participants and contacts lookup so they all agree on what "the same person" is.
import type { Handle } from './types.js';

/**
 * Email → trimmed and lowercased. Phone → `+` and digits, with formatting removed; a bare 10-digit number is
 * read as North American (+1). Anything else → null.
 */
export function normalizeHandle(raw: string): Handle | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.includes('@')) {
    const email = s.toLowerCase();
    return /^[^\s@]+@[^\s@]+$/.test(email) ? (email as Handle) : null;
  }
  if (!/^\+?[\d\s().\-]+$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 3) return null;
  if (s.startsWith('+')) return `+${digits}` as Handle;
  if (digits.length === 10) return `+1${digits}` as Handle;
  return `+${digits}` as Handle;
}

/** Normalizes a handle imsg reported; keeps unusual handles (business chat URNs) as-is rather than dropping them. */
export function handleFromWire(raw: string): Handle {
  return normalizeHandle(raw) ?? (raw.trim().toLowerCase() as Handle);
}

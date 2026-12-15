// ABOUTME: Advanced delivery options shared by the send tool, approval page and imsg transport.
import { z } from 'zod';

const required = z.string().trim().min(1);
const formatting = z.array(z.strictObject({
  start: z.number().int().nonnegative(),
  length: z.number().int().positive(),
  styles: z.array(z.enum([
    'bold', 'italic', 'underline', 'strikethrough', 'big', 'small', 'shake', 'nod', 'explode',
    'ripple', 'bloom', 'jitter', 'stretch', 'squish', 'somersault',
  ])).min(1),
})).min(1).describe('Ranges use zero-based UTF-16 offsets and lengths.');

export const deliverySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rich'), text_formatting: formatting }),
  z.strictObject({ kind: z.literal('scheduled'), send_at: z.string().datetime({ offset: true }), text_formatting: formatting.optional() }),
  z.strictObject({ kind: z.literal('multipart'), parts: z.array(z.union([
    z.strictObject({ text: z.string().min(1), text_formatting: formatting.optional() }),
    z.strictObject({ attachment: z.number().int().nonnegative().describe('Zero-based index in attachments.') }),
  ])).min(1).max(20) }),
  z.strictObject({ kind: z.literal('balloon'), balloon_id: required
    .regex(/^com\.apple\.messages\.MSMessageExtensionBalloonPlugin:(?!0000000000:)[^:]+:(?!com\.apple\.)[^:]+$/iu)
    .describe('com.apple.messages.MSMessageExtensionBalloonPlugin:<TEAMID>:<third-party bundle id>'),
    url: required.url().regex(/^(?:https:|data:)/iu).describe('HTTPS or data URL for the app extension.'), app_name: required,
    summary: required, caption: required.optional(), subcaption: required.optional(), session_id: z.string().uuid().optional() }),
]);

export type Delivery = z.infer<typeof deliverySchema>;

function validRanges(text: string, ranges: z.infer<typeof formatting> = []) {
  return ranges.every(({ start, length, styles }) =>
    styles.filter(style => !['bold', 'italic', 'underline', 'strikethrough'].includes(style)).length <= 1 &&
    start + length <= text.length &&
    !/[\uDC00-\uDFFF]/u.test(text.charAt(start)) && !/[\uDC00-\uDFFF]/u.test(text.charAt(start + length)));
}

export function deliveryError(delivery: Delivery, text: string | null, fileCount: number, now: Date): string | null {
  switch (delivery.kind) {
    case 'scheduled':
    case 'rich': {
      if (!text?.trim() || fileCount) return 'Provide message text without attachments.';
      if (!validRanges(text, delivery.text_formatting)) return 'Invalid text formatting range.';
      if (delivery.kind === 'scheduled') {
        const lead = Date.parse(delivery.send_at) - now.getTime();
        if (!(lead > 0 && lead <= 14 * 86_400_000)) return 'Choose a future time within 14 days.';
        if (text.startsWith('-') || text.includes('\0')) return 'Scheduled text cannot start with a dash or contain NUL.';
      }
      return null;
    }
    case 'multipart': {
      if (text !== null) return 'Put all text inside parts.';
      const remaining = new Set(Array.from({ length: fileCount }, (_, i) => i));
      for (const part of delivery.parts) {
        if ('attachment' in part) {
          if (!remaining.delete(part.attachment)) return 'Invalid or repeated attachment index.';
        } else if (!validRanges(part.text, part.text_formatting)) return 'Invalid part formatting range.';
      }
      return remaining.size ? 'Each attachment must appear once in parts.' : null;
    }
    case 'balloon':
      return text !== null || fileCount ? 'Provide only the balloon fields.' : null;
  }
}

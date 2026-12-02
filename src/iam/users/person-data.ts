import { z } from 'zod';

/**
 * Person data validation shared by every place that writes a person's name or phone (PPL-01 employee
 * records, PPL-05 my profile, PPL-04 import). Person data lives on `users` (IAM), so the rules live
 * here and the people module imports them.
 */

/**
 * Normalizes a phone number to E.164: spaces, dots, dashes and parentheses are dropped, and an
 * Indonesian national number (`08...`) becomes `+628...`. Returns `null` when the result is not
 * E.164.
 */
export function normalizePhone(input: string): string | null {
  const compact = input.replace(/[\s.\-()]/g, '');
  const international = compact.startsWith('0') ? `+62${compact.slice(1)}` : compact;
  return /^\+[1-9][0-9]{6,14}$/.test(international) ? international : null;
}

/** A full name: trimmed, 2 to 120 characters (`users_full_name_length`). */
export const fullNameInput = z.string().trim().min(2).max(120);

/**
 * A phone number, normalized to E.164 (`08...` becomes `+628...`). An empty string means none
 * (`null`). Add `.nullable()` to accept `null` as "clear it".
 */
export const phoneInput = z
  .string()
  .max(32)
  .transform((value, context) => {
    if (value.trim() === '') {
      return null;
    }
    const phone = normalizePhone(value);
    if (phone === null) {
      context.addIssue({
        code: 'custom',
        message: 'Use an international (+62...) or 08... number',
      });
      return z.NEVER;
    }
    return phone;
  })
  .meta({ description: 'Stored as E.164; 08... becomes +628...', example: '+6281234567890' });

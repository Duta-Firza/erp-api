import { z } from 'zod';

/**
 * The code of a work location, department or position: 2 to 20 letters, digits or dashes, stored
 * upper case (lower-case input is accepted and converted).
 */
export const structureCodeInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{2,20}$/, 'Use 2 to 20 letters, digits or dashes')
  .transform((value) => value.toUpperCase())
  .meta({
    description: '2 to 20 letters, digits or dashes. Stored upper case.',
    example: 'HQ-JKT',
  });

/** A record name: trimmed, 2 to 100 characters. */
export const structureNameInputSchema = z.string().trim().min(2).max(100);

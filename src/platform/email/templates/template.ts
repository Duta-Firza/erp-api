import type { z } from 'zod';
import type { Locale } from '../../../db/schema';

/** What every template gets besides its own data. */
export interface EmailRenderContext {
  readonly locale: Locale;
  /** `APP_ORIGIN`: every link is built from it. */
  readonly appOrigin: string;
  /** The group name from the group settings, shown in the layout. */
  readonly groupName: string;
  /** Content ID of the inline group logo attachment, or `null` to show the group name only. */
  readonly logoCid: string | null;
}

/**
 * The content of one email, before the shared layout. Every string is plain text: the layout
 * escapes it for the HTML part and uses it as it is in the text part.
 */
export interface EmailContent {
  readonly subject: string;
  readonly heading: string;
  readonly paragraphs: readonly string[];
  /** The main button. Its URL must come from `appUrl()`. */
  readonly action?: { readonly label: string; readonly url: string };
  /** Smaller print after the button: expiry, "ignore this email if ...". */
  readonly notes?: readonly string[];
}

export interface RenderedEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

/**
 * A transactional email (PLT-03): a zod schema for its job data (checked again by the worker, since
 * the data comes back from Redis) and a function that writes its content in the recipient's locale.
 */
/** Template data is always an object. */
export type EmailDataSchema = z.ZodType<Record<string, unknown>>;

export interface EmailTemplate<TSchema extends EmailDataSchema> {
  readonly schema: TSchema;
  content(data: z.output<TSchema>, context: EmailRenderContext): EmailContent;
}

export function defineEmailTemplate<TSchema extends EmailDataSchema>(
  template: EmailTemplate<TSchema>,
): EmailTemplate<TSchema> {
  return template;
}

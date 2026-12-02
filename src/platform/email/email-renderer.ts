import { EMAIL_TEMPLATES, type EmailTemplateName } from './templates';
import { renderLayout } from './templates/layout';
import type {
  EmailDataSchema,
  EmailRenderContext,
  EmailTemplate,
  RenderedEmail,
} from './templates/template';

/** Every template seen through its common shape, for lookups by name. */
const TEMPLATES: Readonly<Record<EmailTemplateName, EmailTemplate<EmailDataSchema>>> =
  EMAIL_TEMPLATES;

/** The job data does not fit the template. Retrying cannot help. */
export class EmailDataError extends Error {
  override readonly name = 'EmailDataError';
}

/** Checks a template's data, so a caller's mistake fails when it enqueues, not in the worker. */
export function parseEmailData(
  template: EmailTemplateName,
  data: unknown,
): Record<string, unknown> {
  const result = TEMPLATES[template].schema.safeParse(data);
  if (!result.success) {
    // The issue paths name fields only; values (tokens) never reach the message.
    const fields = result.error.issues.map((issue) => issue.path.join('.') || '(root)');
    throw new EmailDataError(`Invalid data for email template ${template}: ${fields.join(', ')}`);
  }
  return result.data;
}

/** Renders a template in the shared layout as `{ subject, html, text }` (PLT-03). */
export function renderEmail(
  template: EmailTemplateName,
  data: unknown,
  context: EmailRenderContext,
): RenderedEmail {
  const content = TEMPLATES[template].content(parseEmailData(template, data), context);
  return renderLayout(content, context);
}

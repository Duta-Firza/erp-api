import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { Locale, NotificationCategory, UserRow } from '../../db/schema';
import type { EmailTemplateData, EmailTemplateName } from '../email/templates';

export type NotificationChannel = 'in_app' | 'email' | 'push';

/** `full` for the app (behind the sign-in), `public` for push and email (PLT-04, "Privacy"). */
export type NotificationVariant = 'full' | 'public';

export interface RenderedNotification {
  readonly title: string;
  readonly body: string;
  /**
   * The link: relative to the company (`approvals/<id>`, `''` for its Home) when the notification
   * is about a company, else an absolute web path (`/account/notifications`).
   */
  readonly path: string;
}

/** Who sees a type in their settings. */
export type NotificationAudience = 'everyone' | 'group_super_admin';

/** What a type's own email template gets when the email is sent. */
export interface NotificationEmailContext {
  readonly user: Pick<UserRow, 'fullName' | 'email' | 'locale'>;
  readonly company: { readonly id: string; readonly code: string } | null;
}

/** A dedicated email template for a type (ATT-11's clock-out reminder keeps its own). */
export interface NotificationEmail<TPayload> {
  readonly template: EmailTemplateName;
  data(payload: TPayload, context: NotificationEmailContext): EmailTemplateData<EmailTemplateName>;
}

/**
 * One notification type (PLT-04), defined in code by the module that sends it and registered at
 * startup with {@link NotificationTypes}.
 */
export interface NotificationTypeDefinition<TPayload = Record<string, unknown>> {
  /** `<module>.<event>`, for example `approval.requested`. */
  readonly type: string;
  readonly category: NotificationCategory;
  /** Whether it appears in the in-app list (always on when it does). */
  readonly inApp: boolean;
  /** The default email and push settings, which the person may change. */
  readonly email: boolean;
  readonly push: boolean;
  /**
   * The email is always sent and the person cannot turn it off (OPS-05 `account.security`). The
   * settings show the switch on and disabled.
   */
  readonly emailLocked?: true;
  readonly schema: z.ZodType<TPayload>;
  /** Push time-to-live in seconds: 24 hours unless said otherwise (4 hours for reminders). */
  readonly ttlSeconds?: number;
  readonly audience?: NotificationAudience;
  /** Renders the title, text and link in a locale. Payloads hold IDs, names and dates only. */
  render(locale: Locale, payload: TPayload, variant: NotificationVariant): RenderedNotification;
  /** A tag for replacing an older push about the same thing (the same request). */
  tag?(payload: TPayload): string;
  readonly emailTemplate?: NotificationEmail<TPayload>;
}

export const DEFAULT_PUSH_TTL_SECONDS = 24 * 3600;
export const REMINDER_PUSH_TTL_SECONDS = 4 * 3600;

/** Identity helper that keeps the payload type of a definition. */
export function defineNotificationType<TPayload>(
  definition: NotificationTypeDefinition<TPayload>,
): NotificationTypeDefinition<TPayload> {
  return definition;
}

/**
 * A registered type, with its payload erased for storage in the registry. The methods are declared
 * with method syntax, so a definition of any payload type fits; each one validates its own payload
 * with its schema before any method sees it.
 */
export type AnyNotificationType = NotificationTypeDefinition<unknown>;

const TYPE_PATTERN = /^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/;

/**
 * The registered notification types (PLT-04). Modules register theirs when they start, so the
 * platform never depends on them. Every process that renders or delivers notifications (the API for
 * the list, the worker for email and push) loads the modules whose types it shows.
 */
@Injectable()
export class NotificationTypes {
  private readonly types = new Map<string, AnyNotificationType>();

  register(...definitions: AnyNotificationType[]): void {
    for (const definition of definitions) {
      if (!TYPE_PATTERN.test(definition.type)) {
        throw new Error(`Invalid notification type name: ${definition.type}`);
      }
      const existing = this.types.get(definition.type);
      if (existing !== undefined && existing !== definition) {
        throw new Error(`Notification type registered twice: ${definition.type}`);
      }
      this.types.set(definition.type, definition);
    }
  }

  get(type: string): AnyNotificationType | undefined {
    return this.types.get(type);
  }

  require(type: string): AnyNotificationType {
    const definition = this.types.get(type);
    if (definition === undefined) {
      throw new Error(`Unknown notification type: ${type}`);
    }
    return definition;
  }

  all(): AnyNotificationType[] {
    return [...this.types.values()].sort(
      (a, b) =>
        CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
        a.type.localeCompare(b.type),
    );
  }

  names(): string[] {
    return [...this.types.keys()];
  }
}

const CATEGORY_ORDER: readonly NotificationCategory[] = [
  'approvals',
  'requests',
  'leave',
  'attendance',
  'account',
  'feedback',
];

import { Injectable } from '@nestjs/common';
import { DbContext } from '../../db/db-context';
import { groupSettings } from '../../db/schema';

export interface EmailBrand {
  readonly groupName: string;
}

const FALLBACK_GROUP_NAME = 'Duta Firza Group';

/**
 * The group branding of the email layout. A read-only display read of `group_settings` (ADR 0010),
 * done at send time so a renamed group shows its current name.
 */
@Injectable()
export class EmailBranding {
  constructor(private readonly db: DbContext) {}

  async current(): Promise<EmailBrand> {
    const [row] = await this.db.executor
      .select({ name: groupSettings.name })
      .from(groupSettings)
      .limit(1);
    return { groupName: row?.name ?? FALLBACK_GROUP_NAME };
  }
}

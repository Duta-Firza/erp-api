import { Injectable, Logger } from '@nestjs/common';
import { DbContext } from '../../db/db-context';
import { groupSettings } from '../../db/schema';
import { fileKey } from '../storage/file-purposes';
import { ObjectStorage } from '../storage/object-storage';

/** Content ID of the inline group logo in the email layout. */
export const LOGO_CID = 'group-logo';

export interface EmailBrand {
  readonly groupName: string;
  /** The group logo as an inline attachment, or `null` to show the group name only. */
  readonly logo: { readonly content: Buffer; readonly contentType: string } | null;
}

const FALLBACK_GROUP_NAME = 'Duta Firza Group';

/**
 * The group branding of the email layout, read at send time: the name from `group_settings` (a
 * read-only display read, ADR 0010) and the logo from storage (PLT-03 clarification: inline, since
 * presigned URLs expire). If the logo is missing or cannot be read, emails show the name only.
 */
@Injectable()
export class EmailBranding {
  private readonly logger = new Logger(EmailBranding.name);

  constructor(
    private readonly db: DbContext,
    private readonly storage: ObjectStorage,
  ) {}

  async current(): Promise<EmailBrand> {
    const [row] = await this.db.executor
      .select({ name: groupSettings.name, logoFileId: groupSettings.logoFileId })
      .from(groupSettings)
      .limit(1);
    return {
      groupName: row?.name ?? FALLBACK_GROUP_NAME,
      logo: row?.logoFileId ? await this.logo(row.logoFileId) : null,
    };
  }

  private async logo(fileId: string): Promise<EmailBrand['logo']> {
    if (!this.storage.configured) {
      return null;
    }
    try {
      const object = await this.storage.read(
        fileKey({ id: fileId, purpose: 'group_logo', companyId: null }),
      );
      if (object === null || object.contentType === null) {
        return null;
      }
      return { content: object.body, contentType: object.contentType };
    } catch (error) {
      this.logger.warn(
        `The group logo could not be read; sending without it: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }
}

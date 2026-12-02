import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { type GroupSettingsRow, groupSettings, type Locale, type Timezone } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';

export interface GroupSettingsPatch {
  readonly name?: string | undefined;
  readonly defaultTimezone?: Timezone | undefined;
  readonly defaultLocale?: Locale | undefined;
}

const SINGLETON = eq(groupSettings.id, 1);

/** The group profile and defaults (ORG-01): one row, inserted by the migration. Group-scoped. */
@Injectable()
export class GroupSettingsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
  ) {}

  async get(): Promise<GroupSettingsRow> {
    const [row] = await this.db.executor.select().from(groupSettings).where(SINGLETON);
    if (row === undefined) {
      throw new Error('group_settings has no row: run the migrations');
    }
    return row;
  }

  /** Applies the changed fields and audits them with before and after values. */
  async update(patch: GroupSettingsPatch): Promise<GroupSettingsRow> {
    return this.db.transaction(async (tx) => {
      const [before] = await tx.select().from(groupSettings).where(SINGLETON).for('update');
      if (before === undefined) {
        throw new Error('group_settings has no row: run the migrations');
      }
      const changes = diffChanges(before, { ...patch });
      if (!hasChanges(changes)) {
        return before;
      }
      const [after] = await tx
        .update(groupSettings)
        .set({ ...definedFields(patch), updatedAt: new Date(), updatedBy: currentUserId() })
        .where(SINGLETON)
        .returning();
      if (after === undefined) {
        throw new Error('group_settings update returned nothing');
      }
      await this.audit.record({
        entityType: 'group_settings',
        entityId: '1',
        action: 'update',
        companyId: null,
        changes,
      });
      return after;
    });
  }

  /**
   * The first bootstrap of the group (CLI): optionally sets the name, and records the group's
   * creation as `group_settings · create` with its values. The migration inserted the row itself.
   */
  async initialize(name?: string): Promise<GroupSettingsRow> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(groupSettings)
        .set(name === undefined ? { updatedAt: new Date() } : { name, updatedAt: new Date() })
        .where(SINGLETON)
        .returning();
      if (row === undefined) {
        throw new Error('group_settings has no row: run the migrations');
      }
      await this.audit.record({
        entityType: 'group_settings',
        entityId: '1',
        action: 'create',
        companyId: null,
        changes: createdValues({
          name: row.name,
          defaultTimezone: row.defaultTimezone,
          defaultLocale: row.defaultLocale,
        }),
      });
      return row;
    });
  }
}

function definedFields(patch: GroupSettingsPatch): Partial<GroupSettingsRow> {
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
}

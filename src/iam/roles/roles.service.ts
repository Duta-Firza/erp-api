import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { roles } from '../../db/schema';
import type { RoleCode } from '../access/permission-catalog';

/** Looks up the synced system roles. */
@Injectable()
export class RolesService {
  constructor(private readonly db: DbContext) {}

  /** The role's ID. Throws when the catalog has not been synced yet (a deployment problem). */
  async idOf(code: RoleCode): Promise<string> {
    const [row] = await this.db.executor
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.code, code))
      .limit(1);
    if (row === undefined) {
      throw new Error(`Role ${code} is missing: the permission catalog has not been synced`);
    }
    return row.id;
  }
}

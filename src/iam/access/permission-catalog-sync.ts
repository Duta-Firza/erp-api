import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { permissions, rolePermissions, roles } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import {
  PERMISSION_CODES,
  PERMISSIONS,
  permissionModule,
  ROLE_CODES,
  type RoleDefinition,
  SYSTEM_ROLES,
} from './permission-catalog';

/** Arbitrary constant key of the transaction-level advisory lock that serializes syncs. */
const SYNC_LOCK_KEY = 4_731_209_875;
const RETRY_MS = 15_000;

export interface CatalogSyncResult {
  readonly addedPermissions: string[];
  readonly updatedPermissions: string[];
  readonly deprecatedPermissions: string[];
  readonly addedRoles: string[];
  readonly updatedRoles: string[];
  readonly addedRolePermissions: string[];
  readonly removedRolePermissions: string[];
}

/**
 * Makes `permissions`, `roles` and `role_permissions` match the catalog in code (IAM-05): inserts
 * what is missing, updates what changed, sets `deprecated_at` on permissions that left the catalog
 * (never deleting them), and writes one `permission_catalog · sync` audit entry when anything
 * changed. A transaction-level advisory lock makes concurrent starts safe.
 *
 * The API runs it at startup ({@link PermissionCatalogStartupSync}). The CLI runs it before commands
 * that need the roles.
 */
@Injectable()
export class PermissionCatalogSync {
  private readonly logger = new Logger(PermissionCatalogSync.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
  ) {}

  /**
   * Runs the sync. It is a system concern whoever triggers it (API startup or the CLI), so its audit
   * entry always has `actor_type = 'system'`.
   */
  sync(now: Date = new Date()): Promise<CatalogSyncResult> {
    return runWithContext(systemContext('permission_catalog.sync'), () =>
      this.db.transaction(() => this.syncInTransaction(now)),
    );
  }

  private async syncInTransaction(now: Date): Promise<CatalogSyncResult> {
    const tx = this.db.requireTransaction();
    await tx.execute(sql`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`);

    const result: CatalogSyncResult = {
      addedPermissions: [],
      updatedPermissions: [],
      deprecatedPermissions: [],
      addedRoles: [],
      updatedRoles: [],
      addedRolePermissions: [],
      removedRolePermissions: [],
    };

    // Permissions.
    const existing = new Map((await tx.select().from(permissions)).map((row) => [row.code, row]));
    for (const code of PERMISSION_CODES) {
      const wanted = {
        module: permissionModule(code),
        scope: PERMISSIONS[code].scope,
        description: PERMISSIONS[code].description,
      };
      const row = existing.get(code);
      if (row === undefined) {
        await tx.insert(permissions).values({ code, ...wanted });
        result.addedPermissions.push(code);
      } else if (
        row.module !== wanted.module ||
        row.scope !== wanted.scope ||
        row.description !== wanted.description ||
        row.deprecatedAt !== null
      ) {
        await tx
          .update(permissions)
          .set({ ...wanted, deprecatedAt: null })
          .where(eq(permissions.code, code));
        result.updatedPermissions.push(code);
      }
    }
    const inCatalog = new Set<string>(PERMISSION_CODES);
    const removed = [...existing.values()]
      .filter((row) => !inCatalog.has(row.code) && row.deprecatedAt === null)
      .map((row) => row.code);
    if (removed.length > 0) {
      await tx
        .update(permissions)
        .set({ deprecatedAt: now })
        .where(and(inArray(permissions.code, removed), isNull(permissions.deprecatedAt)));
      result.deprecatedPermissions.push(...removed);
    }

    // Roles.
    const roleRows = new Map((await tx.select().from(roles)).map((row) => [row.code, row]));
    const roleIds = new Map<string, string>();
    for (const code of ROLE_CODES) {
      const definition: RoleDefinition = SYSTEM_ROLES[code];
      const row = roleRows.get(code);
      if (row === undefined) {
        const [inserted] = await tx
          .insert(roles)
          .values({ code, scope: definition.scope, isSystem: true })
          .returning({ id: roles.id });
        if (inserted === undefined) {
          throw new Error(`insert into roles returned nothing for ${code}`);
        }
        roleIds.set(code, inserted.id);
        result.addedRoles.push(code);
      } else {
        roleIds.set(code, row.id);
        if (row.scope !== definition.scope || !row.isSystem) {
          await tx
            .update(roles)
            .set({ scope: definition.scope, isSystem: true })
            .where(eq(roles.id, row.id));
          result.updatedRoles.push(code);
        }
      }
    }

    // Role permissions (the wildcard role has none: it holds everything implicitly).
    const mapped = await tx
      .select({ roleId: rolePermissions.roleId, permissionCode: rolePermissions.permissionCode })
      .from(rolePermissions);
    for (const code of ROLE_CODES) {
      const roleId = roleIds.get(code);
      const definition: RoleDefinition = SYSTEM_ROLES[code];
      if (roleId === undefined) {
        continue;
      }
      const wanted = new Set<string>(
        definition.permissions === 'all' ? [] : definition.permissions,
      );
      const current = new Set(
        mapped.filter((row) => row.roleId === roleId).map((row) => row.permissionCode),
      );
      const toAdd = [...wanted].filter((permission) => !current.has(permission)).sort();
      const toRemove = [...current].filter((permission) => !wanted.has(permission)).sort();
      if (toAdd.length > 0) {
        await tx
          .insert(rolePermissions)
          .values(toAdd.map((permissionCode) => ({ roleId, permissionCode })));
        result.addedRolePermissions.push(...toAdd.map((permission) => `${code}:${permission}`));
      }
      if (toRemove.length > 0) {
        await tx
          .delete(rolePermissions)
          .where(
            and(
              eq(rolePermissions.roleId, roleId),
              inArray(rolePermissions.permissionCode, toRemove),
            ),
          );
        result.removedRolePermissions.push(
          ...toRemove.map((permission) => `${code}:${permission}`),
        );
      }
    }

    if (Object.values(result).some((list) => list.length > 0)) {
      await this.audit.record({
        entityType: 'permission_catalog',
        action: 'sync',
        metadata: { ...result },
      });
      this.logger.log(
        `Permission catalog synced: ${result.addedPermissions.length} added, ` +
          `${result.updatedPermissions.length} updated, ` +
          `${result.deprecatedPermissions.length} deprecated`,
      );
    }
    return result;
  }
}

/**
 * Runs the sync when the API starts. If the database is not reachable yet, it retries in the
 * background instead of failing the start (the API also starts while PostgreSQL is down).
 */
@Injectable()
export class PermissionCatalogStartupSync implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PermissionCatalogStartupSync.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(private readonly catalog: PermissionCatalogSync) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.syncOrRetry();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  private async syncOrRetry(): Promise<void> {
    try {
      await this.catalog.sync();
    } catch (error) {
      this.logger.error(
        `Permission catalog sync failed, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.syncOrRetry(), RETRY_MS);
      this.retry.unref();
    }
  }
}

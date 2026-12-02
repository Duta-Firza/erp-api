import { SetMetadata } from '@nestjs/common';
import type { PermissionCode } from './permission-catalog';

export const REQUIRED_PERMISSION = 'erp:requiredPermission';

/**
 * The permission an endpoint needs (IAM-05). The global `PermissionGuard` checks it after
 * authentication (and after the tenant guard on `@TenantScoped()` routes): group roles outside a
 * tenant, group roles or the active company's roles inside one. Endpoints without it need only a
 * session.
 */
export const RequirePermission = (code: PermissionCode): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_PERMISSION, code);

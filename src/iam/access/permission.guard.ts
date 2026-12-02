import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { requestContextOf } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { AccessService } from './access.service';
import type { PermissionCode } from './permission-catalog';
import { isGranted } from './permission-resolution';
import { REQUIRED_PERMISSION } from './require-permission.decorator';

export function forbidden(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'FORBIDDEN',
    detail: 'You do not have permission to perform this action.',
  });
}

/**
 * Last global guard: enforces `@RequirePermission()` with the rules of IAM-05. Outside a tenant a
 * grant comes from group roles only, and then the request may enter the group database context
 * (`withGroupScope()`). Inside a tenant, the tenant guard has already resolved the active company's
 * permissions.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const required = this.reflector.getAllAndOverride<PermissionCode | undefined>(
      REQUIRED_PERMISSION,
      [context.getHandler(), context.getClass()],
    );
    if (required === undefined) {
      return true;
    }
    const requestContext = requestContextOf(context.switchToHttp().getRequest<FastifyRequest>());
    const actor = requestContext.actor;
    if (actor.type !== 'user') {
      throw forbidden();
    }
    if (requestContext.tenant !== null) {
      if (!isGranted(requestContext.tenant.permissions, required, true)) {
        throw forbidden();
      }
      return true;
    }
    const permissions = await this.access.groupPermissions(actor.userId);
    if (!isGranted(permissions, required, false)) {
      throw forbidden();
    }
    requestContext.groupScopeGranted = true;
    return true;
  }
}

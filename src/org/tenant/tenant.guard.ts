import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { COMPANY_HEADER, TENANT_SCOPED } from '../../common/auth/tenant-scoped.decorator';
import { requestContextOf, runWithContext } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { MembershipService } from '../../iam/access/membership.service';
import { CompaniesService } from '../companies/companies.service';
import { TenantAccessAudit } from './tenant-access-audit';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The same answer for a malformed, unknown or forbidden company: existence never leaks. */
function tenantForbidden(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'TENANT_FORBIDDEN',
    detail: 'You cannot open this company.',
  });
}

/**
 * Global guard, after authentication and before the permission guard (ORG-03). On
 * `@TenantScoped()` routes it requires `X-Company-Id` for a company the user can open, refuses
 * archived companies to members, audits super-admin access, and puts the company and the user's
 * permissions there into the request context. The interceptor then runs the handler in that
 * company's tenant transaction.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly companies: CompaniesService,
    private readonly membership: MembershipService,
    private readonly accessAudit: TenantAccessAudit,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const scoped = this.reflector.getAllAndOverride<boolean | undefined>(TENANT_SCOPED, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!scoped) {
      return true;
    }
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const requestContext = requestContextOf(request);
    const actor = requestContext.actor;
    if (actor.type !== 'user') {
      throw tenantForbidden();
    }

    const header = request.headers[COMPANY_HEADER];
    if (header === undefined || header === '') {
      throw new ProblemException({
        status: 403,
        code: 'TENANT_REQUIRED',
        detail: 'Choose a company: send its ID in the X-Company-Id header.',
      });
    }
    if (typeof header !== 'string' || !UUID.test(header)) {
      throw tenantForbidden();
    }
    const companyId = header.toLowerCase();

    await runWithContext(requestContext, async () => {
      const company = await this.companies.find(companyId);
      if (company === undefined) {
        throw tenantForbidden();
      }
      const access = await this.membership.resolve(actor.userId, companyId);
      if (!access.canOpen) {
        throw tenantForbidden();
      }
      if (
        company.status === 'archived' &&
        !access.permissions.group.has('org.company.access_any')
      ) {
        throw new ProblemException({
          status: 403,
          code: 'COMPANY_ARCHIVED',
          detail: 'This company is archived.',
        });
      }
      if (access.throughAccessAny) {
        await this.accessAudit.recordOncePerDay({
          companyId,
          sessionId: actor.sessionId,
          timeZone: company.defaultTimezone,
        });
      }
      requestContext.tenant = { companyId, permissions: access.permissions };
    });
    return true;
  }
}

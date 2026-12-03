import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiExtension } from '@nestjs/swagger';

export const TENANT_SCOPED = 'erp:tenantScoped';

export const OWN_TRANSACTIONS = 'erp:ownTransactions';

/**
 * Marks a `@TenantScoped()` endpoint whose handler opens its own tenant transactions instead of
 * running inside one (APR-02 bulk approval: each item commits or rolls back on its own). The
 * tenant guard still checks the company; the handler must call `withTenant(activeCompanyId(), …)`
 * for every query.
 */
export const OwnTransactions = (): MethodDecorator => SetMetadata(OWN_TRANSACTIONS, true);

/** The request header that names the active company (ORG-03). */
export const COMPANY_HEADER = 'x-company-id';

/**
 * Marks a tenant endpoint (ORG-03). The request must send `X-Company-Id` for a company the user can
 * open; the tenant guard checks it, and the handler runs inside that company's tenant transaction
 * (`withTenant`). Endpoints without it run in no context and cannot see tenant rows. In OpenAPI the
 * operation carries `x-tenant-scoped: true`.
 */
export const TenantScoped = (): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(TENANT_SCOPED, true), ApiExtension('x-tenant-scoped', true));

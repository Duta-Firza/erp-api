import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiExtension } from '@nestjs/swagger';

export const TENANT_SCOPED = 'erp:tenantScoped';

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

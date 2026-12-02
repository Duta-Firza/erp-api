import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  AuditLogEntryDto,
  AuditLogIdParamDto,
  AuditLogListDto,
  ListAuditLogsQueryDto,
  ListGroupAuditLogsQueryDto,
} from './audit-log.schemas';
import { AuditLogService } from './audit-log.service';

const RANGE_PROBLEMS =
  'AUDIT_RANGE_INVALID (from not before to) or AUDIT_RANGE_TOO_LONG (more than 1 year), field ' +
  'from; INVALID_CURSOR; VALIDATION_FAILED.';

function tenantCompanyId(): string {
  const companyId = currentRequestContext()?.tenant?.companyId;
  if (companyId === undefined) {
    throw new Error('No tenant context: the route must be @TenantScoped()');
  }
  return companyId;
}

/** The company audit log (PLT-01). */
@ApiTags('company')
@TenantScoped()
@RequirePermission('platform.audit_log.read')
@Controller({ path: 'audit-logs', version: '1' })
export class AuditLogsController {
  constructor(private readonly auditLog: AuditLogService) {}

  @Get()
  @ApiOperation({
    summary: "List the active company's audit entries",
    description: 'Newest first. Defaults to the last 30 days.',
  })
  @ZodResponse({ status: 200, type: AuditLogListDto, description: 'One page.' })
  @ApiProblems({
    403: 'TENANT_REQUIRED, TENANT_FORBIDDEN, COMPANY_ARCHIVED, or FORBIDDEN (needs platform.audit_log.read).',
    422: RANGE_PROBLEMS,
  })
  listAuditLogs(@Query() query: ListAuditLogsQueryDto) {
    return this.auditLog.list({ kind: 'company', companyId: tenantCompanyId() }, query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one audit entry of the active company' })
  @ZodResponse({ status: 200, type: AuditLogEntryDto, description: 'The entry.' })
  @ApiProblems({
    403: 'TENANT_REQUIRED, TENANT_FORBIDDEN, COMPANY_ARCHIVED, or FORBIDDEN.',
    404: 'NOT_FOUND: no such entry in this company.',
  })
  getAuditLog(@Param() params: AuditLogIdParamDto) {
    return this.auditLog.get({ kind: 'company', companyId: tenantCompanyId() }, params.id);
  }
}

/** The group audit log (PLT-01): every company and the group-level entries. */
@ApiTags('group')
@RequirePermission('platform.audit_log.read')
@Controller({ path: 'group/audit-logs', version: '1' })
export class GroupAuditLogsController {
  constructor(private readonly auditLog: AuditLogService) {}

  @Get()
  @ApiOperation({
    summary: 'List audit entries across the group',
    description:
      'Newest first. Defaults to the last 30 days; `companyId=none` for group-level entries.',
  })
  @ZodResponse({ status: 200, type: AuditLogListDto, description: 'One page.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs platform.audit_log.read from a group role.',
    422: RANGE_PROBLEMS,
  })
  listGroupAuditLogs(@Query() query: ListGroupAuditLogsQueryDto) {
    const { companyId, ...filters } = query;
    return this.auditLog.list({ kind: 'group', companyId }, filters);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one audit entry' })
  @ZodResponse({ status: 200, type: AuditLogEntryDto, description: 'The entry.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs platform.audit_log.read from a group role.',
    404: 'NOT_FOUND: no such entry.',
  })
  getGroupAuditLog(@Param() params: AuditLogIdParamDto) {
    return this.auditLog.get({ kind: 'group' }, params.id);
  }
}

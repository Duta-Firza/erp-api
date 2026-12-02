import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { DepartmentRow } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  CreateDepartmentDto,
  DepartmentDto,
  DepartmentIdParamDto,
  DepartmentListDto,
  ListDepartmentsQueryDto,
  UpdateDepartmentDto,
} from './department.schemas';
import { DepartmentsService, type DepartmentView } from './departments.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';
const NOT_FOUND = 'NOT_FOUND: no such department in this company.';

/** The active company's department tree (ORG-05). */
@ApiTags('departments')
@TenantScoped()
@Controller({ path: 'departments', version: '1' })
export class DepartmentsController {
  constructor(private readonly departments: DepartmentsService) {}

  private async view(row: DepartmentRow) {
    const [view] = await this.departments.withHeads(activeCompanyId(), [row]);
    if (view === undefined) {
      throw new Error('withHeads() dropped a department');
    }
    return toDepartment(view);
  }

  @Get()
  @RequirePermission('org.department.read')
  @ApiOperation({
    summary: 'List departments',
    description:
      'A flat list with parentId, ordered by name; the client builds the tree. Archived ' +
      'departments only with includeArchived=true.',
  })
  @ZodResponse({ status: 200, type: DepartmentListDto, description: 'Every department.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs org.department.read).` })
  async listDepartments(@Query() query: ListDepartmentsQueryDto) {
    const companyId = activeCompanyId();
    const rows = await this.departments.list(companyId, query);
    return { data: (await this.departments.withHeads(companyId, rows)).map(toDepartment) };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('org.department.manage')
  @ApiOperation({ summary: 'Create a department' })
  @ZodResponse({ status: 201, type: DepartmentDto, description: 'Created.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.department.manage).`,
    422:
      'DEPARTMENT_CODE_TAKEN (field code), DEPARTMENT_PARENT_NOT_FOUND or ' +
      'DEPARTMENT_PARENT_ARCHIVED (field parentId), or VALIDATION_FAILED.',
  })
  async createDepartment(@Body() body: CreateDepartmentDto) {
    return this.view(await this.departments.create(activeCompanyId(), body));
  }

  @Patch(':id')
  @RequirePermission('org.department.manage')
  @ApiOperation({
    summary: 'Update or move a department',
    description:
      'Name, code, parent and head. A move is audited as an update of parentId. The head is ' +
      'informational and cleared when their employment ends.',
  })
  @ZodResponse({ status: 200, type: DepartmentDto, description: 'The updated department.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.department.manage).`,
    404: NOT_FOUND,
    422:
      'DEPARTMENT_CODE_TAKEN (field code), DEPARTMENT_PARENT_CYCLE, DEPARTMENT_PARENT_NOT_FOUND ' +
      'or DEPARTMENT_PARENT_ARCHIVED (field parentId), DEPARTMENT_HEAD_INVALID (field ' +
      'headEmployeeId), or VALIDATION_FAILED.',
  })
  async updateDepartment(@Param() params: DepartmentIdParamDto, @Body() body: UpdateDepartmentDto) {
    return this.view(await this.departments.update(activeCompanyId(), params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('org.department.manage')
  @ApiOperation({
    summary: 'Archive a department',
    description: 'Refused while active child departments or active employees remain.',
  })
  @ZodResponse({ status: 200, type: DepartmentDto, description: 'Archived.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.department.manage).`,
    404: NOT_FOUND,
    409:
      'DEPARTMENT_IN_USE (with the counts activeChildren and activeEmployees), or ' +
      'DEPARTMENT_ALREADY_ARCHIVED.',
  })
  async archiveDepartment(@Param() params: DepartmentIdParamDto) {
    return this.view(await this.departments.archive(activeCompanyId(), params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('org.department.manage')
  @ApiOperation({ summary: 'Restore an archived department' })
  @ZodResponse({ status: 200, type: DepartmentDto, description: 'Active again.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.department.manage).`,
    404: NOT_FOUND,
    409: 'DEPARTMENT_NOT_ARCHIVED, or DEPARTMENT_PARENT_ARCHIVED (restore the parent first).',
  })
  async restoreDepartment(@Param() params: DepartmentIdParamDto) {
    return this.view(await this.departments.restore(activeCompanyId(), params.id));
  }
}

export function toDepartment({ department: row, head }: DepartmentView) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    parentId: row.parentId,
    headEmployeeId: row.headEmployeeId,
    head,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

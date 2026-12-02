import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { JobLevelRow } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { JobLevelsService } from './job-levels.service';
import {
  CreateJobLevelDto,
  CreatePositionDto,
  JobLevelDto,
  JobLevelListDto,
  ListJobLevelsQueryDto,
  ListPositionsQueryDto,
  PositionDto,
  PositionListDto,
  StructureIdParamDto,
  UpdateJobLevelDto,
  UpdatePositionDto,
} from './position.schemas';
import { PositionsService, type PositionView } from './positions.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';
const READ = `${TENANT_PROBLEMS} (needs org.position.read).`;
const MANAGE = `${TENANT_PROBLEMS} (needs org.position.manage).`;

/** The active company's job levels (ORG-06). */
@ApiTags('job-levels')
@TenantScoped()
@Controller({ path: 'job-levels', version: '1' })
export class JobLevelsController {
  constructor(private readonly levels: JobLevelsService) {}

  @Get()
  @RequirePermission('org.position.read')
  @ApiOperation({
    summary: 'List job levels',
    description: 'Sorted by rank. Archived levels only with includeArchived=true.',
  })
  @ZodResponse({ status: 200, type: JobLevelListDto, description: 'Every job level.' })
  @ApiProblems({ 403: READ })
  async listJobLevels(@Query() query: ListJobLevelsQueryDto) {
    return { data: (await this.levels.list(activeCompanyId(), query)).map(toJobLevel) };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('org.position.manage')
  @ApiOperation({ summary: 'Create a job level' })
  @ZodResponse({ status: 201, type: JobLevelDto, description: 'Created.' })
  @ApiProblems({
    403: MANAGE,
    422: 'JOB_LEVEL_NAME_TAKEN (field name), or VALIDATION_FAILED (rank 1 to 99).',
  })
  async createJobLevel(@Body() body: CreateJobLevelDto) {
    return toJobLevel(await this.levels.create(activeCompanyId(), body));
  }

  @Patch(':id')
  @RequirePermission('org.position.manage')
  @ApiOperation({ summary: 'Update a job level' })
  @ZodResponse({ status: 200, type: JobLevelDto, description: 'The updated job level.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such job level in this company.',
    422: 'JOB_LEVEL_NAME_TAKEN (field name), or VALIDATION_FAILED.',
  })
  async updateJobLevel(@Param() params: StructureIdParamDto, @Body() body: UpdateJobLevelDto) {
    return toJobLevel(await this.levels.update(activeCompanyId(), params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('org.position.manage')
  @ApiOperation({
    summary: 'Archive a job level',
    description: 'Refused while active employees hold a position of this level.',
  })
  @ZodResponse({ status: 200, type: JobLevelDto, description: 'Archived.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such job level in this company.',
    409: 'JOB_LEVEL_IN_USE (with the count activeEmployees), or JOB_LEVEL_ALREADY_ARCHIVED.',
  })
  async archiveJobLevel(@Param() params: StructureIdParamDto) {
    return toJobLevel(await this.levels.archive(activeCompanyId(), params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('org.position.manage')
  @ApiOperation({ summary: 'Restore an archived job level' })
  @ZodResponse({ status: 200, type: JobLevelDto, description: 'Active again.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such job level in this company.',
    409: 'JOB_LEVEL_NOT_ARCHIVED.',
  })
  async restoreJobLevel(@Param() params: StructureIdParamDto) {
    return toJobLevel(await this.levels.restore(activeCompanyId(), params.id));
  }
}

/** The active company's positions (ORG-06). */
@ApiTags('positions')
@TenantScoped()
@Controller({ path: 'positions', version: '1' })
export class PositionsController {
  constructor(private readonly positions: PositionsService) {}

  @Get()
  @RequirePermission('org.position.read')
  @ApiOperation({
    summary: 'List positions',
    description: 'Ordered by title. Archived positions only with includeArchived=true.',
  })
  @ZodResponse({ status: 200, type: PositionListDto, description: 'One page.' })
  @ApiProblems({ 403: READ })
  async listPositions(@Query() query: ListPositionsQueryDto) {
    const page = await this.positions.list(activeCompanyId(), query);
    return { data: page.data.map(toPosition), nextCursor: page.nextCursor };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('org.position.manage')
  @ApiOperation({ summary: 'Create a position' })
  @ZodResponse({ status: 201, type: PositionDto, description: 'Created.' })
  @ApiProblems({
    403: MANAGE,
    422:
      'POSITION_CODE_TAKEN (field code), DEPARTMENT_NOT_FOUND or DEPARTMENT_ARCHIVED (field ' +
      'departmentId), JOB_LEVEL_NOT_FOUND or JOB_LEVEL_ARCHIVED (field jobLevelId), or ' +
      'VALIDATION_FAILED.',
  })
  async createPosition(@Body() body: CreatePositionDto) {
    return toPosition(await this.positions.create(activeCompanyId(), body));
  }

  @Patch(':id')
  @RequirePermission('org.position.manage')
  @ApiOperation({ summary: 'Update a position' })
  @ZodResponse({ status: 200, type: PositionDto, description: 'The updated position.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such position in this company.',
    422:
      'POSITION_CODE_TAKEN (field code), DEPARTMENT_NOT_FOUND or DEPARTMENT_ARCHIVED, ' +
      'JOB_LEVEL_NOT_FOUND or JOB_LEVEL_ARCHIVED, or VALIDATION_FAILED.',
  })
  async updatePosition(@Param() params: StructureIdParamDto, @Body() body: UpdatePositionDto) {
    return toPosition(await this.positions.update(activeCompanyId(), params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('org.position.manage')
  @ApiOperation({
    summary: 'Archive a position',
    description: 'Refused while active employees hold it.',
  })
  @ZodResponse({ status: 200, type: PositionDto, description: 'Archived.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such position in this company.',
    409: 'POSITION_IN_USE (with the count activeEmployees), or POSITION_ALREADY_ARCHIVED.',
  })
  async archivePosition(@Param() params: StructureIdParamDto) {
    return toPosition(await this.positions.archive(activeCompanyId(), params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('org.position.manage')
  @ApiOperation({ summary: 'Restore an archived position' })
  @ZodResponse({ status: 200, type: PositionDto, description: 'Active again.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such position in this company.',
    409: 'POSITION_NOT_ARCHIVED.',
  })
  async restorePosition(@Param() params: StructureIdParamDto) {
    return toPosition(await this.positions.restore(activeCompanyId(), params.id));
  }
}

function bookkeeping(row: {
  archivedAt: Date | null;
  createdAt: Date;
  createdBy: string | null;
  updatedAt: Date;
  updatedBy: string | null;
}) {
  return {
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

export function toJobLevel(row: JobLevelRow) {
  return { id: row.id, name: row.name, rank: row.rank, ...bookkeeping(row) };
}

export function toPosition({ position, department, jobLevel }: PositionView) {
  return {
    id: position.id,
    title: position.title,
    code: position.code,
    departmentId: position.departmentId,
    department,
    jobLevelId: position.jobLevelId,
    jobLevel,
    ...bookkeeping(position),
  };
}

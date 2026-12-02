import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { WorkLocationRow } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  CreateWorkLocationDto,
  ListWorkLocationsQueryDto,
  UpdateWorkLocationDto,
  WorkLocationDto,
  WorkLocationIdParamDto,
  WorkLocationListDto,
} from './work-location.schemas';
import { WorkLocationsService } from './work-locations.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';
const NOT_FOUND = 'NOT_FOUND: no such work location in this company.';

/** The active company's work locations (ORG-04). */
@ApiTags('work-locations')
@TenantScoped()
@Controller({ path: 'work-locations', version: '1' })
export class WorkLocationsController {
  constructor(private readonly locations: WorkLocationsService) {}

  @Get()
  @RequirePermission('org.work_location.read')
  @ApiOperation({
    summary: 'List work locations',
    description: 'Ordered by name. Archived locations only with includeArchived=true.',
  })
  @ZodResponse({ status: 200, type: WorkLocationListDto, description: 'One page.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs org.work_location.read).` })
  async listWorkLocations(@Query() query: ListWorkLocationsQueryDto) {
    const page = await this.locations.list(activeCompanyId(), query);
    return { data: page.data.map(toWorkLocation), nextCursor: page.nextCursor };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('org.work_location.manage')
  @ApiOperation({
    summary: 'Create a work location',
    description: 'The radius defaults to 100 m and the timezone to the company timezone.',
  })
  @ZodResponse({ status: 201, type: WorkLocationDto, description: 'Created.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.work_location.manage).`,
    422: 'WORK_LOCATION_CODE_TAKEN (field code), or VALIDATION_FAILED (coordinates, radius, ...).',
  })
  async createWorkLocation(@Body() body: CreateWorkLocationDto) {
    return toWorkLocation(await this.locations.create(activeCompanyId(), body));
  }

  @Get(':id')
  @RequirePermission('org.work_location.read')
  @ApiOperation({ summary: 'Get a work location' })
  @ZodResponse({ status: 200, type: WorkLocationDto, description: 'The location.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs org.work_location.read).`, 404: NOT_FOUND })
  async getWorkLocation(@Param() params: WorkLocationIdParamDto) {
    return toWorkLocation(await this.locations.get(activeCompanyId(), params.id));
  }

  @Patch(':id')
  @RequirePermission('org.work_location.manage')
  @ApiOperation({ summary: 'Update a work location' })
  @ZodResponse({ status: 200, type: WorkLocationDto, description: 'The updated location.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.work_location.manage).`,
    404: NOT_FOUND,
    422: 'WORK_LOCATION_CODE_TAKEN (field code), or VALIDATION_FAILED.',
  })
  async updateWorkLocation(
    @Param() params: WorkLocationIdParamDto,
    @Body() body: UpdateWorkLocationDto,
  ) {
    return toWorkLocation(await this.locations.update(activeCompanyId(), params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('org.work_location.manage')
  @ApiOperation({
    summary: 'Archive a work location',
    description: 'It leaves pickers and attendance matching; existing references keep it.',
  })
  @ZodResponse({ status: 200, type: WorkLocationDto, description: 'Archived.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.work_location.manage).`,
    404: NOT_FOUND,
    409: 'WORK_LOCATION_ALREADY_ARCHIVED.',
  })
  async archiveWorkLocation(@Param() params: WorkLocationIdParamDto) {
    return toWorkLocation(await this.locations.archive(activeCompanyId(), params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('org.work_location.manage')
  @ApiOperation({ summary: 'Restore an archived work location' })
  @ZodResponse({ status: 200, type: WorkLocationDto, description: 'Active again.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.work_location.manage).`,
    404: NOT_FOUND,
    409: 'WORK_LOCATION_NOT_ARCHIVED.',
  })
  async restoreWorkLocation(@Param() params: WorkLocationIdParamDto) {
    return toWorkLocation(await this.locations.restore(activeCompanyId(), params.id));
  }
}

export function toWorkLocation(row: WorkLocationRow) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    address: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    radiusM: row.radiusM,
    timezone: row.timezone,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

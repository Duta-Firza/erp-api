import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import {
  CreateLeaveTypeDto,
  LeaveIdParamDto,
  LeavePolicyPatchDto,
  LeaveSettingsDto,
  LeaveTypeDto,
  LeaveTypeListDto,
  LeaveTypeListQueryDto,
  LeaveTypeTemplateListDto,
  UpdateLeaveSettingsDto,
  UpdateLeaveTypeDto,
} from './leave-type.schemas';
import { LeaveTypesService } from './leave-types.service';

const TENANT =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN.';
const POLICY_ERRORS =
  'VALIDATION_FAILED with field errors: entitlement_required, balance_required, ' +
  'milestone_required, period_limit_incomplete, notice_and_backdate, attachment_threshold_mode.';

/** Leave types and policies (LEV-01, LEV-02). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave-types', version: '1' })
export class LeaveTypesController {
  constructor(private readonly types: LeaveTypesService) {}

  @Get()
  @RequirePermission('leave.type.read')
  @ApiOperation({
    summary: 'Leave types',
    description: 'Grouped by category, each with its policy, review state and usage counts.',
  })
  @ZodResponse({ status: 200, type: LeaveTypeListDto, description: 'The types.' })
  @ApiProblems({ 403: TENANT })
  async listLeaveTypes(@Query() query: LeaveTypeListQueryDto) {
    return this.types.list(activeCompanyId(), { includeArchived: query.includeArchived === true });
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('leave.type.manage')
  @ApiOperation({
    summary: 'Add a leave type',
    description:
      'From a template (`templateCode`) or a custom type with the LEV-02 defaults for every policy ' +
      'field not sent. Audited as leave_type · create.',
  })
  @ZodResponse({ status: 201, type: LeaveTypeDto, description: 'The type with its policy.' })
  @ApiProblems({
    403: TENANT,
    422: `LEAVE_TYPE_CODE_TAKEN (code or templateCode), LEAVE_TEMPLATE_UNKNOWN, ${POLICY_ERRORS}`,
  })
  async createLeaveType(@Body() body: CreateLeaveTypeDto) {
    const companyId = activeCompanyId();
    if (body.templateCode !== undefined) {
      return this.types.createFromTemplate(companyId, body.templateCode);
    }
    const { code, name, category, color, paid } = body;
    if (
      code === undefined ||
      name === undefined ||
      category === undefined ||
      color === undefined ||
      paid === undefined
    ) {
      throw new Error('The request schema requires the custom type fields');
    }
    return this.types.create(companyId, {
      code,
      name,
      category,
      color,
      paid,
      description: body.description,
      policy: body.policy,
    });
  }

  @Get(':id')
  @RequirePermission('leave.type.read')
  @ApiOperation({ summary: 'A leave type', description: 'With its policy and template code.' })
  @ZodResponse({ status: 200, type: LeaveTypeDto, description: 'The type.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND.' })
  async getLeaveType(@Param() params: LeaveIdParamDto) {
    return this.types.get(activeCompanyId(), params.id);
  }

  @Patch(':id')
  @RequirePermission('leave.type.manage')
  @ApiOperation({
    summary: 'Edit a leave type',
    description: 'Audited with a diff. Editing does not mark the type reviewed.',
  })
  @ZodResponse({ status: 200, type: LeaveTypeDto, description: 'The type.' })
  @ApiProblems({
    403: TENANT,
    404: 'NOT_FOUND.',
    422: 'LEAVE_TYPE_CODE_TAKEN (code), VALIDATION_FAILED.',
  })
  async updateLeaveType(@Param() params: LeaveIdParamDto, @Body() body: UpdateLeaveTypeDto) {
    return this.types.update(activeCompanyId(), params.id, body);
  }

  @Patch(':id/policy')
  @RequirePermission('leave.type.manage')
  @ApiOperation({
    summary: 'Edit a leave policy',
    description:
      'Any policy field. Applies to requests submitted afterwards and to the next ledger run; ' +
      'written entries never change.',
  })
  @ZodResponse({ status: 200, type: LeaveTypeDto, description: 'The type with its policy.' })
  @ApiProblems({
    403: TENANT,
    404: 'NOT_FOUND.',
    409: 'LEAVE_TYPE_IN_USE: the type has ledger entries, so its balance cannot be turned off.',
    422: POLICY_ERRORS,
  })
  async updateLeavePolicy(@Param() params: LeaveIdParamDto, @Body() body: LeavePolicyPatchDto) {
    return this.types.updatePolicy(activeCompanyId(), params.id, body);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('leave.type.manage')
  @ApiOperation({
    summary: 'Archive a leave type',
    description: 'It leaves the request form and the ledger jobs; pending requests continue.',
  })
  @ZodResponse({ status: 200, type: LeaveTypeDto, description: 'The type.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND.', 409: 'LEAVE_TYPE_ALREADY_ARCHIVED.' })
  async archiveLeaveType(@Param() params: LeaveIdParamDto) {
    return this.types.archive(activeCompanyId(), params.id);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('leave.type.manage')
  @ApiOperation({ summary: 'Restore a leave type', description: '"Pulihkan".' })
  @ZodResponse({ status: 200, type: LeaveTypeDto, description: 'The type.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND.', 409: 'LEAVE_TYPE_NOT_ARCHIVED.' })
  async restoreLeaveType(@Param() params: LeaveIdParamDto) {
    return this.types.restore(activeCompanyId(), params.id);
  }

  @Post(':id/mark-reviewed')
  @HttpCode(200)
  @RequirePermission('leave.type.manage')
  @ApiOperation({
    summary: 'Mark a leave type reviewed',
    description: '"Tandai sudah diverifikasi". Audited as leave_type · review.',
  })
  @ZodResponse({ status: 200, type: LeaveTypeDto, description: 'The type.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND.' })
  async markLeaveTypeReviewed(@Param() params: LeaveIdParamDto) {
    return this.types.markReviewed(activeCompanyId(), params.id);
  }
}

/** The templates a company can still add (LEV-01). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave-type-templates', version: '1' })
export class LeaveTypeTemplatesController {
  constructor(private readonly types: LeaveTypesService) {}

  @Get()
  @RequirePermission('leave.type.read')
  @ApiOperation({
    summary: 'Leave type templates',
    description:
      'Templates not in the company, plus those whose type is archived (archivedTypeId).',
  })
  @ZodResponse({ status: 200, type: LeaveTypeTemplateListDto, description: 'The templates.' })
  @ApiProblems({ 403: TENANT })
  async listLeaveTypeTemplates() {
    return this.types.templates(activeCompanyId());
  }
}

/** The company's leave settings (LEV-02). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave-settings', version: '1' })
export class LeaveSettingsController {
  constructor(private readonly settings: LeaveSettingsService) {}

  @Get()
  @RequirePermission('leave.type.read')
  @ApiOperation({ summary: 'Leave settings', description: 'With the basis and start-date locks.' })
  @ZodResponse({ status: 200, type: LeaveSettingsDto, description: 'The settings.' })
  @ApiProblems({ 403: TENANT })
  async getLeaveSettings() {
    return this.settings.view(activeCompanyId());
  }

  @Patch()
  @RequirePermission('leave.type.manage')
  @ApiOperation({ summary: 'Change the leave settings', description: 'Audited with a diff.' })
  @ZodResponse({ status: 200, type: LeaveSettingsDto, description: 'The settings.' })
  @ApiProblems({
    403: TENANT,
    409: 'LEAVE_YEAR_BASIS_LOCKED, LEAVE_START_DATE_LOCKED.',
    422: 'LEAVE_START_DATE_INVALID (more than a year from today), VALIDATION_FAILED.',
  })
  async updateLeaveSettings(@Body() body: UpdateLeaveSettingsDto) {
    return this.settings.update(activeCompanyId(), body);
  }
}

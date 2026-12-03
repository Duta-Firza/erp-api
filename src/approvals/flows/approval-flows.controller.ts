import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  ApprovalFlowDto,
  ApprovalFlowListDto,
  ApprovalFlowPreviewDto,
  ApprovalRequestTypesDto,
  PreviewApprovalFlowDto,
  RequestTypeParamDto,
  SaveApprovalFlowDto,
} from '../approval.schemas';
import { ApprovalHandlerRegistry, REQUEST_TYPE_MODULES } from '../engine/contract';
import { ApprovalDetailService } from '../instances/approval-detail.service';
import { ApprovalViewers } from '../instances/approval-viewers';
import { ApprovalFlowsService } from './approval-flows.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN.';

/** The registered request types (APR-01), for the flow settings and the "Ajukan" sheet. */
@ApiTags('approvals')
@TenantScoped()
@Controller({ path: 'approval-request-types', version: '1' })
export class ApprovalRequestTypesController {
  constructor(private readonly registry: ApprovalHandlerRegistry) {}

  @Get()
  @ApiOperation({
    summary: 'Approval request types',
    description:
      'The request types registered with the engine. Labels are i18n keys in the web app.',
  })
  @ZodResponse({ status: 200, type: ApprovalRequestTypesDto, description: 'The types.' })
  @ApiProblems({ 403: TENANT_PROBLEMS })
  listApprovalRequestTypes() {
    return this.registry.types().map((type) => ({ type, module: REQUEST_TYPE_MODULES[type] }));
  }
}

/** The company's approval flows (APR-01, "Alur persetujuan"). */
@ApiTags('approvals')
@TenantScoped()
@Controller({ path: 'approval-flows', version: '1' })
export class ApprovalFlowsController {
  constructor(
    private readonly flows: ApprovalFlowsService,
    private readonly viewers: ApprovalViewers,
    private readonly details: ApprovalDetailService,
  ) {}

  @Get()
  @RequirePermission('approvals.flow.read')
  @ApiOperation({
    summary: 'Approval flows',
    description:
      'Each registered type with its steps (labels in the caller’s language), `isDefault` while ' +
      'the built-in default is in use, and warnings for steps that would fall back today.',
  })
  @ZodResponse({ status: 200, type: ApprovalFlowListDto, description: 'The flows.' })
  @ApiProblems({ 403: TENANT_PROBLEMS })
  async listApprovalFlows() {
    const viewer = await this.viewers.current();
    return this.flows.list(activeCompanyId(), viewer.locale);
  }

  @Get(':requestType')
  @RequirePermission('approvals.flow.read')
  @ApiOperation({
    summary: 'One approval flow',
    description: 'With the named users and positions.',
  })
  @ZodResponse({ status: 200, type: ApprovalFlowDto, description: 'The flow.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 404: 'NOT_FOUND: unknown request type.' })
  async getApprovalFlow(@Param() params: RequestTypeParamDto) {
    const viewer = await this.viewers.current();
    return this.flows.get(
      activeCompanyId(),
      this.flows.requireType(params.requestType),
      viewer.locale,
    );
  }

  @Put(':requestType')
  @RequirePermission('approvals.flow.manage')
  @ApiOperation({
    summary: 'Save an approval flow',
    description:
      '1 to 5 steps, each with one resolver. Only new requests use it: pending ones keep their ' +
      'snapshot. Audited as approval_flow · update with a diff.',
  })
  @ZodResponse({ status: 200, type: ApprovalFlowDto, description: 'The saved flow.' })
  @ApiProblems({
    403: TENANT_PROBLEMS,
    404: 'NOT_FOUND: unknown request type.',
    422:
      'VALIDATION_FAILED with field errors: position_not_found, user_not_member, duplicate_step, ' +
      'too_many_steps, or a level outside 2–10.',
  })
  async saveApprovalFlow(@Param() params: RequestTypeParamDto, @Body() body: SaveApprovalFlowDto) {
    const viewer = await this.viewers.current();
    return this.flows.save(
      activeCompanyId(),
      this.flows.requireType(params.requestType),
      body,
      viewer.locale,
    );
  }

  @Post(':requestType/reset')
  @HttpCode(200)
  @RequirePermission('approvals.flow.manage')
  @ApiOperation({
    summary: 'Reset an approval flow',
    description: 'Back to the built-in default (one direct-manager step). Audited as a reset.',
  })
  @ZodResponse({ status: 200, type: ApprovalFlowDto, description: 'The flow.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 404: 'NOT_FOUND: unknown request type.' })
  async resetApprovalFlow(@Param() params: RequestTypeParamDto) {
    const viewer = await this.viewers.current();
    return this.flows.reset(
      activeCompanyId(),
      this.flows.requireType(params.requestType),
      viewer.locale,
    );
  }

  @Post(':requestType/preview')
  @HttpCode(200)
  @RequirePermission('approvals.flow.manage')
  @ApiOperation({
    summary: 'Try an approval flow',
    description:
      'Who would approve each step for an employee today, with the saved steps or the ones on ' +
      'screen. Nothing is stored.',
  })
  @ZodResponse({ status: 200, type: ApprovalFlowPreviewDto, description: 'Each step.' })
  @ApiProblems({
    403: TENANT_PROBLEMS,
    404: 'NOT_FOUND: unknown request type.',
    422: 'VALIDATION_FAILED (employee_not_found, or the flow errors of a save).',
  })
  async previewApprovalFlow(
    @Param() params: RequestTypeParamDto,
    @Body() body: PreviewApprovalFlowDto,
  ) {
    const steps = await this.flows.preview(
      activeCompanyId(),
      this.flows.requireType(params.requestType),
      body,
    );
    const refs = await this.details.userRefs(steps.flatMap((step) => step.approvers));
    return {
      steps: steps.map((step) => ({
        ...step,
        approvers: step.approvers.map(
          (userId) => refs.get(userId) ?? { userId, fullName: '—', avatarUrl: null },
        ),
      })),
    };
  }
}

import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  ApprovalDetailDto,
  ApprovalIdParamDto,
  ApprovalSummaryDto,
  ApproveDto,
  ReassignDto,
  RejectDto,
} from '../approval.schemas';
import { ApprovalEngineService } from '../engine/approval-engine.service';
import { ApprovalDetailService } from './approval-detail.service';
import { ApprovalViewers } from './approval-viewers';

const TENANT_PROBLEMS = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id).';
const DECIDED =
  'APPROVAL_ALREADY_DECIDED: the instance or the step is no longer pending; the body adds ' +
  '`approvalStatus` (approved, rejected or cancelled), `decidedBy` ({ fullName } or null) and ' +
  '`decidedAt`.';

/**
 * One approval instance (APR-01): its detail, the decisions, the generic withdraw and the
 * reassignment. Who may do what is checked here and in the engine from `approval_assignees`.
 */
@ApiTags('approvals')
@TenantScoped()
@Controller({ path: 'approvals', version: '1' })
export class ApprovalsController {
  constructor(
    private readonly engine: ApprovalEngineService,
    private readonly details: ApprovalDetailService,
    private readonly viewers: ApprovalViewers,
  ) {}

  @Get(':id')
  @ApiOperation({
    summary: 'An approval',
    description:
      'The requester, the card, the steps with their assignees, the history and what the caller ' +
      'may do. Visible to the requester, every current or past assignee and holders of ' +
      '`approvals.request.read`.',
  })
  @ZodResponse({ status: 200, type: ApprovalDetailDto, description: 'The approval.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 404: 'NOT_FOUND: no such approval you may see.' })
  async getApproval(@Param() params: ApprovalIdParamDto) {
    return this.details.detail(activeCompanyId(), params.id, await this.viewers.current());
  }

  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Approve a step',
    description:
      'As a pending assignee of `step`, with an optional note. The first decision wins. After ' +
      'the last step the request module’s handler runs in the same transaction and may refuse ' +
      'with its own code.',
  })
  @ZodResponse({ status: 200, type: ApprovalSummaryDto, description: 'The updated approval.' })
  @ApiProblems({
    403: `APPROVAL_NOT_APPROVER: you cannot decide this step. ${TENANT_PROBLEMS}`,
    404: 'NOT_FOUND: no such approval you may see.',
    409: `${DECIDED} The request module may answer its own code (for example LEAVE_BALANCE_INSUFFICIENT).`,
  })
  async approveApproval(@Param() params: ApprovalIdParamDto, @Body() body: ApproveDto) {
    const viewer = await this.viewers.current();
    await this.details.visible(activeCompanyId(), params.id, viewer);
    return this.engine.decide({
      instanceId: params.id,
      step: body.step,
      userId: viewer.userId,
      decision: 'approve',
      text: body.note ?? null,
    });
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Reject a request',
    description: 'As a pending assignee of `step`, with a reason of 5–500 characters.',
  })
  @ZodResponse({ status: 200, type: ApprovalSummaryDto, description: 'The updated approval.' })
  @ApiProblems({
    403: `APPROVAL_NOT_APPROVER: you cannot decide this step. ${TENANT_PROBLEMS}`,
    404: 'NOT_FOUND: no such approval you may see.',
    409: DECIDED,
    422: 'VALIDATION_FAILED (reason).',
  })
  async rejectApproval(@Param() params: ApprovalIdParamDto, @Body() body: RejectDto) {
    const viewer = await this.viewers.current();
    await this.details.visible(activeCompanyId(), params.id, viewer);
    return this.engine.decide({
      instanceId: params.id,
      step: body.step,
      userId: viewer.userId,
      decision: 'reject',
      text: body.reason,
    });
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Withdraw my request',
    description:
      'The requester cancels a pending request (`withdrawn`). The module’s handler runs.',
  })
  @ZodResponse({ status: 200, type: ApprovalSummaryDto, description: 'The updated approval.' })
  @ApiProblems({
    403: `APPROVAL_NOT_REQUESTER: only the requester may withdraw. ${TENANT_PROBLEMS}`,
    404: 'NOT_FOUND: no such approval you may see.',
    409: DECIDED,
  })
  async withdrawApproval(@Param() params: ApprovalIdParamDto) {
    const viewer = await this.viewers.current();
    const { relation } = await this.details.visible(activeCompanyId(), params.id, viewer);
    if (relation !== 'requester') {
      throw new ProblemException({
        status: 403,
        code: 'APPROVAL_NOT_REQUESTER',
        detail: 'Only the requester may withdraw this request.',
      });
    }
    return this.engine.cancel({
      instanceId: params.id,
      actor: { type: 'user', userId: viewer.userId },
      reason: 'withdrawn',
    });
  }

  @Post(':id/reassign')
  @HttpCode(200)
  @RequirePermission('approvals.request.manage')
  @ApiOperation({
    summary: 'Reassign the current step',
    description:
      'Replaces the current step’s approvers with 1–5 members of the company (not the requester), ' +
      'with a reason. Automatic re-resolution then leaves the step alone.',
  })
  @ZodResponse({ status: 200, type: ApprovalSummaryDto, description: 'The updated approval.' })
  @ApiProblems({
    403: `FORBIDDEN (needs approvals.request.manage). ${TENANT_PROBLEMS}`,
    404: 'NOT_FOUND: no such approval.',
    409: DECIDED,
    422: 'REASSIGN_TARGET_INVALID (userIds.N): the requester or a non-member. VALIDATION_FAILED.',
  })
  async reassignApproval(@Param() params: ApprovalIdParamDto, @Body() body: ReassignDto) {
    return this.engine.reassign({
      instanceId: params.id,
      step: body.step,
      userIds: body.userIds,
      reason: body.reason,
    });
  }
}

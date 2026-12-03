import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { OwnTransactions, TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import {
  activeCompanyId,
  currentRequestContext,
  currentUserId,
} from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { unauthenticated } from '../../iam/auth/auth.guard';
import { ApprovalViewers } from '../instances/approval-viewers';
import { ApprovalInboxService } from './approval-inbox.service';
import { BulkApprovalService } from './bulk-approval.service';
import {
  AllApprovalsQueryDto,
  ApprovalListDto,
  ApprovalsSummaryDto,
  BulkApproveDto,
  BulkApproveResultDto,
  InboxQueryDto,
  MineQueryDto,
  SelfApprovalsSummaryDto,
} from './inbox.schemas';

const TENANT_PROBLEMS = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id).';

/** The approvals inbox and lists (APR-02). */
@ApiTags('approvals')
@TenantScoped()
@Controller({ path: 'approvals', version: '1' })
export class ApprovalInboxController {
  constructor(
    private readonly inboxes: ApprovalInboxService,
    private readonly bulk: BulkApprovalService,
    private readonly viewers: ApprovalViewers,
  ) {}

  @Get('summary')
  @ApiOperation({
    summary: 'My approvals summary',
    description: 'My pending steps in this company, by type, and `canApprove` for the tab.',
  })
  @ZodResponse({ status: 200, type: ApprovalsSummaryDto, description: 'The counts.' })
  @ApiProblems({ 403: TENANT_PROBLEMS })
  async getApprovalsSummary() {
    const permissions = [...(currentRequestContext()?.tenant?.permissions.company ?? [])];
    return this.inboxes.summary(activeCompanyId(), await this.viewers.current(), permissions);
  }

  @Get('inbox')
  @ApiOperation({
    summary: 'My approvals inbox',
    description:
      '`pending` ("Menunggu"): the steps waiting for me, oldest first. `decided` ("Riwayat"): ' +
      'the steps I approved or rejected, newest first. Cards come from the request modules.',
  })
  @ZodResponse({ status: 200, type: ApprovalListDto, description: 'One page.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listApprovalInbox(@Query() query: InboxQueryDto) {
    return this.inboxes.inbox(activeCompanyId(), await this.viewers.current(), query);
  }

  @Get('mine')
  @ApiOperation({
    summary: 'My requests ("Pengajuan")',
    description: 'My own requests in this company across all types, newest first.',
  })
  @ZodResponse({ status: 200, type: ApprovalListDto, description: 'One page.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listMyApprovalRequests(@Query() query: MineQueryDto) {
    return this.inboxes.mine(activeCompanyId(), await this.viewers.current(), query);
  }

  @Get()
  @RequirePermission('approvals.request.read')
  @ApiOperation({
    summary: 'Every approval ("Semua")',
    description: 'Every instance in the company, newest first, with the admin filters.',
  })
  @ZodResponse({ status: 200, type: ApprovalListDto, description: 'One page.' })
  @ApiProblems({
    403: `FORBIDDEN (needs approvals.request.read). ${TENANT_PROBLEMS}`,
    422: 'INVALID_CURSOR or VALIDATION_FAILED.',
  })
  async listApprovals(@Query() query: AllApprovalsQueryDto) {
    return this.inboxes.all(activeCompanyId(), await this.viewers.current(), query);
  }

  @Post('bulk-approve')
  @HttpCode(200)
  @OwnTransactions()
  @ApiOperation({
    summary: 'Approve several steps',
    description:
      'Up to 50 items, each with the step it acts on and approved in its own transaction, with ' +
      'an optional shared note. Each item’s result: `approved` (the request is approved), ' +
      '`advanced` (it moved to the next step) or `failed` with the code and the reason in my ' +
      'language. There is no bulk reject.',
  })
  @ZodResponse({ status: 200, type: BulkApproveResultDto, description: 'Each item’s result.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 422: 'VALIDATION_FAILED (1 to 50 items).' })
  async bulkApproveApprovals(@Body() body: BulkApproveDto) {
    const results = await this.bulk.approve(
      activeCompanyId(),
      await this.viewers.current(),
      body.items,
      body.note ?? null,
    );
    return { results };
  }
}

/** Pending approvals in every company I can open, for the company switcher (APR-02). */
@ApiTags('approvals')
@Controller({ path: 'me/approvals', version: '1' })
export class MyApprovalsSummaryController {
  constructor(private readonly inboxes: ApprovalInboxService) {}

  @Get('summary')
  @ApiOperation({
    summary: 'My pending approvals per company',
    description:
      'Counts only, read in the self context, for the companies I can open. No `X-Company-Id`.',
  })
  @ZodResponse({ status: 200, type: SelfApprovalsSummaryDto, description: 'The counts.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async getMyApprovalsSummary() {
    const userId = currentUserId();
    if (userId === null) {
      throw unauthenticated();
    }
    return this.inboxes.selfSummary(userId);
  }
}

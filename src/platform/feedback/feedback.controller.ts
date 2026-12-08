import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  CreatedFeedbackDto,
  CreateFeedbackDto,
  FeedbackDetailDto,
  FeedbackIdParamDto,
  FeedbackListDto,
  FeedbackSummaryDto,
  ListFeedbackQueryDto,
  MyFeedbackListDto,
  MyFeedbackQueryDto,
  UpdateFeedbackDto,
} from './feedback.schemas';
import { FeedbackService } from './feedback.service';
import { FeedbackRateLimit } from './feedback-rate-limit';

/** "Kirim masukan" and "Masukan saya" (OPS-06): any signed-in user, no company context. */
@ApiTags('feedback')
@Controller({ version: '1' })
export class MyFeedbackController {
  constructor(
    private readonly feedback: FeedbackService,
    private readonly rateLimit: FeedbackRateLimit,
  ) {}

  @Post('feedback')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Send feedback',
    description:
      'A bug report, a suggestion or a question, with an optional screenshot (a completed ' +
      '`feedback_attachment` upload of yours from the last hour) and the context the app ' +
      'captures. The user agent comes from the request header. Every active Group Super Admin ' +
      'except you gets `feedback.received`. At most 5 an hour and 20 a day.',
  })
  @ZodResponse({ status: 201, type: CreatedFeedbackDto, description: 'Stored with status new.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED.',
    403: 'ORIGIN_NOT_ALLOWED.',
    422:
      'FEEDBACK_ATTACHMENT_INVALID (attachmentFileId): not your completed feedback upload from ' +
      'the last hour, or already attached. VALIDATION_FAILED (unknown fields, a route with a ' +
      'query string or fragment).',
    429: 'RATE_LIMITED: more than 5 items in an hour or 20 in a day. See Retry-After.',
    503: 'SERVICE_UNAVAILABLE: the counters cannot be read.',
  })
  async createFeedback(@Body() body: CreateFeedbackDto) {
    const userId = signedInUser();
    await this.rateLimit.consume(userId);
    try {
      return await this.feedback.create(body);
    } catch (error) {
      await this.rateLimit.release(userId);
      throw error;
    }
  }

  @Get('me/feedback')
  @ApiOperation({
    summary: 'My feedback',
    description: 'Your items, newest first, with their status. Never the internal note.',
  })
  @ZodResponse({ status: 200, type: MyFeedbackListDto, description: 'One page.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED.', 422: 'INVALID_CURSOR.' })
  listMyFeedback(@Query() query: MyFeedbackQueryDto) {
    return this.feedback.listMine(query);
  }
}

/** The feedback inbox for Group Super Admins (OPS-06). */
@ApiTags('group')
@Controller({ path: 'group/feedback', version: '1' })
export class GroupFeedbackController {
  constructor(private readonly feedback: FeedbackService) {}

  @Get()
  @RequirePermission('platform.feedback.read')
  @ApiOperation({
    summary: 'List feedback',
    description:
      'Newest first. `status` defaults to `new,in_review` ("Terbuka"); filter by category, the ' +
      'company that was active, and a creation range of at most a year.',
  })
  @ZodResponse({ status: 200, type: FeedbackListDto, description: 'One page.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs platform.feedback.read from a group role.',
    422: 'VALIDATION_FAILED (from: a reversed range or one longer than a year), INVALID_CURSOR.',
  })
  listFeedback(@Query() query: ListFeedbackQueryDto) {
    return this.feedback.list(query);
  }

  @Get('summary')
  @RequirePermission('platform.feedback.read')
  @ApiOperation({ summary: 'Count open feedback', description: 'For the navigation count.' })
  @ZodResponse({ status: 200, type: FeedbackSummaryDto, description: 'The counts.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs platform.feedback.read from a group role.' })
  getFeedbackSummary() {
    return this.feedback.summary();
  }

  @Get(':id')
  @RequirePermission('platform.feedback.read')
  @ApiOperation({
    summary: 'Get a feedback item',
    description:
      'The full message, the context, the reporter with their email, the internal note and the ' +
      'screenshot (a presigned URL valid for 5 minutes).',
  })
  @ZodResponse({ status: 200, type: FeedbackDetailDto, description: 'The item.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs platform.feedback.read from a group role.',
    404: 'NOT_FOUND.',
  })
  getFeedback(@Param() params: FeedbackIdParamDto) {
    return this.feedback.get(params.id);
  }

  @Patch(':id')
  @RequirePermission('platform.feedback.manage')
  @ApiOperation({
    summary: 'Update a feedback item',
    description:
      'The status (any status may follow any other) and the internal note (at most 2,000 ' +
      'characters; empty or null clears it). The first time an item becomes done, its reporter ' +
      'gets `feedback.resolved`.',
  })
  @ZodResponse({ status: 200, type: FeedbackDetailDto, description: 'The updated item.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs platform.feedback.manage from a group role. ORIGIN_NOT_ALLOWED.',
    404: 'NOT_FOUND.',
    422: 'VALIDATION_FAILED.',
  })
  updateFeedback(@Param() params: FeedbackIdParamDto, @Body() body: UpdateFeedbackDto) {
    return this.feedback.update(params.id, body);
  }
}

function signedInUser(): string {
  const userId = currentUserId();
  if (userId === null) {
    throw new Error('Feedback needs a signed-in user');
  }
  return userId;
}

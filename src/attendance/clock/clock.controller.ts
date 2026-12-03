import { Body, Controller, Get, Headers, HttpCode, Post, Query, Res } from '@nestjs/common';
import {
  ApiHeader,
  ApiNoContentResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  AttendanceConsentRequestDto,
  AttendanceEventListDto,
  AttendanceTodayDto,
  ClockEventRequestDto,
  ClockEventResultDto,
  MyEventsQueryDto,
} from './clock.schemas';
import { ClockService } from './clock.service';
import { toAttendanceEvent, toAttendanceToday } from './clock-response';

const TENANT_PROBLEMS = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const NOT_AN_EMPLOYEE = 'NOT_AN_EMPLOYEE: no active employment in this company';
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

/** The signed-in employee's own attendance (ATT-04). Session only: their own data. */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'me/attendance', version: '1' })
export class MyAttendanceController {
  constructor(private readonly clock: ClockService) {}

  @Get('today')
  @ApiOperation({
    summary: 'The Today card',
    description:
      'Server time, the attendance day, its schedule or holiday, the state, the open clock-in, ' +
      "the day's events, the policy fields the app needs and whether consent is required.",
  })
  @ZodResponse({ status: 200, type: AttendanceTodayDto, description: 'Today.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS}, or ${NOT_AN_EMPLOYEE} (hide the card).` })
  async getMyAttendanceToday() {
    return toAttendanceToday(await this.clock.today(activeCompanyId()));
  }

  @Get('events')
  @ApiOperation({
    summary: 'My clock events between two dates',
    description: 'By attendance day, oldest first, with coordinates. At most 31 days.',
  })
  @ZodResponse({ status: 200, type: AttendanceEventListDto, description: 'The events.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, or ${NOT_AN_EMPLOYEE}.`,
    422: 'DATE_RANGE_INVALID (field from), DATE_RANGE_TOO_LONG (field to), or VALIDATION_FAILED.',
  })
  async listMyAttendanceEvents(@Query() query: MyEventsQueryDto) {
    const events = await this.clock.ownEvents(activeCompanyId(), query);
    return { data: events.map(toAttendanceEvent) };
  }
}

/** Consent and clock events (ATT-04). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance', version: '1' })
export class ClockController {
  constructor(private readonly clock: ClockService) {}

  @Post('consent')
  @HttpCode(204)
  @RequirePermission('attendance.event.create')
  @ApiOperation({
    summary: 'Accept the location notice ("Saya mengerti")',
    description: 'Recorded once per version; a repeat changes nothing.',
  })
  @ApiNoContentResponse({ description: 'Recorded.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, FORBIDDEN (needs attendance.event.create), or ${NOT_AN_EMPLOYEE}.`,
    422: 'CONSENT_VERSION_INVALID (field version: not the current version).',
  })
  async acceptAttendanceConsent(@Body() body: AttendanceConsentRequestDto): Promise<void> {
    await this.clock.consent(activeCompanyId(), body.version);
  }

  @Post('events')
  @RequirePermission('attendance.event.create')
  @ApiOperation({
    summary: 'Clock in or out',
    description:
      'Stored with the server time (offline events: the corrected device time), the attendance ' +
      'day and timezone, the nearest active work location and the policy flags. The same ' +
      'Idempotency-Key and payload again answers 200 with the original event and stores nothing.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters, one per tap (keep it for a retry).',
  })
  @ZodResponse({ status: 201, type: ClockEventResultDto, description: 'Recorded.' })
  @ApiResponse({
    status: 200,
    type: ClockEventResultDto.Output,
    description: 'A replay: the original event, nothing stored.',
  })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, FORBIDDEN (needs attendance.event.create), or ${NOT_AN_EMPLOYEE}.`,
    409:
      'IDEMPOTENCY_KEY_REUSED (same key, another payload), CONSENT_REQUIRED, ' +
      'ALREADY_CLOCKED_IN, NOT_CLOCKED_IN, DAILY_EVENT_LIMIT (20 events per day), or ' +
      'OFFLINE_EVENT_CONFLICT (an offline event breaks the in/out order around its time).',
    422:
      'IDEMPOTENCY_KEY_REQUIRED, EMPLOYMENT_NOT_STARTED (joinDate), LOCATION_REQUIRED (field ' +
      'location), CLOCK_IN_TOO_EARLY (opensAt), NOTE_REQUIRED (field note; flags; online only), ' +
      'OFFLINE_NOT_ALLOWED, OFFLINE_EVENT_TOO_OLD (offlineMaxAgeHours), DEVICE_TIME_INVALID ' +
      '(more than 5 minutes in the future), or VALIDATION_FAILED.',
  })
  async createAttendanceEvent(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: ClockEventRequestDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (idempotencyKey === undefined || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new ProblemException({
        status: 422,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        detail: 'Send an Idempotency-Key header of 1 to 128 visible ASCII characters.',
      });
    }
    const result = await this.clock.record(activeCompanyId(), idempotencyKey, body);
    if (!result.created) {
      reply.status(200);
    }
    return { event: toAttendanceEvent(result.event), today: toAttendanceToday(result.today) };
  }
}

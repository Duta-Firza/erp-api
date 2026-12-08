import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiAcceptedResponse, ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Redis } from 'ioredis';
import { ZodResponse } from 'nestjs-zod';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { AccessService } from '../../iam/access/access.service';
import { unauthenticated } from '../../iam/auth/auth.guard';
import { UsersService } from '../../iam/users/users.service';
import { REDIS } from '../../redis/redis.module';
import {
  NotificationIdParamDto,
  NotificationListDto,
  NotificationListQueryDto,
  NotificationPreferenceListDto,
  PushConfigDto,
  PushSubscriptionIdDto,
  PushSubscriptionInputDto,
  PushSubscriptionListDto,
  ReadAllDto,
  ReadAllResultDto,
  UnreadCountDto,
  UpdatePreferencesDto,
} from './notification.schemas';
import { NotificationJobs } from './notification-jobs';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationReader } from './notification-reader';
import { PushSubscriptionsService, pushDisabled } from './push/push-subscriptions.service';

/** Test pushes per user and hour (PLT-04). */
export const TEST_PUSHES_PER_HOUR = 5;

function signedIn(): { userId: string; sessionId: string | null; userAgent: string | null } {
  const context = currentRequestContext();
  const actor = context?.actor;
  if (actor?.type !== 'user') {
    throw unauthenticated();
  }
  return {
    userId: actor.userId,
    sessionId: actor.sessionId,
    userAgent: context?.userAgent ?? null,
  };
}

/** At most 5 test pushes an hour per user, counted in Redis (fails closed with `503`). */
@Injectable()
export class TestPushRateLimit {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async consume(userId: string): Promise<void> {
    const key = `erp:push:test:${userId}`;
    let used: number;
    let ttl: number;
    try {
      const results = await this.redis.multi().incr(key).expire(key, 3600, 'NX').ttl(key).exec();
      const [incr, , ttlResult] = results ?? [];
      if (incr === undefined || incr[0] !== null || ttlResult === undefined) {
        throw incr?.[0] ?? new Error('Redis transaction was aborted');
      }
      used = Number(incr[1]);
      ttl = Number(ttlResult[1]);
    } catch {
      throw new ProblemException({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        detail: 'Test pushes cannot be sent right now.',
      });
    }
    if (used > TEST_PUSHES_PER_HOUR) {
      throw new ProblemException({
        status: 429,
        code: 'RATE_LIMITED',
        detail: `At most ${TEST_PUSHES_PER_HOUR} test notifications an hour.`,
        headers: { 'retry-after': String(Math.max(1, ttl)) },
      });
    }
  }
}

/** The signed-in user's notifications across companies (PLT-04). Session-only, self context. */
@ApiTags('notifications')
@Controller({ path: 'notifications', version: '1' })
export class NotificationsController {
  constructor(private readonly reader: NotificationReader) {}

  @Get()
  @ApiOperation({
    summary: 'My notifications',
    description:
      'Newest first, from the group level and every company the user can open (others are ' +
      'hidden), rendered in the user’s language. No `X-Company-Id`.',
  })
  @ZodResponse({ status: 200, type: NotificationListDto, description: 'One page.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.', 422: 'INVALID_CURSOR.' })
  async listNotifications(@Query() query: NotificationListQueryDto) {
    const { userId } = signedIn();
    return this.reader.list(userId, {
      unread: query.unread === true,
      limit: query.limit,
      cursor: query.cursor,
    });
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'My unread notifications', description: 'For the bell badge.' })
  @ZodResponse({ status: 200, type: UnreadCountDto, description: 'The count.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async getUnreadNotificationCount() {
    const { userId } = signedIn();
    return { count: await this.reader.unreadCount(userId) };
  }

  @Post('read-all')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Mark all as read',
    description: 'Every unread notification created up to `upTo`. Newer ones stay unread.',
  })
  @ZodResponse({ status: 200, type: ReadAllResultDto, description: 'How many changed.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.', 403: 'ORIGIN_NOT_ALLOWED.' })
  async markAllNotificationsRead(@Body() body: ReadAllDto) {
    const { userId } = signedIn();
    return { updated: await this.reader.markAllRead(userId, new Date(body.upTo)) };
  }

  @Post(':id/read')
  @HttpCode(204)
  @ApiOperation({ summary: 'Mark as read', description: 'Also `204` when it already is.' })
  @ApiNoContentResponse({ description: 'Read.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED.',
    404: 'NOT_FOUND: no such notification of yours.',
  })
  async markNotificationRead(@Param() params: NotificationIdParamDto): Promise<void> {
    const { userId } = signedIn();
    await this.reader.markRead(userId, params.id);
  }
}

/** Notification settings and push subscriptions of the signed-in user (PLT-04). */
@ApiTags('notifications')
@Controller({ path: 'me', version: '1' })
export class MyNotificationSettingsController {
  constructor(
    private readonly preferences: NotificationPreferencesService,
    private readonly subscriptions: PushSubscriptionsService,
    private readonly access: AccessService,
    private readonly users: UsersService,
    private readonly jobs: NotificationJobs,
    private readonly testLimit: TestPushRateLimit,
  ) {}

  @Get('notification-preferences')
  @ApiOperation({
    summary: 'My notification settings',
    description:
      'Every type I can receive, by category, with its email and push values and defaults. ' +
      'In-app is always on. The settings apply in every company.',
  })
  @ZodResponse({ status: 200, type: NotificationPreferenceListDto, description: 'The types.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async listMyNotificationPreferences() {
    const { userId } = signedIn();
    return this.preferences.list(userId, await this.access.isGroupSuperAdmin(userId));
  }

  @Put('notification-preferences')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change my notification settings',
    description: 'Omitted fields keep their value. Each change is audited.',
  })
  @ApiNoContentResponse({ description: 'Saved.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED.',
    422:
      'NOTIFICATION_TYPE_UNKNOWN (items.N.type), NOTIFICATION_EMAIL_LOCKED (items.N.email: this ' +
      'email cannot be turned off), or VALIDATION_FAILED.',
  })
  async updateMyNotificationPreferences(@Body() body: UpdatePreferencesDto): Promise<void> {
    const { userId } = signedIn();
    await this.preferences.update(userId, await this.access.isGroupSuperAdmin(userId), body.items);
  }

  @Put('push-subscriptions')
  @ApiOperation({
    summary: 'Register this device for push',
    description:
      'Stores the browser’s subscription for the current session (an endpoint registered before ' +
      'moves to this user). A user keeps at most 10; the oldest goes.',
  })
  @ZodResponse({ status: 200, type: PushSubscriptionIdDto, description: 'Stored.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED.',
    409: 'PUSH_DISABLED: the server has no VAPID keys.',
    422: 'PUSH_ENDPOINT_NOT_ALLOWED (endpoint): not HTTPS or not a known push service. VALIDATION_FAILED.',
  })
  async registerMyPushSubscription(@Body() body: PushSubscriptionInputDto) {
    const { userId, sessionId, userAgent } = signedIn();
    if (sessionId === null) {
      throw unauthenticated();
    }
    return { id: await this.subscriptions.upsert(userId, sessionId, userAgent, body) };
  }

  @Get('push-subscriptions')
  @ApiOperation({ summary: 'My push devices', description: 'Newest first.' })
  @ZodResponse({ status: 200, type: PushSubscriptionListDto, description: 'The devices.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async listMyPushSubscriptions() {
    const { userId, sessionId } = signedIn();
    const rows = await this.subscriptions.listOwn(userId);
    return rows.map((row) => ({
      id: row.id,
      device: row.device,
      createdAt: row.createdAt.toISOString(),
      lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
      current: row.sessionId === sessionId,
    }));
  }

  @Delete('push-subscriptions/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a push device', description: '"Nonaktifkan" or "Hapus".' })
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED.',
    404: 'NOT_FOUND: no such device of yours.',
  })
  async deleteMyPushSubscription(@Param() params: NotificationIdParamDto): Promise<void> {
    const { userId } = signedIn();
    await this.subscriptions.deleteOwn(userId, params.id);
  }

  @Post('push-subscriptions/:id/test')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Send a test push',
    description: 'One test notification to that device. At most 5 an hour.',
  })
  @ApiAcceptedResponse({ description: 'Queued.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED.',
    404: 'NOT_FOUND: no such device of yours.',
    409: 'PUSH_DISABLED: the server has no VAPID keys.',
    429: 'RATE_LIMITED: more than 5 test pushes this hour. See Retry-After.',
  })
  async sendMyTestPush(@Param() params: NotificationIdParamDto): Promise<void> {
    const { userId } = signedIn();
    if (!this.subscriptions.config().enabled) {
      throw pushDisabled();
    }
    const subscription = await this.subscriptions.findOwn(userId, params.id);
    await this.testLimit.consume(userId);
    const locale = (await this.users.findById(userId))?.locale ?? 'id';
    await this.jobs.push({
      subscriptionId: subscription.id,
      userId,
      type: 'test',
      ttlSeconds: 3600,
      message: {
        v: 1,
        id: null,
        title: locale === 'en' ? 'Test notification' : 'Notifikasi uji',
        body:
          locale === 'en'
            ? 'All set! Push notifications are working on this device.'
            : 'Sip! Notifikasi push sudah berfungsi di perangkat ini.',
        url: '/account/notifications',
        tag: `test:${subscription.id}`,
      },
    });
  }
}

/** The push configuration for the web app (PLT-04). */
@ApiTags('notifications')
@Controller({ path: 'push', version: '1' })
export class PushConfigController {
  constructor(private readonly subscriptions: PushSubscriptionsService) {}

  @Get('config')
  @ApiOperation({
    summary: 'Push configuration',
    description: 'Whether push is on, and the VAPID public key to subscribe with.',
  })
  @ZodResponse({ status: 200, type: PushConfigDto, description: 'The configuration.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  getPushConfig() {
    return this.subscriptions.config();
  }
}

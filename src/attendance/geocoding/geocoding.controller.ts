import { Body, Controller, HttpCode, Inject, Injectable, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Redis } from 'ioredis';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId, currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { REDIS } from '../../redis/redis.module';
import { GeocodingService } from './geocoding.service';

/** Suggestions from a pin per user and minute (ATT-05). */
export const SUGGESTIONS_PER_MINUTE = 30;

const reverseGeocodeSchema = z
  .strictObject({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  })
  .meta({ id: 'ReverseGeocodeRequest' });

const reverseGeocodeResultSchema = z
  .object({
    address: z.string().nullable().meta({
      description: 'A suggested address to edit before saving; null when no place is known.',
    }),
  })
  .meta({ id: 'ReverseGeocodeResult' });

class ReverseGeocodeDto extends createZodDto(reverseGeocodeSchema) {}
class ReverseGeocodeResultDto extends createZodDto(reverseGeocodeResultSchema) {}

function unavailable(): ProblemException {
  return new ProblemException({
    status: 503,
    code: 'GEOCODING_UNAVAILABLE',
    detail: 'Addresses cannot be looked up right now. Type the address.',
  });
}

/** At most 30 suggestions a minute per user, counted in Redis (fails closed with `503`). */
@Injectable()
export class GeocodingRateLimit {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async consume(userId: string): Promise<void> {
    const key = `erp:geocoding:reverse:${userId}`;
    let used: number;
    let ttl: number;
    try {
      const results = await this.redis.multi().incr(key).expire(key, 60, 'NX').ttl(key).exec();
      const [incr, , ttlResult] = results ?? [];
      if (incr === undefined || incr[0] !== null || ttlResult === undefined) {
        throw incr?.[0] ?? new Error('Redis transaction was aborted');
      }
      used = Number(incr[1]);
      ttl = Number(ttlResult[1]);
    } catch {
      throw unavailable();
    }
    if (used > SUGGESTIONS_PER_MINUTE) {
      throw new ProblemException({
        status: 429,
        code: 'RATE_LIMITED',
        detail: `At most ${SUGGESTIONS_PER_MINUTE} address suggestions a minute.`,
        headers: { 'retry-after': String(Math.max(1, ttl)) },
      });
    }
  }
}

/** Address suggestions for the work location form (ATT-05, "Isi alamat dari pin"). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'geocoding', version: '1' })
export class GeocodingController {
  constructor(
    private readonly geocoding: GeocodingService,
    private readonly limit: GeocodingRateLimit,
  ) {}

  @Post('reverse')
  @HttpCode(200)
  @RequirePermission('org.work_location.manage')
  @ApiOperation({
    summary: 'Suggest an address for a map pin',
    description:
      'Only the coordinates, rounded to about 11 m, go to the provider. Uses the company cache. ' +
      'Not audited (a read).',
  })
  @ZodResponse({ status: 200, type: ReverseGeocodeResultDto, description: 'The suggestion.' })
  @ApiProblems({
    403:
      'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN ' +
      '(needs org.work_location.manage).',
    422: 'VALIDATION_FAILED.',
    429: `RATE_LIMITED: ${SUGGESTIONS_PER_MINUTE} a minute per user (Retry-After).`,
    503: 'GEOCODING_UNAVAILABLE: no provider, or the provider failed. Type the address.',
  })
  async reverseGeocode(@Body() body: ReverseGeocodeDto) {
    if (!this.geocoding.available) {
      throw unavailable();
    }
    await this.limit.consume(currentUserId() ?? '');
    try {
      return {
        address: await this.geocoding.addressFor(activeCompanyId(), body.latitude, body.longitude),
      };
    } catch {
      throw unavailable();
    }
  }
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DbContext } from '../../db/db-context';
import { AuditService } from '../../platform/audit/audit.service';
import { REDIS } from '../../redis/redis.module';

const KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

/** `YYYY-MM-DD` of `now` in `timeZone`. */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Audits a Group Super Admin opening a company they are not a member of (ORG-03): `tenant · access`
 * at most once per session, company and local day (the company's timezone), deduplicated in Redis.
 * When Redis cannot answer, it writes the entry anyway: a duplicate is better than a gap.
 */
@Injectable()
export class TenantAccessAudit {
  private readonly logger = new Logger(TenantAccessAudit.name);

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly db: DbContext,
    private readonly audit: AuditService,
  ) {}

  async recordOncePerDay(input: {
    companyId: string;
    sessionId: string | null;
    timeZone: string;
    now?: Date;
  }): Promise<boolean> {
    const day = localDate(input.now ?? new Date(), input.timeZone);
    const key = `erp:tenant-access:${input.sessionId ?? 'none'}:${input.companyId}:${day}`;
    let first = true;
    try {
      first = (await this.redis.set(key, '1', 'EX', KEY_TTL_SECONDS, 'NX')) === 'OK';
    } catch (error) {
      this.logger.warn(
        `Tenant access dedupe unavailable, auditing anyway: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (!first) {
      return false;
    }
    await this.db.withTenant(input.companyId, () =>
      this.audit.record({
        entityType: 'tenant',
        entityId: input.companyId,
        action: 'access',
        metadata: { sessionId: input.sessionId, day },
      }),
    );
    return true;
  }
}

import { Controller, Get, Header, Inject } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../common/auth/public.decorator';
import { ApiProblems } from '../common/problem/api-problems.decorator';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { RequirePermission } from '../iam/access/require-permission.decorator';
import { ClientConfigDto, SystemStatusDto } from './monitoring.schemas';
import { SystemStatusService } from './system-status.service';

/**
 * The browser's monitoring configuration (OPS-04, ADR 0015), read at runtime so one build serves
 * every environment. Public and cacheable: it holds the browser DSN, a public key.
 */
@Public()
@ApiTags('platform')
@Controller({ path: 'client-config', version: '1' })
export class ClientConfigController {
  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  @ApiOperation({
    summary: "Get the browser's runtime configuration",
    description:
      'The environment and, when SENTRY_WEB_DSN is set, the browser Sentry DSN and its traces ' +
      'sample rate. Without a DSN the web loads no Sentry code.',
  })
  @ZodResponse({ status: 200, type: ClientConfigDto, description: 'The configuration.' })
  getClientConfig() {
    return {
      environment: this.env.APP_ENVIRONMENT,
      sentry:
        this.env.SENTRY_WEB_DSN === undefined
          ? null
          : {
              dsn: this.env.SENTRY_WEB_DSN,
              tracesSampleRate: this.env.SENTRY_WEB_TRACES_SAMPLE_RATE,
            },
    };
  }
}

/** "Status sistem" for Group Super Admins (OPS-04). */
@ApiTags('group')
@RequirePermission('platform.system_status.read')
@Controller({ path: 'group/system-status', version: '1' })
export class SystemStatusController {
  constructor(private readonly status: SystemStatusService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Get the system status',
    description:
      'The database, Redis, storage and SMTP, the worker, every queue and scheduled job, the ' +
      'versions and the integrations. Always 200: a failing dependency is reported as `down`. ' +
      'Each check times out after 2 seconds, and the result is cached for 10 seconds.',
  })
  @ZodResponse({ status: 200, type: SystemStatusDto, description: 'The status.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs platform.system_status.read from a group role.' })
  getSystemStatus() {
    return this.status.get();
  }
}

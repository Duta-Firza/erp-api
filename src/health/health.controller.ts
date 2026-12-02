import { Controller, Get, Header } from '@nestjs/common';
import { ApiExtraModels, ApiOperation, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../common/auth/public.decorator';
import { ProblemException } from '../common/problem/problem.exception';
import { PROBLEM_CONTENT_TYPE } from '../common/problem/problem.schema';
import { HealthResponseDto, ReadinessProblemDto, ReadinessResponseDto } from './health.schemas';
import { HealthService } from './health.service';

/** Unversioned probes under `/api/health`, for Docker, Caddy and uptime monitors. */
@Public()
@ApiTags('health')
@ApiExtraModels(ReadinessProblemDto)
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Liveness probe',
    description: 'Returns 200 while the API process is running. It checks no dependencies.',
  })
  @ZodResponse({ status: 200, type: HealthResponseDto, description: 'The API process is running.' })
  getHealth() {
    return { status: 'ok' as const };
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Readiness probe',
    description:
      'Checks the dependencies the API needs to serve requests: PostgreSQL (`select 1` as the ' +
      'runtime role) and Redis (`PING`).',
  })
  @ZodResponse({
    status: 200,
    type: ReadinessResponseDto,
    description: 'Every dependency answered.',
  })
  @ApiResponse({
    status: 503,
    description: 'At least one dependency is unavailable.',
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath(ReadinessProblemDto) } } },
  })
  async getHealthReady() {
    const { ready, checks } = await this.health.readiness();
    if (!ready) {
      throw new ProblemException({
        status: 503,
        code: 'NOT_READY',
        title: 'Service unavailable',
        detail: 'One or more dependencies are unavailable.',
        extensions: { checks },
      });
    }
    return { status: 'ok' as const, checks };
  }
}

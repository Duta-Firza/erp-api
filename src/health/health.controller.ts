import { Controller, Get, Header } from '@nestjs/common';
import { ApiExtraModels, ApiOperation, ApiResponse, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../common/auth/public.decorator';
import { ProblemException } from '../common/problem/problem.exception';
import { PROBLEM_CONTENT_TYPE } from '../common/problem/problem.schema';
import { WorkerDownProblemDto, WorkerHealthDto } from '../monitoring/monitoring.schemas';
import { HealthResponseDto, ReadinessProblemDto, ReadinessResponseDto } from './health.schemas';
import { HealthService, WORKER_HEARTBEAT_MAX_AGE_SECONDS } from './health.service';

/** Unversioned probes under `/api/health`, for Docker, Caddy and uptime monitors. */
@Public()
@ApiTags('health')
@ApiExtraModels(ReadinessProblemDto, WorkerDownProblemDto)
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

  @Get('worker')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Worker probe',
    description:
      'Returns 200 when a worker wrote its heartbeat to Redis in the last 90 seconds (OPS-04), ' +
      'for the external uptime monitor. Not part of readiness: the API serves requests without ' +
      'the worker.',
  })
  @ZodResponse({ status: 200, type: WorkerHealthDto, description: 'A worker is running.' })
  @ApiResponse({
    status: 503,
    description: 'WORKER_DOWN: no heartbeat in the last 90 seconds, or Redis did not answer.',
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath(WorkerDownProblemDto) } } },
  })
  async getWorkerHealth() {
    const lastHeartbeatSeconds = await this.health.lastWorkerHeartbeatSeconds();
    if (lastHeartbeatSeconds === null || lastHeartbeatSeconds > WORKER_HEARTBEAT_MAX_AGE_SECONDS) {
      throw new ProblemException({
        status: 503,
        code: 'WORKER_DOWN',
        title: 'Service unavailable',
        detail: 'No worker heartbeat in the last 90 seconds.',
        extensions: { lastHeartbeatSeconds },
      });
    }
    return { status: 'ok' as const, lastHeartbeatSeconds };
  }
}

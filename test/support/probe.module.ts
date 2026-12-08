import { Body, Controller, Get, Header, HttpCode, Module, Post, Query } from '@nestjs/common';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { Public } from '../../src/common/auth/public.decorator';
import { currentRequestContext } from '../../src/common/context/request-context';
import { ProblemException } from '../../src/common/problem/problem.exception';

/**
 * Test-only endpoints under /api/v1/test-probe. They exercise validation, serialization and error
 * mapping through the real application pipeline. They are never part of the public API.
 */
class ProbeBodyDto extends createZodDto(
  z.strictObject({
    name: z.string().min(1),
    age: z.int().min(0),
    address: z.strictObject({ city: z.string().min(1) }).optional(),
  }),
) {}

class ProbeQueryDto extends createZodDto(
  z.strictObject({ limit: z.coerce.number().int().min(1).max(100).optional() }),
) {}

class ProbeOutputDto extends createZodDto(z.object({ id: z.string(), name: z.string() })) {}

@Public()
@Controller({ path: 'test-probe', version: '1' })
class ProbeController {
  @Post('validation')
  @HttpCode(200)
  validate(@Body() body: ProbeBodyDto) {
    return body;
  }

  @Get('query')
  query(@Query() query: ProbeQueryDto) {
    return query;
  }

  @Get('crash')
  crash(): never {
    throw new Error('connection to db-internal:5432 failed for password=hunter2');
  }

  /** OPS-04: an unexpected error whose message quotes personal data, after reading a body. */
  @Post('crash')
  crashWithBody(@Body() body: unknown): never {
    const email = typeof body === 'object' && body !== null && 'email' in body ? body.email : '';
    throw new Error(`Could not notify ${String(email)} at 081234567890 near -6.200012,106.816666`);
  }

  @Get('cached')
  @Header('Cache-Control', 'public, max-age=300')
  cached() {
    return { cached: true };
  }

  /** OPS-07: a request slow enough for a low SLOW_REQUEST_MS. */
  @Get('slow')
  async slow() {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { ok: true };
  }

  @Get('problem')
  problem(): never {
    throw new ProblemException({ status: 409, code: 'PROBE_CONFLICT', detail: 'Probe conflict.' });
  }

  @Get('context')
  async context() {
    // Read after an await, as a service deep in a handler would.
    await new Promise((resolve) => setImmediate(resolve));
    const context = currentRequestContext();
    return {
      requestId: context?.requestId,
      ip: context?.ip,
      userAgent: context?.userAgent,
      actor: context?.actor.type,
    };
  }

  @Get('serialized')
  @ZodResponse({ type: ProbeOutputDto })
  serialized() {
    const row = { id: 'p-1', name: 'Probe', passwordHash: 'argon2id$secret' };
    return row;
  }
}

@Module({ controllers: [ProbeController] })
export class ProbeModule {}

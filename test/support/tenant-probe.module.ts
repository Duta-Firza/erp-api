import { Controller, Get, Module } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { TenantScoped } from '../../src/common/auth/tenant-scoped.decorator';
import { DbContext } from '../../src/db/db-context';

/**
 * Test-only tenant endpoint: reports the database context the handler runs in. Never part of the
 * public API.
 */
@TenantScoped()
@Controller({ path: 'test-tenant-probe', version: '1' })
class TenantProbeController {
  constructor(private readonly db: DbContext) {}

  @Get()
  async probe() {
    const result = await this.db.executor.execute<{ company: string | null; user: string | null }>(
      sql`select nullif(current_setting('app.company_id', true), '') as company,
                 nullif(current_setting('app.user_id', true), '') as user`,
    );
    return { context: this.db.current, settings: result.rows[0] };
  }
}

@Module({ controllers: [TenantProbeController] })
export class TenantProbeModule {}

import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DatabaseModule } from '../db/database.module';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { PlatformModule } from '../platform/platform.module';

/**
 * Root module of `pnpm cli`: the domain services without HTTP, Redis or queues. The CLI connects with
 * the runtime role (`DATABASE_URL`, erp_app) after the migrations have run.
 */
@Module({})
export class CliModule {
  static forRoot(env: AppEnv): DynamicModule {
    return {
      module: CliModule,
      imports: [
        ConfigModule.forRoot(env),
        DatabaseModule,
        PlatformModule,
        IamCoreModule,
        OrgCoreModule,
        PeopleCoreModule,
      ],
    };
  }
}

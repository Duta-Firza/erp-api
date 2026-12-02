import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { LifecycleLogger } from './common/lifecycle/lifecycle-logger';
import { ProblemDetailsFilter } from './common/problem/problem.filter';
import { ConfigModule } from './config/config.module';
import type { AppEnv } from './config/env';
import { DatabaseModule } from './db/database.module';
import { HealthModule } from './health/health.module';
import { loggingModule } from './logging/logging.module';
import { RedisModule } from './redis/redis.module';

/** Root module of the API process. */
@Module({})
export class AppModule {
  static forRoot(env: AppEnv): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(env),
        loggingModule('erp-api'),
        DatabaseModule,
        RedisModule,
        HealthModule,
      ],
      providers: [
        LifecycleLogger,
        // Validates @Body(), @Query() and @Param() against their zod DTOs (422 on failure).
        { provide: APP_PIPE, useClass: ZodValidationPipe },
        // Parses responses with the @ZodResponse schema, so no undeclared field leaks out.
        { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
      ],
    };
  }
}

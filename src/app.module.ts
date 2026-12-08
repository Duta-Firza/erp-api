import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { ApprovalsModule } from './approvals/approvals.module';
import { AttendanceModule } from './attendance/attendance.module';
import { RequestContextInterceptor } from './common/context/request-context.interceptor';
import { LifecycleLogger } from './common/lifecycle/lifecycle-logger';
import { ProblemDetailsFilter } from './common/problem/problem.filter';
import { ConfigModule } from './config/config.module';
import type { AppEnv } from './config/env';
import { DatabaseModule } from './db/database.module';
import { HealthModule } from './health/health.module';
import { PermissionGuard } from './iam/access/permission.guard';
import { AuthGuard } from './iam/auth/auth.guard';
import { OriginGuard } from './iam/auth/origin.guard';
import { IamModule } from './iam/iam.module';
import { queueRootModule } from './jobs/queue-root.module';
import { LeaveModule } from './leave/leave.module';
import { loggingModule } from './logging/logging.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { OrgModule } from './org/org.module';
import { TenantGuard } from './org/tenant/tenant.guard';
import { PeopleModule } from './people/people.module';
import { AuditViewerModule } from './platform/audit-viewer.module';
import { EmailModule } from './platform/email/email.module';
import { FeedbackModule } from './platform/feedback/feedback.module';
import { FilesModule } from './platform/files/files.module';
import { NotificationsModule } from './platform/notifications/notifications.module';
import { NotificationsCoreModule } from './platform/notifications/notifications-core.module';
import { PlatformModule } from './platform/platform.module';
import { StorageModule } from './platform/storage/storage.module';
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
        // BullMQ producers: the API enqueues jobs (emails, PLT-03) for the worker.
        queueRootModule(),
        PlatformModule,
        NotificationsCoreModule,
        EmailModule,
        StorageModule,
        HealthModule,
        IamModule,
        OrgModule,
        PeopleModule,
        AttendanceModule,
        ApprovalsModule,
        LeaveModule,
        AuditViewerModule,
        FilesModule,
        NotificationsModule,
        MonitoringModule,
        FeedbackModule,
      ],
      providers: [
        LifecycleLogger,
        // Global guards run in this order: Origin check (CSRF), authentication, tenant (ORG-03),
        // permission (IAM-05).
        { provide: APP_GUARD, useExisting: OriginGuard },
        { provide: APP_GUARD, useExisting: AuthGuard },
        { provide: APP_GUARD, useExisting: TenantGuard },
        { provide: APP_GUARD, useExisting: PermissionGuard },
        // Validates @Body(), @Query() and @Param() against their zod DTOs (422 on failure).
        { provide: APP_PIPE, useClass: ZodValidationPipe },
        // Parses responses with the @ZodResponse schema, so no undeclared field leaks out.
        { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
        // Runs handlers inside their request context (actor, request ID, IP, user agent).
        { provide: APP_INTERCEPTOR, useClass: RequestContextInterceptor },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
      ],
    };
  }
}

import { Module } from '@nestjs/common';
import { AuditLogService } from './audit/audit-log.service';
import { AuditLogsController, GroupAuditLogsController } from './audit/audit-logs.controller';

/** The audit log viewers (PLT-01), for the API only. */
@Module({
  controllers: [AuditLogsController, GroupAuditLogsController],
  providers: [AuditLogService],
})
export class AuditViewerModule {}

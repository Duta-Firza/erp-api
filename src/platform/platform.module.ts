import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit/audit.service';

/**
 * Shared platform services (PLT): the audit log today; file storage, email and notifications later.
 * Global, because every domain module records audit entries.
 */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class PlatformModule {}

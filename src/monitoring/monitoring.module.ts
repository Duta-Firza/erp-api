import { Module } from '@nestjs/common';
import { ClientConfigController, SystemStatusController } from './monitoring.controllers';
import { MonitoringCoreModule } from './monitoring-core.module';
import { QueueInspector } from './queue-inspector';
import { SystemStatusService } from './system-status.service';

/** OPS-04 monitoring in the API: the client configuration and "Status sistem". */
@Module({
  imports: [MonitoringCoreModule],
  controllers: [ClientConfigController, SystemStatusController],
  providers: [SystemStatusService, QueueInspector],
})
export class MonitoringModule {}

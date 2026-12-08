import { Module } from '@nestjs/common';
import { MonitoringCoreModule } from '../monitoring/monitoring-core.module';
import { HealthController } from './health.controller';
import { DatabaseHealthIndicator, RedisHealthIndicator } from './health.indicators';
import { HealthService } from './health.service';

@Module({
  imports: [MonitoringCoreModule],
  controllers: [HealthController],
  providers: [HealthService, DatabaseHealthIndicator, RedisHealthIndicator],
})
export class HealthModule {}

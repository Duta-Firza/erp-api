import { Module } from '@nestjs/common';
import { LeaveCoreModule } from './leave-core.module';
import {
  LeaveSettingsController,
  LeaveTypesController,
  LeaveTypeTemplatesController,
} from './types/leave-types.controller';

/** Leave (LEV) for the API. */
@Module({
  imports: [LeaveCoreModule],
  controllers: [LeaveTypesController, LeaveTypeTemplatesController, LeaveSettingsController],
})
export class LeaveModule {}

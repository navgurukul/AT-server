import { Module } from '@nestjs/common';
import { LeaveAllocationService } from './leave-allocation.service';
import { LeaveAllocationController } from './leave-allocation.controller';
import { LeavePolicyService } from './leave-policy.service';
import { CalendarModule } from '../calendar/calendar.module';

@Module({
  imports: [CalendarModule],
  controllers: [LeaveAllocationController],
  providers: [LeaveAllocationService, LeavePolicyService],
  exports: [LeaveAllocationService, LeavePolicyService],
})
export class LeaveAllocationModule {}

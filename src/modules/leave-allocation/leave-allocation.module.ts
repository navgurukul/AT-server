import { Module } from '@nestjs/common';
import { LeaveAllocationService } from './leave-allocation.service';
import { LeaveAllocationController } from './leave-allocation.controller';
import { LeaveYearEndService } from './leave-year-end.service';

@Module({
  controllers: [LeaveAllocationController],
  providers: [LeaveAllocationService, LeaveYearEndService],
  exports: [LeaveAllocationService],
})
export class LeaveAllocationModule {}

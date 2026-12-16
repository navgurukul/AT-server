import { BadRequestException, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { LeaveAllocationService } from './leave-allocation.service';
import { LeavePolicyService } from './leave-policy.service';

@ApiTags('leave-allocation')
@Controller('leave-allocation')
export class LeaveAllocationController {
  constructor(
    private readonly leaveAllocationService: LeaveAllocationService,
    private readonly leavePolicyService: LeavePolicyService,
  ) {}

  /**
   * What the leave policy job would change if it ran now, or on another day: ?on=2028-01-01 shows
   * the next year-end. Changes nothing.
   */
  @Get('policy/preview')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async previewPolicy(@Query('on') on?: string) {
    if (on && (!/^\d{4}-\d{2}-\d{2}$/.test(on) || Number.isNaN(Date.parse(on)))) {
      throw new BadRequestException('on must be a date, like 2028-01-01');
    }
    return this.leavePolicyService.run({ dryRun: true, on });
  }

  /** Runs the leave policy job now instead of tonight. */
  @Post('policy/run')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async runPolicy() {
    return this.leavePolicyService.run({ dryRun: false });
  }

  @Post('initialize/:userId')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async initialize(@Param('userId', ParseIntPipe) userId: number) {
    return this.leaveAllocationService.initialize(userId);
  }
}

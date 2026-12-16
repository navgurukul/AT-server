import { Controller, Get, Param, ParseIntPipe, Post } from '@nestjs/common';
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

  /** What the leave policy job would change if it ran now. Changes nothing. */
  @Get('policy/preview')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async previewPolicy() {
    return this.leavePolicyService.run({ dryRun: true });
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

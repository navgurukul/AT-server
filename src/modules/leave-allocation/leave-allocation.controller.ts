import { Controller, Get, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { LeaveAllocationService } from './leave-allocation.service';
import { LeaveYearEndService } from './leave-year-end.service';

@ApiTags('leave-allocation')
@Controller('leave-allocation')
export class LeaveAllocationController {
  constructor(
    private readonly leaveAllocationService: LeaveAllocationService,
    private readonly leaveYearEndService: LeaveYearEndService,
  ) {}

  @Post('initialize/:userId')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async initialize(@Param('userId', ParseIntPipe) userId: number) {
    return this.leaveAllocationService.initialize(userId);
  }

  /** Status of a leave year-end run (scheduled / running / completed / failed) and its report. */
  @Get('year-end/:year')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async getYearEndStatus(@Param('year', ParseIntPipe) year: number) {
    return this.leaveYearEndService.getStatus(year);
  }

  /** Dry run: computes the full report and rolls everything back. */
  @Get('year-end/:year/preview')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async previewYearEnd(@Param('year', ParseIntPipe) year: number) {
    return this.leaveYearEndService.run(year, { dryRun: true });
  }

  /** Run now (e.g. after a failed run). Users already processed for the year are skipped. */
  @Post('year-end/:year/run')
  @Roles('admin', 'super_admin')
  @Permissions('leave:create:any')
  async runYearEnd(@Param('year', ParseIntPipe) year: number) {
    return this.leaveYearEndService.run(year, { dryRun: false });
  }
}

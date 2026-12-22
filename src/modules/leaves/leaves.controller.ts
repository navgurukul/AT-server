import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Patch,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
  ValidationPipe,
} from "@nestjs/common";
import { FileInterceptor, FilesInterceptor } from "@nestjs/platform-express";
import { ApiBody, ApiConsumes, ApiQuery, ApiTags } from "@nestjs/swagger";

import { Permissions } from "../../common/decorators/permissions.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AuthenticatedUser } from "../../common/types/authenticated-user.interface";
import { CreateLeaveRequestDto } from "./dto/create-leave-request.dto";
import { CreateLeaveForUserDto } from "./dto/create-leave-for-user.dto";
import { ReviewLeaveRequestDto } from "./dto/review-leave-request.dto";
import { BulkReviewLeaveIdsDto } from "./dto/bulk-review-leave-ids.dto";
import { GrantCompOffDto } from "./dto/grant-comp-off.dto";
import { RevokeCompOffDto } from "./dto/revoke-comp-off.dto";
import { UpdateAllocatedLeaveDto } from "./dto/update-allocated-leave.dto";
import { LeavesService } from "./leaves.service";

const CREATE_LEAVE_MULTIPART_SCHEMA_SELF = {
  type: "object",
  properties: {
    leaveTypeId: { type: "integer", example: 1 },
    startDate: { type: "string", format: "date" },
    endDate: { type: "string", format: "date" },
    hours: { type: "number" },
    reason: { type: "string" },
    courseOrProgrammeName: { type: "string" },
    durationType: {
      type: "string",
      enum: ["half_day", "full_day", "custom"],
    },
    halfDaySegment: {
      type: "string",
      enum: ["first_half", "second_half"],
    },
    relationship: {
      type: "string",
      enum: ["parent", "child", "other_immediate_family_member"],
    },
    relationshipDetails: { type: "string" },
    document: {
      type: "array",
      items: { type: "string", format: "binary" },
      description: "Supporting document(s) for selected leave types.",
    },
  },
};

const CREATE_LEAVE_MULTIPART_SCHEMA_ADMIN = {
  type: "object",
  properties: {
    leaveTypeId: { type: "integer", example: 1 },
    startDate: { type: "string", format: "date" },
    endDate: { type: "string", format: "date" },
    hours: { type: "number" },
    reason: { type: "string" },
    courseOrProgrammeName: { type: "string" },
    durationType: {
      type: "string",
      enum: ["half_day", "full_day", "custom"],
    },
    halfDaySegment: {
      type: "string",
      enum: ["first_half", "second_half"],
    },
    relationship: {
      type: "string",
      enum: ["parent", "child", "other_immediate_family_member"],
    },
    relationshipDetails: { type: "string" },
    userId: { type: "integer", example: 1 },
    document: {
      type: "array",
      items: { type: "string", format: "binary" },
      description: "Supporting document(s) for selected leave types.",
    },
  },
};

/** Leave year from `?year=` or the year of `?date=YYYY-MM-DD`; undefined means "current year". */
function parseLeaveYear(year?: string, date?: string): number | undefined {
  if (year !== undefined && year !== "") {
    if (!/^\d{4}$/.test(year)) {
      throw new BadRequestException("year must be a 4-digit year");
    }
    return Number(year);
  }
  if (date !== undefined && date !== "") {
    if (!/^\d{4}-\d{2}-\d{2}/.test(date)) {
      throw new BadRequestException("date must be YYYY-MM-DD");
    }
    return Number(date.slice(0, 4));
  }
  return undefined;
}

@ApiTags("leaves")
@Controller("leaves")
export class LeavesController {
  constructor(private readonly leavesService: LeavesService) {}

  @Get("balances")
  @ApiQuery({ name: "year", required: false, description: "Leave year (default: current year)" })
  @ApiQuery({ name: "date", required: false, description: "YYYY-MM-DD; balances for this date's leave year" })
  @Permissions("leave:view:self")
  getBalances(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("year") year?: string,
    @Query("date") date?: string
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.listBalances(user.id, parseLeaveYear(year, date));
  }

  @Get("leave-year")
  @Permissions("leave:view:self")
  getLeaveYear(@CurrentUser() user: AuthenticatedUser | undefined) {
    if (!user) {
      return null;
    }
    return this.leavesService.getLeaveYearInfo(user.orgId);
  }

  @Get("balances/employee")
  @Permissions("leave:view:team")
  getEmployeeBalancesByEmail(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("email") email?: string,
    @Query("year") year?: string,
    @Query("date") date?: string
  ) {
    if (!user) {
      return null;
    }

    if (!email || !email.trim()) {
      throw new BadRequestException("email is required");
    }

    return this.leavesService.listBalancesForActorByEmail(
      user,
      email,
      parseLeaveYear(year, date)
    );
  }

  @Get("requests")
  @ApiQuery({ name: "state", required: false })
  @ApiQuery({ name: "managerId", required: false })
  @Permissions("leave:view:team")
  listRequests(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("state") state?: string,
    @Query("managerId") managerId?: string
  ) {
    const normalizedState =
      state && ["pending", "approved", "rejected", "cancelled"].includes(state)
        ? (state as "pending" | "approved" | "rejected" | "cancelled")
        : undefined;

    return this.leavesService.listLeaveRequests({
      actor: user,
      state: normalizedState,
      managerId: managerId ? Number.parseInt(managerId, 10) : undefined,
      excludeUserId: user?.id,
    });
  }

  @Get("types")
  @ApiQuery({ name: "year", required: false, description: "Leave year (default: current year)" })
  @ApiQuery({ name: "date", required: false, description: "YYYY-MM-DD; types available for this date's leave year" })
  @Permissions("leave:view:self")
  listLeaveTypes(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("year") year?: string,
    @Query("date") date?: string
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.listLeaveTypes(user.orgId, parseLeaveYear(year, date));
  }

  @Post("requests")
  @Permissions("leave:create:self")
  @ApiConsumes("multipart/form-data")
  @ApiBody({ schema: CREATE_LEAVE_MULTIPART_SCHEMA_SELF })
  @UseInterceptors(FilesInterceptor("document", 10))
  requestLeave(
    @Body() payload: CreateLeaveRequestDto,
    @CurrentUser() user: AuthenticatedUser | undefined,
    @UploadedFiles() documents?: Array<{ buffer: Buffer; originalname: string; mimetype: string; size: number }>,
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.createLeaveRequest(
      user.id,
      user.orgId,
      payload,
      undefined,
      documents,
    );
  }

  @Get("my-requests")
  @Permissions("leave:view:self")
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  listMyRequests(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("from") from?: string,
    @Query("to") to?: string
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.listUserLeaveHistory(user.id, user.orgId, {
      from: from ?? undefined,
      to: to ?? undefined,
    });
  }

  @Get("comp-offs")
  @ApiQuery({ name: "email", required: false })
  @ApiQuery({ name: "workDate", required: false })
  @ApiQuery({ name: "holidayType", required: false })
  @ApiQuery({ name: "status", required: false })
  @Permissions("leave:view:team")
  listCompOffCredits(
    @Query("userId") userId: string | undefined,
    @Query("email") email: string | undefined,
    @Query("workDate") workDate: string | undefined,
    @Query("holidayType") holidayType: string | undefined,
    @Query("status")
    status:
      | "pending"
      | "granted"
      | "expired"
      | "revoked"
      | "availed"
      | "partial_availed"
      | "warning"
      | undefined,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.listCompOffCredits(actor, {
      userId: userId ? Number.parseInt(userId, 10) : undefined,
      email,
      workDate,
      holidayType,
      status,
    });
  }

  @Get("my-comp-offs")
  @ApiQuery({ name: "workDate", required: false })
  @ApiQuery({ name: "holidayType", required: false })
  @ApiQuery({ name: "status", required: false })
  @Permissions("leave:view:self")
  listMyCompOffCredits(
    @CurrentUser() actor: AuthenticatedUser | undefined,
    @Query("workDate") workDate?: string,
    @Query("holidayType") holidayType?: string,
    @Query("status")
    status:
      | "pending"
      | "granted"
      | "expired"
      | "revoked"
      | "availed"
      | "partial_availed"
      | "warning"
      | undefined = undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.listMyCompOffCredits(actor, {
      workDate,
      holidayType,
      status,
    });
  }

  @Delete("requests/:id")
  @Permissions("leave:create:self")
  deleteMyLeaveRequest(
    @Param("id", ParseIntPipe) requestId: number,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.userDeleteLeaveRequest(actor, requestId);
  }

  @Post("comp-offs")
  @Permissions("leave:approve:team")
  grantCompOff(
    @Body() payload: GrantCompOffDto,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.grantCompOffCredit(actor, payload);
  }

  @Post("comp-offs/:id/revoke")
  @Permissions("leave:approve:team")
  revokeCompOff(
    @Param("id", ParseIntPipe) creditId: number,
    @Body() payload: RevokeCompOffDto,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.revokeCompOffCredit(actor, creditId, payload);
  }

  @Post("requests/:id/approve")
  @Permissions("leave:approve:team")
  approveRequest(
    @Param("id", ParseIntPipe) requestId: number,
    @Body() payload: ReviewLeaveRequestDto,
    @CurrentUser() user: AuthenticatedUser | undefined
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.reviewLeaveRequest(
      requestId,
      "approve",
      payload,
      user
    );
  }

  @Post("requests/:id/reject")
  @Permissions("leave:approve:team")
  rejectRequest(
    @Param("id", ParseIntPipe) requestId: number,
    @Body() payload: ReviewLeaveRequestDto,
    @CurrentUser() user: AuthenticatedUser | undefined
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.reviewLeaveRequest(
      requestId,
      "reject",
      payload,
      user
    );
  }

  // Alternate bulk approve using body payload (simpler for clients)
  @Post("requests/approve")
  @Permissions("leave:approve:team")
  bulkApproveBody(
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }))
    payload: BulkReviewLeaveIdsDto,
    @CurrentUser() user: AuthenticatedUser | undefined
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.bulkReviewLeaveRequests(
      payload,
      "approve",
      user
    );
  }

  @Post("requests/reject")
  @Permissions("leave:approve:team")
  bulkRejectBody(
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }))
    payload: BulkReviewLeaveIdsDto,
    @CurrentUser() user: AuthenticatedUser | undefined
  ) {
    if (!user) {
      return null;
    }
    return this.leavesService.bulkReviewLeaveRequests(
      payload,
      "reject",
      user
    );
  }

  // @Post("requests/bulk/approve")
  // @Permissions("leave:approve:team")
  // bulkApprove(
  //   @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }))
  //   payload: BulkReviewLeaveIdsDto,
  //   @CurrentUser() user: AuthenticatedUser | undefined
  // ) {
  //   return this.leavesService.bulkReviewLeaveRequests(
  //     payload,
  //     "approve",
  //     user?.id ?? 0
  //   );
  // }

  // @Post("requests/bulk/reject")
  // @Permissions("leave:approve:team")
  // bulkReject(
  //   @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }))
  //   payload: BulkReviewLeaveIdsDto,
  //   @CurrentUser() user: AuthenticatedUser | undefined
  // ) {
  //   return this.leavesService.bulkReviewLeaveRequests(
  //     payload,
  //     "reject",
  //     user?.id ?? 0
  //   );
  // }

  @Post("admin/apply")
  @Permissions("leave:create:any")
  @Roles("admin", "super_admin")
  @ApiConsumes("multipart/form-data")
  @ApiBody({ schema: CREATE_LEAVE_MULTIPART_SCHEMA_ADMIN })
  @UseInterceptors(FilesInterceptor("document", 10))
  applyLeaveForUser(
    @Body() payload: CreateLeaveForUserDto,
    @CurrentUser() actor: AuthenticatedUser | undefined,
    @UploadedFiles() documents?: Array<{ buffer: Buffer; originalname: string; mimetype: string; size: number }>,
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.createLeaveRequestForUser(actor, payload, documents);
  }

  @Patch("admin/requests/:id")
  @Permissions("leave:create:any")
  @Roles("admin", "super_admin")
  editLeaveRequestForAnyEmployee(
    @Param("id", ParseIntPipe) requestId: number,
    @Body() payload: CreateLeaveRequestDto,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.adminEditLeaveRequest(actor, requestId, payload);
  }

  @Delete("admin/requests/:id")
  @Permissions("leave:create:any")
  @Roles("admin", "super_admin")
  deleteApprovedLeaveForAnyEmployee(
    @Param("id", ParseIntPipe) requestId: number,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }
    return this.leavesService.adminDeleteApprovedLeaveRequest(actor, requestId);
  }

  @Patch("admin/balances/allocated")
  @Permissions("leave:create:any")
  @Roles("admin", "super_admin")
  updateAllocatedLeaveForAnyEmployee(
    @Body() payload: UpdateAllocatedLeaveDto,
    @CurrentUser() actor: AuthenticatedUser | undefined
  ) {
    if (!actor) {
      return null;
    }

    return this.leavesService.adminUpdateAllocatedLeave(actor, payload);
  }
}

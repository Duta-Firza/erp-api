import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { AttendancePolicyService, type AttendancePolicyView } from './attendance-policy.service';
import { AttendancePolicyDto, UpdateAttendancePolicyDto } from './policy.schemas';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';

/** The active company's attendance policy (ATT-03). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance-policy', version: '1' })
export class AttendancePolicyController {
  constructor(private readonly policies: AttendancePolicyService) {}

  @Get()
  @RequirePermission('attendance.policy.read')
  @ApiOperation({
    summary: "Read the company's attendance policy",
    description: 'The defaults when the company never had a policy row.',
  })
  @ZodResponse({ status: 200, type: AttendancePolicyDto, description: 'The policy.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs attendance.policy.read).` })
  async getAttendancePolicy() {
    return toAttendancePolicy(await this.policies.get(activeCompanyId()));
  }

  @Patch()
  @RequirePermission('attendance.policy.update')
  @ApiOperation({
    summary: "Update the company's attendance policy",
    description:
      'Applies to clock events received afterwards; stored events are never re-flagged. ' +
      'Audited with a diff.',
  })
  @ZodResponse({ status: 200, type: AttendancePolicyDto, description: 'The updated policy.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.policy.update).`,
    422:
      'LOCATION_MODE_NOT_AVAILABLE (field locationMode: enforce), ATTENDANCE_START_DATE_INVALID ' +
      '(field attendanceStartDate: in the future), or VALIDATION_FAILED.',
  })
  async updateAttendancePolicy(@Body() body: UpdateAttendancePolicyDto) {
    return toAttendancePolicy(await this.policies.update(activeCompanyId(), body));
  }
}

function toAttendancePolicy(view: AttendancePolicyView) {
  return {
    ...view.policy,
    flaggedArrangements: [...view.policy.flaggedArrangements],
    updatedAt: view.updatedAt?.toISOString() ?? null,
  };
}

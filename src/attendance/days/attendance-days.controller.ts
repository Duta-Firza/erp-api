import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { AttendanceRecomputeService } from './attendance-recompute.service';
import { RecomputeAcceptedDto, RecomputeDaysDto } from './day.schemas';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';

/** Recomputing attendance days on request (ATT-07). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance/days', version: '1' })
export class AttendanceDaysController {
  constructor(private readonly recompute: AttendanceRecomputeService) {}

  @Post('recompute')
  @HttpCode(202)
  @RequirePermission('attendance.day.recompute')
  @ApiOperation({
    summary: 'Recompute attendance days ("Hitung ulang absensi")',
    description:
      'The employees (all when absent) over the range are recomputed in the background. ' +
      'Audited as attendance_day · recompute.',
  })
  @ZodResponse({ status: 202, type: RecomputeAcceptedDto, description: 'Queued.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.day.recompute).`,
    422:
      'DATE_RANGE_INVALID (field from), DATE_RANGE_TOO_LONG (field to, over 93 days), ' +
      'EMPLOYEE_NOT_FOUND (field employeeIds), or VALIDATION_FAILED.',
  })
  async recomputeAttendanceDays(@Body() body: RecomputeDaysDto) {
    return this.recompute.request(activeCompanyId(), body);
  }
}

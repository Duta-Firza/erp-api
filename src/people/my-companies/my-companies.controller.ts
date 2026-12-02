import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { EmploymentSummaryView } from '../employees/employee-reader';
import { MyCompanyListDto } from './my-companies.schemas';
import { MyCompaniesService } from './my-companies.service';

function toEmploymentSummary(view: EmploymentSummaryView) {
  const { employee } = view;
  return {
    id: employee.id,
    employeeNo: employee.employeeNo,
    status: employee.status,
    employmentType: employee.employmentType,
    department: view.department,
    primaryPosition: view.primaryPosition,
    joinDate: employee.joinDate,
    endDate: employee.endDate,
    endReason: employee.endReason,
  };
}

/** The signed-in user's companies (PPL-02). */
@ApiTags('me')
@Controller({ path: 'me/companies', version: '1' })
export class MyCompaniesController {
  constructor(private readonly myCompanies: MyCompaniesService) {}

  @Get()
  @ApiOperation({
    summary: 'My companies',
    description:
      'The companies of `GET /me` (ordered by code), each with the roles held there, the ' +
      'active employment summary and the ended employments ("Riwayat"). Nothing about companies ' +
      'the user cannot open.',
  })
  @ZodResponse({ status: 200, type: MyCompanyListDto, description: 'The companies.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async listMyCompanies() {
    const items = await this.myCompanies.list();
    return {
      data: items.map((item) => ({
        company: {
          id: item.company.id,
          code: item.company.code,
          displayName: item.company.displayName,
          brandColor: item.company.brandColor,
          logoUrl: item.logoUrl,
        },
        roles: item.roles,
        isDefault: item.isDefault,
        employment: item.employment === null ? null : toEmploymentSummary(item.employment),
        endedEmployments: item.endedEmployments.map(toEmploymentSummary),
      })),
    };
  }
}

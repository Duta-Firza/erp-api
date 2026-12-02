import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  AddEmployeePositionDto,
  CreatedEmployeeDto,
  CreateEmployeeDto,
  EmployeeDto,
  EmployeeEmailLookupDto,
  EmployeeEmailLookupRequestDto,
  EmployeeIdParamDto,
  EmployeeListDto,
  EmployeePositionParamDto,
  EndEmployeePositionDto,
  EndEmploymentDto,
  ListEmployeesQueryDto,
  UpdateEmployeeDto,
} from './employee.schemas';
import { EmployeeReader } from './employee-reader';
import { toEmployee, toEmployeeSummary } from './employee-response';
import { EmployeesService } from './employees.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';
const READ = `${TENANT_PROBLEMS} (needs people.employee.read).`;
const MANAGE = `${TENANT_PROBLEMS} (needs people.employee.manage).`;
const NOT_FOUND = 'NOT_FOUND: no such employee in this company.';
const REFERENCES =
  'DEPARTMENT_NOT_FOUND or DEPARTMENT_ARCHIVED (departmentId), WORK_LOCATION_NOT_FOUND or ' +
  'WORK_LOCATION_ARCHIVED (workLocationId), MANAGER_INVALID or MANAGER_CYCLE ' +
  '(managerEmployeeId), CONTRACT_END_DATE_INVALID (contractEndDate)';

/** The active company's employees (PPL-01). */
@ApiTags('employees')
@TenantScoped()
@Controller({ path: 'employees', version: '1' })
export class EmployeesController {
  constructor(
    private readonly employees: EmployeesService,
    private readonly reader: EmployeeReader,
  ) {}

  @Get()
  @RequirePermission('people.employee.read')
  @ApiOperation({
    summary: 'List employees',
    description:
      'Ordered by name, with the department and the active primary position. ' +
      '`managerEmployeeId` lists the direct reports of one employee.',
  })
  @ZodResponse({ status: 200, type: EmployeeListDto, description: 'One page.' })
  @ApiProblems({ 403: READ })
  async listEmployees(@Query() query: ListEmployeesQueryDto) {
    const page = await this.reader.list(activeCompanyId(), query);
    return { data: page.data.map(toEmployeeSummary), nextCursor: page.nextCursor };
  }

  @Post('email-lookup')
  @HttpCode(200)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Check an email before adding an employee',
    description:
      'Whether the email has no account, an account that would be linked, or an active ' +
      'employment here already; with the account name for the last two. Never reveals other ' +
      'companies. The email goes in the body, so it stays out of access logs.',
  })
  @ZodResponse({ status: 200, type: EmployeeEmailLookupDto, description: 'The lookup result.' })
  @ApiProblems({ 403: MANAGE, 422: 'VALIDATION_FAILED: not an email address.' })
  async lookupEmployeeEmail(@Body() body: EmployeeEmailLookupRequestDto) {
    return this.employees.lookupEmail(activeCompanyId(), body.email);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Add an employee',
    description:
      'Creates an account without a password for a new email, or links the existing account ' +
      '(linkedExistingAccount; its person data is kept). Never reveals other companies.',
  })
  @ZodResponse({ status: 201, type: CreatedEmployeeDto, description: 'Created.' })
  @ApiProblems({
    403: MANAGE,
    409: 'EMPLOYEE_ALREADY_ACTIVE: the person already has an active employment here.',
    422:
      `EMPLOYEE_NO_TAKEN (employeeNo), ${REFERENCES}, POSITION_NOT_FOUND or POSITION_ARCHIVED ` +
      '(positions.N.positionId), or VALIDATION_FAILED.',
  })
  async createEmployee(@Body() body: CreateEmployeeDto) {
    const { employee, linkedExistingAccount } = await this.employees.create(
      activeCompanyId(),
      body,
    );
    return { ...toEmployee(employee), linkedExistingAccount };
  }

  @Get(':id')
  @RequirePermission('people.employee.read')
  @ApiOperation({ summary: 'Get an employee with positions and manager' })
  @ZodResponse({ status: 200, type: EmployeeDto, description: 'The employee.' })
  @ApiProblems({ 403: READ, 404: NOT_FOUND })
  async getEmployee(@Param() params: EmployeeIdParamDto) {
    return toEmployee(await this.employees.get(activeCompanyId(), params.id));
  }

  @Patch(':id')
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Update an employee',
    description: 'Employment fields, and fullName and phone while personDataEditable.',
  })
  @ZodResponse({ status: 200, type: EmployeeDto, description: 'The updated employee.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    409: 'EMPLOYEE_ENDED, or PERSON_DATA_LOCKED (the person manages their own data).',
    422: `EMPLOYEE_NO_TAKEN (employeeNo), ${REFERENCES}, JOIN_DATE_INVALID, or VALIDATION_FAILED.`,
  })
  async updateEmployee(@Param() params: EmployeeIdParamDto, @Body() body: UpdateEmployeeDto) {
    return toEmployee(await this.employees.update(activeCompanyId(), params.id, body));
  }

  @Post(':id/positions')
  @HttpCode(201)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Add a position to an employee',
    description: 'At most one active primary position, plus any number of concurrent ones.',
  })
  @ZodResponse({ status: 201, type: EmployeeDto, description: 'The employee.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    409: 'EMPLOYEE_ENDED, PRIMARY_POSITION_EXISTS, or POSITION_ALREADY_HELD.',
    422: 'POSITION_NOT_FOUND or POSITION_ARCHIVED (positionId), or VALIDATION_FAILED.',
  })
  async addEmployeePosition(
    @Param() params: EmployeeIdParamDto,
    @Body() body: AddEmployeePositionDto,
  ) {
    return toEmployee(await this.employees.addPosition(activeCompanyId(), params.id, body));
  }

  @Post(':id/positions/:employeePositionId/end')
  @HttpCode(200)
  @RequirePermission('people.employee.manage')
  @ApiOperation({ summary: "End one of an employee's positions", description: 'Kept as history.' })
  @ZodResponse({ status: 200, type: EmployeeDto, description: 'The employee.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such employee or position record.',
    409: 'EMPLOYEE_POSITION_ALREADY_ENDED.',
    422: 'POSITION_END_DATE_INVALID (endDate before the start date), or VALIDATION_FAILED.',
  })
  async endEmployeePosition(
    @Param() params: EmployeePositionParamDto,
    @Body() body: EndEmployeePositionDto,
  ) {
    return toEmployee(
      await this.employees.endPosition(
        activeCompanyId(),
        params.id,
        params.employeePositionId,
        body.endDate,
      ),
    );
  }

  @Post(':id/end')
  @HttpCode(200)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'End an employment',
    description:
      'An end date today or earlier (company timezone) ends it at once: open positions end, ' +
      'department-head assignments are cleared and the person loses access unless they hold a ' +
      'company role. A later date is closed by the daily job the day after.',
  })
  @ZodResponse({ status: 200, type: EmployeeDto, description: 'The employee.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    409: 'EMPLOYEE_HAS_REPORTS (with activeReports; send reassignReportsTo), or EMPLOYEE_ENDED.',
    422:
      'EMPLOYEE_END_DATE_INVALID (endDate before the join date), MANAGER_INVALID or ' +
      'MANAGER_CYCLE (reassignReportsTo), or VALIDATION_FAILED.',
  })
  async endEmployment(@Param() params: EmployeeIdParamDto, @Body() body: EndEmploymentDto) {
    return toEmployee(await this.employees.end(activeCompanyId(), params.id, body));
  }
}

/** The signed-in user's own employee record in the active company (PPL-01). */
@ApiTags('me')
@TenantScoped()
@Controller({ path: 'me/employment', version: '1' })
export class MyEmploymentController {
  constructor(private readonly employees: EmployeesService) {}

  @Get()
  @ApiOperation({
    summary: 'My employment in the active company',
    description: 'Read-only: the active record, or the latest ended one. Needs X-Company-Id.',
  })
  @ZodResponse({ status: 200, type: EmployeeDto, description: 'The own employee record.' })
  @ApiProblems({
    403: 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id).',
    404: 'NOT_FOUND: no employee record in this company.',
  })
  async getMyEmployment() {
    return toEmployee(await this.employees.own(activeCompanyId()));
  }
}

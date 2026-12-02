import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../access/require-permission.decorator';
import { GroupRoleAssignmentsService } from './group-role-assignments.service';
import {
  CreateGroupRoleAssignmentDto,
  GroupRoleAssignmentDto,
  GroupRoleAssignmentListDto,
  IdParamDto,
  ListGroupRoleAssignmentsQueryDto,
} from './role.schemas';

@ApiTags('group')
@RequirePermission('iam.group_role_assignment.manage')
@Controller({ path: 'group/role-assignments', version: '1' })
export class GroupRoleAssignmentsController {
  constructor(private readonly assignments: GroupRoleAssignmentsService) {}

  @Get()
  @ApiOperation({ summary: 'List group role holders' })
  @ZodResponse({ status: 200, type: GroupRoleAssignmentListDto, description: 'One page.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs iam.group_role_assignment.manage.' })
  listGroupRoleAssignments(@Query() query: ListGroupRoleAssignmentsQueryDto) {
    return this.assignments.list(query);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Assign a group role' })
  @ZodResponse({ status: 201, type: GroupRoleAssignmentDto, description: 'Assigned.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs iam.group_role_assignment.manage.',
    409: 'ROLE_ALREADY_ASSIGNED: the user already holds the role.',
    422: 'USER_NOT_FOUND (field userId), or VALIDATION_FAILED.',
  })
  createGroupRoleAssignment(@Body() body: CreateGroupRoleAssignmentDto) {
    return this.assignments.assign(body.userId, body.roleCode);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a group role assignment' })
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs iam.group_role_assignment.manage.',
    404: 'NOT_FOUND: no such assignment.',
    409: 'LAST_SUPER_ADMIN: the last Group Super Admin cannot be removed.',
  })
  async deleteGroupRoleAssignment(@Param() params: IdParamDto): Promise<void> {
    await this.assignments.remove(params.id);
  }
}

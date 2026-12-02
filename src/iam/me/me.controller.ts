import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { unauthenticated } from '../auth/auth.guard';
import { UsersService } from '../users/users.service';
import { MeResponseDto } from './me.schemas';

@ApiTags('me')
@Controller({ path: 'me', version: '1' })
export class MeController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @ApiOperation({
    summary: 'The signed-in user',
    description:
      'Profile, group roles and permissions, and the companies the user can open. ' +
      'Display only: the API enforces every permission itself.',
  })
  @ZodResponse({ status: 200, type: MeResponseDto, description: 'The signed-in user.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async getMe() {
    const userId = currentUserId();
    const user = userId === null ? undefined : await this.users.findById(userId);
    if (user === undefined) {
      throw unauthenticated();
    }
    // Group roles and permissions arrive with IAM-05, companies with ORG-03.
    return {
      user: this.users.toSummary(user),
      groupRoles: [],
      groupPermissions: [],
      companies: [],
    };
  }
}

import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { unauthenticated } from '../auth/auth.guard';
import {
  MySessionListDto,
  RevokedSessionsDto,
  SessionIdParamDto,
  toSessionView,
} from './session.schemas';
import { SessionsService } from './sessions.service';

function currentSession(): { userId: string; sessionId: string } {
  const actor = currentRequestContext()?.actor;
  if (actor?.type !== 'user' || actor.sessionId === null) {
    throw unauthenticated();
  }
  return { userId: actor.userId, sessionId: actor.sessionId };
}

/** The signed-in user's own sessions and devices (IAM-04). */
@ApiTags('me')
@Controller({ path: 'me/sessions', version: '1' })
export class MySessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Get()
  @ApiOperation({
    summary: 'My sessions',
    description:
      'Active sessions (not revoked, not expired): the current one first, then by last ' +
      'activity. The device comes from the stored user agent.',
  })
  @ZodResponse({ status: 200, type: MySessionListDto, description: 'The sessions.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async listMySessions() {
    const { userId, sessionId } = currentSession();
    const rows = await this.sessions.activeOf(userId);
    const sorted = [
      ...rows.filter((row) => row.id === sessionId),
      ...rows.filter((row) => row.id !== sessionId),
    ];
    return {
      data: sorted.map((row) => ({ ...toSessionView(row), current: row.id === sessionId })),
    };
  }

  @Post('revoke-others')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign out every other device',
    description: 'Revokes every session except this one.',
  })
  @ZodResponse({ status: 200, type: RevokedSessionsDto, description: 'The count.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
  })
  async revokeMyOtherSessions() {
    const { userId, sessionId } = currentSession();
    return { revoked: await this.sessions.revokeOthers(userId, sessionId) };
  }

  @Post(':id/revoke')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Sign out one of my other devices',
    description: 'Its next request answers 401.',
  })
  @ApiNoContentResponse({ description: 'Signed out.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    404: 'NOT_FOUND: no such active session of yours.',
    422: 'CURRENT_SESSION: this is the current session; sign out instead.',
  })
  async revokeMySession(@Param() params: SessionIdParamDto): Promise<void> {
    const { userId, sessionId } = currentSession();
    await this.sessions.revokeOwn(userId, params.id, sessionId);
  }
}

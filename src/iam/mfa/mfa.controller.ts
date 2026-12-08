import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { AccountRateLimiter } from '../accounts/account-rate-limiter';
import { unauthenticated } from '../auth/auth.guard';
import { RateLimiterUnavailableError } from '../auth/login-rate-limiter';
import { UsersService } from '../users/users.service';
import {
  MfaConfirmDto,
  MfaReauthDto,
  MfaSetupDto,
  MyMfaDto,
  RecoveryCodesDto,
} from './mfa.schemas';
import { MfaService } from './mfa.service';
import { MfaEnrollmentService } from './mfa-enrollment.service';
import { MfaReauth } from './mfa-reauth';
import { MfaRequirement, mfaSetupRequired } from './mfa-requirement';
import { MfaSetupAllowed } from './mfa-setup-allowed.decorator';

/** Setups a user may start per hour (OPS-05). */
const SETUPS_PER_HOUR = 10;

const REAUTH_PROBLEMS =
  'CURRENT_PASSWORD_REQUIRED (currentPassword): the sign-in is older than 10 minutes. ' +
  'CURRENT_PASSWORD_INVALID (currentPassword).';
const REAUTH_LOCK =
  'TOO_MANY_ATTEMPTS: too many wrong passwords (shared with the password change).';

function signedIn(): { userId: string; sessionId: string } {
  const actor = currentRequestContext()?.actor;
  if (actor?.type !== 'user' || actor.sessionId === null) {
    throw unauthenticated();
  }
  return { userId: actor.userId, sessionId: actor.sessionId };
}

@ApiTags('me')
@Controller({ path: 'me/mfa', version: '1' })
export class MfaController {
  constructor(
    private readonly mfa: MfaService,
    private readonly enrollment: MfaEnrollmentService,
    private readonly requirement: MfaRequirement,
    private readonly reauth: MfaReauth,
    private readonly users: UsersService,
    private readonly limiter: AccountRateLimiter,
  ) {}

  @Get()
  @MfaSetupAllowed()
  @ApiOperation({
    summary: 'My two-step verification',
    description:
      'Whether 2FA is on, since when, whether a role requires it, the recovery codes left, and ' +
      'whether 2FA changes need the password now (OPS-05). Allowed for a session that must set up ' +
      '2FA first.',
  })
  @ZodResponse({ status: 200, type: MyMfaDto, description: 'My 2FA.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async getMyMfa() {
    const { userId, sessionId } = signedIn();
    const [row, required, reauthRequired] = await Promise.all([
      this.mfa.activeOf(userId),
      this.requirement.isRequiredForSignedInUser(userId),
      this.reauth.required(sessionId),
    ]);
    const enabled = row !== undefined;
    return {
      enabled,
      required,
      setupRequired: mfaSetupRequired({ enforced: this.requirement.enforced, required, enabled }),
      enforced: this.requirement.enforced,
      enabledAt: row?.enabledAt?.toISOString() ?? null,
      recoveryCodesRemaining: enabled ? await this.mfa.recoveryCodesRemaining(userId) : null,
      reauthRequired,
    };
  }

  @Post('totp/setup')
  @HttpCode(200)
  @MfaSetupAllowed()
  @ApiOperation({
    summary: 'Start setting up two-step verification',
    description:
      'Starts (or restarts) a setup with a new secret, valid for 15 minutes: the key, the ' +
      'otpauth URI and its QR code, shown only here. Needs the password unless the session signed ' +
      'in less than 10 minutes ago. At most 10 per hour. Allowed for a session that must set up ' +
      '2FA first.',
  })
  @ZodResponse({ status: 200, type: MfaSetupDto, description: 'The new setup.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    409: 'MFA_ALREADY_ENABLED: 2FA is already on.',
    422: `${REAUTH_PROBLEMS} VALIDATION_FAILED.`,
    429: `${REAUTH_LOCK} RATE_LIMITED: more than 10 setups this hour. See Retry-After.`,
    503: 'SERVICE_UNAVAILABLE: Redis cannot be reached.',
  })
  async startMfaSetup(@Body() body: MfaReauthDto) {
    const { userId, sessionId } = signedIn();
    await this.reauth.ensure(userId, sessionId, body.currentPassword);
    await this.limitSetups(userId);
    const user = await this.users.findById(userId);
    if (user === undefined) {
      throw unauthenticated();
    }
    const setup = await this.enrollment.startSetup(user);
    return { ...setup, expiresAt: setup.expiresAt.toISOString() };
  }

  @Post('totp/confirm')
  @HttpCode(200)
  @MfaSetupAllowed()
  @ApiOperation({
    summary: 'Confirm the setup',
    description:
      'Checks a code of the new secret. 2FA becomes active, this session counts as verified, ' +
      'every other session of the user is signed out, and ten recovery codes are returned, once ' +
      '(earlier ones stop working). Five wrong codes or 15 minutes end the setup.',
  })
  @ZodResponse({ status: 200, type: RecoveryCodesDto, description: '2FA is on.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    409:
      'MFA_ALREADY_ENABLED. MFA_SETUP_NOT_STARTED: no setup, it expired, or the fifth wrong ' +
      'code ended it (start again).',
    422: 'MFA_CODE_INVALID (code): a wrong code, with attemptsLeft. VALIDATION_FAILED.',
  })
  async confirmMfaSetup(@Body() body: MfaConfirmDto) {
    const { userId, sessionId } = signedIn();
    return { recoveryCodes: await this.enrollment.confirmSetup(userId, sessionId, body.code) };
  }

  @Post('recovery-codes')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Create new recovery codes',
    description:
      'Replaces the recovery codes with ten new ones, returned once; the old ones stop working. ' +
      'Needs the password unless the session signed in less than 10 minutes ago.',
  })
  @ZodResponse({ status: 200, type: RecoveryCodesDto, description: 'The new codes.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    409: 'MFA_NOT_ENABLED: 2FA is off.',
    422: `${REAUTH_PROBLEMS} VALIDATION_FAILED.`,
    429: REAUTH_LOCK,
    503: 'SERVICE_UNAVAILABLE: Redis cannot be reached.',
  })
  async regenerateMyRecoveryCodes(@Body() body: MfaReauthDto) {
    const { userId, sessionId } = signedIn();
    await this.reauth.ensure(userId, sessionId, body.currentPassword);
    return { recoveryCodes: await this.enrollment.regenerateRecoveryCodes(userId) };
  }

  @Post('disable')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Turn two-step verification off',
    description:
      'Deletes the secret and the recovery codes; sessions stay. Refused while a role requires ' +
      '2FA. Needs the password unless the session signed in less than 10 minutes ago.',
  })
  @ApiNoContentResponse({ description: '2FA is off.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    409: 'MFA_NOT_ENABLED: 2FA is off. MFA_REQUIRED_FOR_ROLE: a role requires it.',
    422: `${REAUTH_PROBLEMS} VALIDATION_FAILED.`,
    429: REAUTH_LOCK,
    503: 'SERVICE_UNAVAILABLE: Redis cannot be reached.',
  })
  async disableMyMfa(@Body() body: MfaReauthDto): Promise<void> {
    const { userId, sessionId } = signedIn();
    const required =
      this.requirement.enforced && (await this.requirement.isRequiredForSignedInUser(userId));
    await this.reauth.ensure(userId, sessionId, body.currentPassword);
    await this.enrollment.disable(userId, required);
  }

  /** At most 10 setups per user per hour (`429 RATE_LIMITED`); Redis down: `503`. */
  private async limitSetups(userId: string): Promise<void> {
    try {
      const [count] = await this.limiter.hit([
        { key: `erp:mfa:user:${userId}:setups`, limit: SETUPS_PER_HOUR, windowSeconds: 3600 },
      ]);
      if (count?.over === true) {
        throw new ProblemException({
          status: 429,
          code: 'RATE_LIMITED',
          detail: 'Too many setups started this hour. Try again later.',
          headers: { 'retry-after': String(count.retryAfterSeconds) },
        });
      }
    } catch (error) {
      if (error instanceof RateLimiterUnavailableError) {
        throw new ProblemException({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'Setting up two-step verification is temporarily unavailable.',
          cause: error,
        });
      }
      throw error;
    }
  }
}

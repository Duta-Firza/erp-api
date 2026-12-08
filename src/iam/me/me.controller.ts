import { Body, Controller, Get, HttpCode, Patch, Post, Put } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { fieldProblem } from '../../common/problem/problems';
import { OpenableCompanies, usableDefaultCompany } from '../../org/tenant/openable-companies';
import { FilesService } from '../../platform/storage/files.service';
import { CompanyCapabilities } from '../access/company-capabilities';
import { PasswordChangeThrottle } from '../accounts/password-change-throttle';
import { PasswordsService } from '../accounts/passwords.service';
import { unauthenticated } from '../auth/auth.guard';
import { ChangePasswordDto } from '../auth/auth.schemas';
import { MfaService } from '../mfa/mfa.service';
import { MfaRequirement, mfaSetupRequired } from '../mfa/mfa-requirement';
import { MfaSetupAllowed } from '../mfa/mfa-setup-allowed.decorator';
import { UsersService } from '../users/users.service';
import { MeResponseDto, MeUserDto, SetDefaultCompanyDto, UpdateMeDto } from './me.schemas';

@ApiTags('me')
@Controller({ path: 'me', version: '1' })
export class MeController {
  constructor(
    private readonly users: UsersService,
    private readonly openable: OpenableCompanies,
    private readonly passwords: PasswordsService,
    private readonly changeThrottle: PasswordChangeThrottle,
    private readonly files: FilesService,
    private readonly capabilities: CompanyCapabilities,
    private readonly mfa: MfaService,
    private readonly mfaRequirement: MfaRequirement,
  ) {}

  @Get()
  @MfaSetupAllowed()
  @ApiOperation({
    summary: 'The signed-in user',
    description:
      'Profile, group roles and permissions, the companies the user can open, and the 2FA state ' +
      '(OPS-05). Display only: the API enforces every permission itself. Allowed for a session ' +
      'that must set up 2FA first.',
  })
  @ZodResponse({ status: 200, type: MeResponseDto, description: 'The signed-in user.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async getMe() {
    const userId = currentUserId();
    const user = userId === null ? undefined : await this.users.findById(userId);
    if (user === undefined) {
      throw unauthenticated();
    }
    const own = await this.openable.ofUser(user.id);
    const usable = usableDefaultCompany(
      user.defaultCompanyId,
      own.companies.map((item) => item.company.id),
    );
    if (usable.clear) {
      await this.users.setDefaultCompany(user.id, null, { reason: 'default_company_unavailable' });
    }
    const [mfaEnabled, mfaRequired] = await Promise.all([
      this.mfa.isEnabled(user.id),
      this.mfaRequirement.isRequiredForSignedInUser(user.id),
    ]);
    const flags = await this.capabilities.flags(
      user.id,
      own.companies.map((item) => ({ companyId: item.company.id, permissions: item.permissions })),
    );
    return {
      user: await this.users.profile(user),
      groupRoles: own.groupRoles.map((role) => role.code).sort(),
      groupPermissions: [...own.groupPermissions].sort(),
      defaultCompanyId: usable.defaultCompanyId,
      mfa: {
        enabled: mfaEnabled,
        required: mfaRequired,
        setupRequired: mfaSetupRequired({
          enforced: this.mfaRequirement.enforced,
          required: mfaRequired,
          enabled: mfaEnabled,
        }),
      },
      companies: await Promise.all(
        own.companies.map(async ({ company, roles, permissions }) => ({
          id: company.id,
          code: company.code,
          displayName: company.displayName,
          brandColor: company.brandColor,
          logoUrl: await this.files.imageUrl(company.logoFileId, 'company_logo', company.id),
          status: company.status,
          roles,
          permissions,
          canApprove: flags.get(company.id)?.canApprove ?? false,
        })),
      ),
    };
  }

  @Put('default-company')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Set my default company',
    description:
      'The company `/` opens on a device without a last-used company (PPL-02). Only a company ' +
      'of `GET /me` `companies`; null clears it.',
  })
  @ApiNoContentResponse({ description: 'Saved.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422: 'COMPANY_NOT_AVAILABLE (companyId): you cannot open this company. VALIDATION_FAILED.',
  })
  async setMyDefaultCompany(@Body() body: SetDefaultCompanyDto): Promise<void> {
    const userId = currentUserId();
    if (userId === null) {
      throw unauthenticated();
    }
    if (body.companyId !== null) {
      const own = await this.openable.ofUser(userId);
      if (!own.companies.some((item) => item.company.id === body.companyId)) {
        throw fieldProblem(
          'COMPANY_NOT_AVAILABLE',
          'companyId',
          'You cannot open this company, so it cannot be your default.',
        );
      }
    }
    await this.users.setDefaultCompany(userId, body.companyId);
  }

  @Patch()
  @ApiOperation({
    summary: 'Update my profile',
    description:
      'Name, phone, language, photo and the directory phone setting, shared by every company ' +
      '(PPL-05). Returns the same user object as `GET /me`.',
  })
  @ZodResponse({ status: 200, type: MeUserDto, description: 'The updated profile.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422:
      'FILE_NOT_FOUND (avatarFileId: not a completed avatar upload of yours, or already used), ' +
      'or VALIDATION_FAILED (also for an empty body).',
  })
  async updateMe(@Body() body: UpdateMeDto) {
    const userId = currentUserId();
    if (userId === null) {
      throw unauthenticated();
    }
    return this.users.profile(await this.users.updateProfile(userId, body));
  }

  @Post('password')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change my password',
    description:
      'Checks the current password, sets the new one and signs out every **other** session. This ' +
      'session stays signed in. After 5 wrong current passwords within 15 minutes, changes are ' +
      'locked for 15 minutes.',
  })
  @ApiNoContentResponse({ description: 'Password changed.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422:
      'CURRENT_PASSWORD_INVALID (currentPassword), PASSWORD_POLICY_VIOLATED (newPassword), or ' +
      'VALIDATION_FAILED.',
    429: 'TOO_MANY_ATTEMPTS: too many wrong current passwords. See Retry-After.',
    503: 'SERVICE_UNAVAILABLE: the throttle cannot be reached.',
  })
  async changeMyPassword(@Body() body: ChangePasswordDto): Promise<void> {
    const actor = currentRequestContext()?.actor;
    if (actor?.type !== 'user' || actor.sessionId === null) {
      throw unauthenticated();
    }
    const { userId, sessionId } = actor;
    await this.changeThrottle.guard(userId, () =>
      this.passwords.change(userId, sessionId, body.currentPassword, body.newPassword),
    );
  }
}

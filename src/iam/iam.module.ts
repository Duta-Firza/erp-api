import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../org/org-core.module';
import { EmailModule } from '../platform/email/email.module';
import { PermissionGuard } from './access/permission.guard';
import { PermissionCatalogStartupSync } from './access/permission-catalog-sync';
import { PasswordChangeThrottle } from './accounts/password-change-throttle';
import { PasswordResetRequests } from './accounts/password-reset-requests';
import { AuthController } from './auth/auth.controller';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { LoginRateLimiter } from './auth/login-rate-limiter';
import { OriginGuard } from './auth/origin.guard';
import { IamCoreModule } from './iam-core.module';
import { ActivationController, InvitationsController } from './invitations/invitations.controller';
import { InvitationsCoreModule } from './invitations/invitations-core.module';
import { IAM_QUEUE } from './jobs/iam.queue';
import { MeController } from './me/me.controller';
import { MfaController } from './mfa/mfa.controller';
import { MfaChallenges } from './mfa/mfa-challenges';
import { MfaReauth } from './mfa/mfa-reauth';
import { CompanyRolesController } from './roles/company-roles.controller';
import { GroupRoleAssignmentsController } from './roles/group-role-assignments.controller';
import { MySessionsController } from './sessions/my-sessions.controller';
import { GroupUsersService } from './users/group-users.service';
import { UsersController } from './users/users.controller';

/**
 * Identity and access (IAM) for the API: login and logout, `/me`, group role assignments, the
 * permission catalog sync at startup, and the global guards. `AppModule` registers the guards in
 * order: `OriginGuard`, `AuthGuard`, then `PermissionGuard`.
 */
@Module({
  // OrgCoreModule: `/me` lists the user's companies through the companies service. The `iam`
  // queue takes password reset requests for the worker (IAM-02).
  imports: [
    IamCoreModule,
    OrgCoreModule,
    EmailModule,
    InvitationsCoreModule,
    BullModule.registerQueue({ name: IAM_QUEUE }),
  ],
  controllers: [
    AuthController,
    MeController,
    GroupRoleAssignmentsController,
    UsersController,
    CompanyRolesController,
    InvitationsController,
    ActivationController,
    MySessionsController,
    MfaController,
  ],
  providers: [
    LoginRateLimiter,
    MfaChallenges,
    MfaReauth,
    AuthService,
    OriginGuard,
    AuthGuard,
    PermissionGuard,
    PermissionCatalogStartupSync,
    PasswordResetRequests,
    PasswordChangeThrottle,
    GroupUsersService,
  ],
  exports: [IamCoreModule, OriginGuard, AuthGuard, PermissionGuard],
})
export class IamModule {}

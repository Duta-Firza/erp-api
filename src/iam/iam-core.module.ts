import { Module } from '@nestjs/common';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { AccessService } from './access/access.service';
import { CompanyCapabilities } from './access/company-capabilities';
import { EmploymentDirectory } from './access/employment-directory';
import { MembershipService } from './access/membership.service';
import { PermissionCatalogSync } from './access/permission-catalog-sync';
import { PasswordsService } from './accounts/passwords.service';
import { UserTokensService } from './accounts/user-tokens.service';
import { InvitationExpiry } from './invitations/invitation-expiry';
import { MfaService } from './mfa/mfa.service';
import { MfaEnrollmentService } from './mfa/mfa-enrollment.service';
import { IamNotificationTypes } from './mfa/mfa-notifications';
import { MfaRequirement } from './mfa/mfa-requirement';
import { SecretBox } from './mfa/secret-box';
import { PasswordHasher } from './passwords/password-hasher';
import { PasswordPolicy } from './passwords/password-policy';
import { CompanyRoleAssignmentsService } from './roles/company-role-assignments.service';
import { CompanyRoleChanges } from './roles/company-role-changes';
import { GroupRoleAssignmentsService } from './roles/group-role-assignments.service';
import { RolesService } from './roles/roles.service';
import { SessionsService } from './sessions/sessions.service';
import { UserAccountChanges } from './users/user-account-changes';
import { UserAccountsService } from './users/user-accounts.service';
import { UsersService } from './users/users.service';

/**
 * IAM services without HTTP: shared by the API (`IamModule`), the worker and the CLI. Other modules
 * use these exports, never the IAM tables.
 */
@Module({
  providers: [
    {
      provide: SecretBox,
      inject: [APP_ENV],
      useFactory: (env: AppEnv) =>
        SecretBox.fromBase64(env.MFA_ENCRYPTION_KEY, env.MFA_ENCRYPTION_KEY_PREVIOUS),
    },
    MfaService,
    MfaEnrollmentService,
    MfaRequirement,
    IamNotificationTypes,
    PasswordHasher,
    PasswordPolicy,
    UsersService,
    SessionsService,
    AccessService,
    PermissionCatalogSync,
    RolesService,
    GroupRoleAssignmentsService,
    CompanyRoleAssignmentsService,
    EmploymentDirectory,
    MembershipService,
    UserTokensService,
    PasswordsService,
    InvitationExpiry,
    UserAccountsService,
    CompanyRoleChanges,
    UserAccountChanges,
    CompanyCapabilities,
  ],
  exports: [
    SecretBox,
    MfaService,
    MfaEnrollmentService,
    MfaRequirement,
    PasswordHasher,
    PasswordPolicy,
    UsersService,
    SessionsService,
    AccessService,
    PermissionCatalogSync,
    RolesService,
    GroupRoleAssignmentsService,
    CompanyRoleAssignmentsService,
    EmploymentDirectory,
    MembershipService,
    UserTokensService,
    PasswordsService,
    InvitationExpiry,
    UserAccountsService,
    CompanyRoleChanges,
    UserAccountChanges,
    CompanyCapabilities,
  ],
})
export class IamCoreModule {}

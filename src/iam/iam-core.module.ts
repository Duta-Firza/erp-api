import { Module } from '@nestjs/common';
import { AccessService } from './access/access.service';
import { CompanyCapabilities } from './access/company-capabilities';
import { EmploymentDirectory } from './access/employment-directory';
import { MembershipService } from './access/membership.service';
import { PermissionCatalogSync } from './access/permission-catalog-sync';
import { PasswordsService } from './accounts/passwords.service';
import { UserTokensService } from './accounts/user-tokens.service';
import { InvitationExpiry } from './invitations/invitation-expiry';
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

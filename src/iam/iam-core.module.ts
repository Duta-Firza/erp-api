import { Module } from '@nestjs/common';
import { AccessService } from './access/access.service';
import { MembershipService } from './access/membership.service';
import { PermissionCatalogSync } from './access/permission-catalog-sync';
import { PasswordHasher } from './passwords/password-hasher';
import { PasswordPolicy } from './passwords/password-policy';
import { CompanyRoleAssignmentsService } from './roles/company-role-assignments.service';
import { GroupRoleAssignmentsService } from './roles/group-role-assignments.service';
import { RolesService } from './roles/roles.service';
import { SessionsService } from './sessions/sessions.service';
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
    MembershipService,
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
    MembershipService,
  ],
})
export class IamCoreModule {}

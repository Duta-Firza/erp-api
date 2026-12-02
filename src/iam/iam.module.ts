import { Module } from '@nestjs/common';
import { AccessService } from './access/access.service';
import { PermissionGuard } from './access/permission.guard';
import { PermissionCatalogSync } from './access/permission-catalog-sync';
import { AuthController } from './auth/auth.controller';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { LoginRateLimiter } from './auth/login-rate-limiter';
import { OriginGuard } from './auth/origin.guard';
import { MeController } from './me/me.controller';
import { PasswordHasher } from './passwords/password-hasher';
import { GroupRoleAssignmentsController } from './roles/group-role-assignments.controller';
import { GroupRoleAssignmentsService } from './roles/group-role-assignments.service';
import { RolesService } from './roles/roles.service';
import { SessionsService } from './sessions/sessions.service';
import { UsersService } from './users/users.service';

/**
 * Identity and access (IAM): users, sessions, login and logout, `/me`, the permission catalog and
 * role assignments. The global guards are registered in `AppModule`, in order: `OriginGuard`,
 * `AuthGuard`, then `PermissionGuard`.
 */
@Module({
  controllers: [AuthController, MeController, GroupRoleAssignmentsController],
  providers: [
    PasswordHasher,
    UsersService,
    SessionsService,
    LoginRateLimiter,
    AuthService,
    OriginGuard,
    AuthGuard,
    AccessService,
    PermissionCatalogSync,
    PermissionGuard,
    RolesService,
    GroupRoleAssignmentsService,
  ],
  exports: [
    PasswordHasher,
    UsersService,
    SessionsService,
    OriginGuard,
    AuthGuard,
    AccessService,
    PermissionCatalogSync,
    PermissionGuard,
    RolesService,
    GroupRoleAssignmentsService,
  ],
})
export class IamModule {}

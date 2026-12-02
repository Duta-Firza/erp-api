import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../org/org-core.module';
import { PermissionGuard } from './access/permission.guard';
import { PermissionCatalogStartupSync } from './access/permission-catalog-sync';
import { AuthController } from './auth/auth.controller';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { LoginRateLimiter } from './auth/login-rate-limiter';
import { OriginGuard } from './auth/origin.guard';
import { IamCoreModule } from './iam-core.module';
import { MeController } from './me/me.controller';
import { CompanyRolesController } from './roles/company-roles.controller';
import { GroupRoleAssignmentsController } from './roles/group-role-assignments.controller';
import { UsersController } from './users/users.controller';

/**
 * Identity and access (IAM) for the API: login and logout, `/me`, group role assignments, the
 * permission catalog sync at startup, and the global guards. `AppModule` registers the guards in
 * order: `OriginGuard`, `AuthGuard`, then `PermissionGuard`.
 */
@Module({
  // OrgCoreModule: `/me` lists the user's companies through the companies service.
  imports: [IamCoreModule, OrgCoreModule],
  controllers: [
    AuthController,
    MeController,
    GroupRoleAssignmentsController,
    UsersController,
    CompanyRolesController,
  ],
  providers: [
    LoginRateLimiter,
    AuthService,
    OriginGuard,
    AuthGuard,
    PermissionGuard,
    PermissionCatalogStartupSync,
  ],
  exports: [IamCoreModule, OriginGuard, AuthGuard, PermissionGuard],
})
export class IamModule {}

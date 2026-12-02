import { Module } from '@nestjs/common';
import { AuthController } from './auth/auth.controller';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { LoginRateLimiter } from './auth/login-rate-limiter';
import { OriginGuard } from './auth/origin.guard';
import { MeController } from './me/me.controller';
import { PasswordHasher } from './passwords/password-hasher';
import { SessionsService } from './sessions/sessions.service';
import { UsersService } from './users/users.service';

/**
 * Identity and access (IAM): users, sessions, login and logout, `/me`. The global guards are
 * registered in `AppModule`, in order: `OriginGuard`, then `AuthGuard`.
 */
@Module({
  controllers: [AuthController, MeController],
  providers: [
    PasswordHasher,
    UsersService,
    SessionsService,
    LoginRateLimiter,
    AuthService,
    OriginGuard,
    AuthGuard,
  ],
  exports: [PasswordHasher, UsersService, SessionsService, OriginGuard, AuthGuard],
})
export class IamModule {}

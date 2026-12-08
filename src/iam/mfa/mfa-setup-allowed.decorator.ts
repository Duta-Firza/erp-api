import { SetMetadata } from '@nestjs/common';

export const MFA_SETUP_ALLOWED = 'erp:mfaSetupAllowed';

/**
 * The setup allowlist (OPS-05): routes a restricted session may still call, so an admin without
 * 2FA can see who they are, set it up, or sign out. Every other authenticated route answers
 * `403 MFA_SETUP_REQUIRED` for such a session. Public routes never need it.
 */
export const MfaSetupAllowed = (): MethodDecorator => SetMetadata(MFA_SETUP_ALLOWED, true);

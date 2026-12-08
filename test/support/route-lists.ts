/**
 * The setup allowlist (OPS-05): the only authenticated routes, by operation ID, that a session
 * which must set up 2FA first may call. Every other authenticated route answers
 * `403 MFA_SETUP_REQUIRED` for it. `route-access.http.spec.ts` checks the decorators, and
 * `mfa-enrollment.int.spec.ts` calls every route with such a session.
 */
export const MFA_SETUP_ALLOWLIST = [
  'confirmMfaSetup',
  'getMe',
  'getMyMfa',
  'logout',
  'startMfaSetup',
];

/** An error the CLI reports as one line on stderr, without a stack trace. */
export class CliError extends Error {
  override readonly name = 'CliError';

  constructor(
    message: string,
    /** 1 for a failed command, 2 for wrong usage. */
    readonly exitCode: 1 | 2 = 1,
  ) {
    super(message);
  }
}

/** Where commands write and how they get a new password. Tests pass their own. */
export interface CliIo {
  readonly out: (line: string) => void;
  /** Returns a new password that passes the password policy. Never echoes or logs it. */
  readonly readNewPassword: () => Promise<string>;
}

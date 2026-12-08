import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';
import { appEnvSchema } from '../config/env';
import { loadEnvOrExit } from '../config/load-env';
import { CliModule } from './cli.module';
import { CliError, type CliIo } from './cli-io';
import { describeBootstrap, runBootstrap } from './commands/bootstrap.command';
import { runEmailTest } from './commands/email-test.command';
import { runLeaveReconcile } from './commands/leave-reconcile.command';
import { runMfaCode } from './commands/mfa-code.command';
import { runMfaReset } from './commands/mfa-reset.command';
import { runMfaRotateKey } from './commands/mfa-rotate-key.command';
import { runPrivacyExport } from './commands/privacy-export.command';
import { runPushVapidKeys } from './commands/push-vapid-keys.command';
import { runSeed } from './commands/seed.command';
import { runSetPassword } from './commands/set-password.command';
import { runStorageSetup } from './commands/storage-setup.command';
import { askNewPassword, promptHidden, readPasswordFromStream } from './password-input';

const USAGE = `Usage: pnpm cli <command> [options]   (in a container: node dist/cli/main.js)

Commands:
  bootstrap --email <email> [--name "<full name>"] [--group-name "<name>"]
            [--reset-password] [--password-stdin]
      Creates the group's first Group Super Admin, or gives an existing user the role.
      --name is required when the user does not exist yet.
  user:set-password --email <email> [--password-stdin]
      Sets a new password and revokes the user's sessions and unused account tokens.
  db:seed
      Creates development demo data. Refuses to run when NODE_ENV=production.
  mfa:code --email <email>
      Prints the current two-step verification code of an account (the seeded admins use the
      development secret). Refuses to run when NODE_ENV=production.
  mfa:reset --email <email> --reason "<text>"
      Resets a user's two-step verification and signs them out everywhere (the way back for the
      last Group Super Admin). Needs Redis, to queue the user's email.
  mfa:rotate-key
      Re-encrypts every TOTP secret with MFA_ENCRYPTION_KEY (the old key in
      MFA_ENCRYPTION_KEY_PREVIOUS).
  privacy:export --email <email> --out <file>
      Writes a JSON file of one person's data across companies (UU PDP access request). Audited.
  email:test --to <email>
      Queues a test email and waits until the worker has sent it (checks the SMTP settings).
  storage:setup
      Sets the bucket's CORS rule so browsers on APP_ORIGIN can upload and download. Idempotent.
  leave:reconcile [--company <code>]
      Checks every leave balance against the ledger rules. Exits 1 when any error exists.
  push:vapid-keys
      Prints a new Web Push (VAPID) key pair for WEB_PUSH_VAPID_PUBLIC_KEY and _PRIVATE_KEY.

Passwords are asked twice on the terminal, or read from standard input with --password-stdin.
They are never accepted as arguments.
`;

const out = (line: string) => process.stdout.write(`${line}\n`);

function ioFor(passwordStdin: boolean): CliIo {
  return {
    out,
    readNewPassword: () =>
      passwordStdin ? readPasswordFromStream(process.stdin) : askNewPassword(promptHidden, out),
  };
}

/** Parses the command line. Unknown options (such as `--password`) are usage errors. */
function parse(argv: string[]) {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case 'bootstrap': {
        const { values } = parseArgs({
          args,
          strict: true,
          options: {
            email: { type: 'string' },
            name: { type: 'string' },
            'group-name': { type: 'string' },
            'reset-password': { type: 'boolean' },
            'password-stdin': { type: 'boolean' },
          },
        });
        if (values.email === undefined) {
          throw new CliError('bootstrap needs --email.', 2);
        }
        return { command, values: { ...values, email: values.email } } as const;
      }
      case 'user:set-password': {
        const { values } = parseArgs({
          args,
          strict: true,
          options: { email: { type: 'string' }, 'password-stdin': { type: 'boolean' } },
        });
        if (values.email === undefined) {
          throw new CliError('user:set-password needs --email.', 2);
        }
        return { command, values: { ...values, email: values.email } } as const;
      }
      case 'db:seed':
        parseArgs({ args, strict: true, options: {} });
        return { command } as const;
      case 'mfa:reset': {
        const { values } = parseArgs({
          args,
          strict: true,
          options: { email: { type: 'string' }, reason: { type: 'string' } },
        });
        if (values.email === undefined || values.reason === undefined) {
          throw new CliError('mfa:reset needs --email and --reason.', 2);
        }
        return { command, values: { email: values.email, reason: values.reason } } as const;
      }
      case 'mfa:rotate-key':
        parseArgs({ args, strict: true, options: {} });
        return { command } as const;
      case 'privacy:export': {
        const { values } = parseArgs({
          args,
          strict: true,
          options: { email: { type: 'string' }, out: { type: 'string' } },
        });
        if (values.email === undefined || values.out === undefined) {
          throw new CliError('privacy:export needs --email and --out.', 2);
        }
        return { command, values: { email: values.email, out: values.out } } as const;
      }
      case 'mfa:code': {
        const { values } = parseArgs({
          args,
          strict: true,
          options: { email: { type: 'string' } },
        });
        if (values.email === undefined) {
          throw new CliError('mfa:code needs --email.', 2);
        }
        return { command, values: { email: values.email } } as const;
      }
      case 'storage:setup':
      case 'push:vapid-keys':
        parseArgs({ args, strict: true, options: {} });
        return { command } as const;
      case 'leave:reconcile': {
        const { values } = parseArgs({
          args,
          strict: true,
          options: { company: { type: 'string' } },
        });
        return { command, values: { company: values.company } } as const;
      }
      case 'email:test': {
        const { values } = parseArgs({ args, strict: true, options: { to: { type: 'string' } } });
        if (values.to === undefined) {
          throw new CliError('email:test needs --to.', 2);
        }
        return { command, values: { to: values.to } } as const;
      }
      default:
        throw new CliError(
          command === undefined ? 'Missing command.' : `Unknown command "${command}".`,
          2,
        );
    }
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    // parseArgs errors name the option, never its value.
    throw new CliError(error instanceof Error ? error.message : String(error), 2);
  }
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.command === 'push:vapid-keys') {
    // Needs no database or configuration.
    runPushVapidKeys(out);
    return;
  }

  const env = loadEnvOrExit(appEnvSchema);
  const app = await NestFactory.createApplicationContext(
    CliModule.forRoot(env, {
      queues: parsed.command === 'email:test' || parsed.command === 'mfa:reset',
    }),
    {
      logger: ['error', 'warn'],
      abortOnError: false,
    },
  );
  try {
    switch (parsed.command) {
      case 'bootstrap': {
        const { values } = parsed;
        const result = await runBootstrap(
          app,
          {
            email: values.email,
            name: values.name,
            groupName: values['group-name'],
            resetPassword: values['reset-password'],
          },
          ioFor(values['password-stdin'] === true),
        );
        describeBootstrap(values.email, result).forEach(out);
        break;
      }
      case 'user:set-password':
        await runSetPassword(
          app,
          { email: parsed.values.email },
          ioFor(parsed.values['password-stdin'] === true),
        );
        break;
      case 'db:seed':
        await runSeed(app, env, { out });
        break;
      case 'mfa:code':
        await runMfaCode(app, env, { email: parsed.values.email }, { out });
        break;
      case 'mfa:reset':
        await runMfaReset(app, parsed.values, { out });
        break;
      case 'mfa:rotate-key':
        await runMfaRotateKey(app, { out });
        break;
      case 'privacy:export':
        await runPrivacyExport(app, parsed.values, { out });
        break;
      case 'email:test':
        await runEmailTest(app, env, { to: parsed.values.to }, { out });
        break;
      case 'storage:setup':
        await runStorageSetup(app, env, { out });
        break;
      case 'leave:reconcile': {
        const errors = await runLeaveReconcile(app, parsed.values, { out });
        if (errors > 0) {
          process.exitCode = 1;
        }
        break;
      }
    }
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = error.exitCode;
    } else {
      process.stderr.write(
        `Command failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

void main();

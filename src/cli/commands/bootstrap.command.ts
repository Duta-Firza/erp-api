import type { INestApplicationContext } from '@nestjs/common';
import { z } from 'zod';
import { cliContext, runWithContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { PermissionCatalogSync } from '../../iam/access/permission-catalog-sync';
import { PasswordHasher } from '../../iam/passwords/password-hasher';
import { GroupRoleAssignmentsService } from '../../iam/roles/group-role-assignments.service';
import { UsersService } from '../../iam/users/users.service';
import { GroupSettingsService } from '../../org/group-settings/group-settings.service';
import { CliError, type CliIo } from '../cli-io';

export interface BootstrapOptions {
  readonly email: string;
  readonly name?: string | undefined;
  readonly groupName?: string | undefined;
  readonly resetPassword?: boolean | undefined;
}

export interface BootstrapResult {
  readonly firstBootstrap: boolean;
  readonly userCreated: boolean;
  readonly passwordReset: boolean;
  readonly roleAssigned: boolean;
  readonly groupName: string;
}

const emailSchema = z.email();
const fullNameSchema = z.string().trim().min(2).max(120);
const groupNameSchema = z.string().trim().min(2).max(100);

/**
 * `pnpm cli bootstrap` (ORG-01): makes sure the group exists and `email` holds the Group Super Admin
 * role. Idempotent: an existing user only gets the role, and the password changes only with
 * `--reset-password`. Every step runs in one transaction with `actor_type = 'cli'` audit entries.
 */
export async function runBootstrap(
  app: INestApplicationContext,
  options: BootstrapOptions,
  io: CliIo,
): Promise<BootstrapResult> {
  const email = parse(emailSchema, options.email.trim(), '--email must be a valid email address.');
  const groupName =
    options.groupName === undefined
      ? undefined
      : parse(groupNameSchema, options.groupName, '--group-name must have 2 to 100 characters.');

  return runWithContext(cliContext('bootstrap'), async () => {
    await app.get(PermissionCatalogSync).sync();
    const users = app.get(UsersService);
    const existing = await users.findByEmail(email);
    const fullName =
      existing === undefined
        ? parse(
            fullNameSchema,
            options.name ?? '',
            '--name "<full name>" (2 to 120 characters) is required for a new user.',
          )
        : undefined;

    const needsPassword = existing === undefined || options.resetPassword === true;
    const passwordHash = needsPassword
      ? await app.get(PasswordHasher).hash(await io.readNewPassword())
      : undefined;

    const settings = app.get(GroupSettingsService);
    const roles = app.get(GroupRoleAssignmentsService);
    return app.get(DbContext).transaction(async () => {
      const firstBootstrap = !(await roles.anyHolder('group_super_admin'));
      const group = firstBootstrap
        ? await settings.initialize(groupName)
        : groupName === undefined
          ? await settings.get()
          : await settings.update({ name: groupName });

      let userId: string;
      let passwordReset = false;
      if (existing === undefined) {
        const created = await users.create({
          email,
          fullName: fullName ?? '',
          locale: group.defaultLocale,
          passwordHash: passwordHash ?? null,
        });
        userId = created.id;
      } else {
        userId = existing.id;
        if (passwordHash !== undefined) {
          await users.resetPassword(existing.id, passwordHash);
          passwordReset = true;
        }
      }
      const { created: roleAssigned } = await roles.ensureAssigned(userId, 'group_super_admin');
      return {
        firstBootstrap,
        userCreated: existing === undefined,
        passwordReset,
        roleAssigned,
        groupName: group.name,
      };
    });
  });
}

export function describeBootstrap(email: string, result: BootstrapResult): string[] {
  return [
    result.firstBootstrap
      ? `Group "${result.groupName}" bootstrapped.`
      : `Group "${result.groupName}" already exists.`,
    result.userCreated ? `Created user ${email}.` : `User ${email} already exists.`,
    ...(result.passwordReset ? ['Password reset; existing sessions were revoked.'] : []),
    result.roleAssigned
      ? 'Assigned the Group Super Admin role.'
      : 'The user already holds the Group Super Admin role.',
  ];
}

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CliError(message, 2);
  }
  return result.data;
}

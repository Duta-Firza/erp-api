import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import { invitations } from '../../db/schema';
import type { AccountStatus } from './invitation-rules';

/**
 * The account status of {@link accountStatusOf} as SQL, for lists that filter on it (PPL-01, a
 * read-only display read of `invitations` per ADR 0010). `companyId` and `userId` are the outer
 * query's columns; `passwordHash` is `users.password_hash` (only tested for null, never selected)
 * and `userStatus` is `users.status`.
 */
export function accountStatusSql(columns: {
  companyId: AnyColumn;
  userId: AnyColumn;
  passwordHash: AnyColumn;
  userStatus: AnyColumn;
}): SQL<AccountStatus> {
  const latest = (column: AnyColumn) =>
    sql`(select ${column} from ${invitations} where ${invitations.companyId} = ${columns.companyId} and ${invitations.userId} = ${columns.userId} order by ${invitations.sentAt} desc, ${invitations.id} desc limit 1)`;
  const status = latest(invitations.status);
  const expiresAt = latest(invitations.expiresAt);
  return sql<AccountStatus>`(case
    when ${columns.userStatus} = 'disabled' then 'disabled'
    when ${columns.passwordHash} is not null then 'active'
    when ${status} = 'sent' and ${expiresAt} > now() then 'invited'
    when ${status} = 'expired' or (${status} = 'sent' and ${expiresAt} <= now()) then 'expired'
    else 'not_invited' end)`;
}

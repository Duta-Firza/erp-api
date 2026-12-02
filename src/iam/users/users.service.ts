import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { type Locale, type UserRow, users } from '../../db/schema';

/** The user summary returned by login and `/me`. */
export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly locale: Locale;
  /** Set once file storage (PLT-02) exists. */
  readonly avatarUrl: string | null;
}

/** Reads and writes `users` (group-scoped: no database context needed). */
@Injectable()
export class UsersService {
  constructor(private readonly db: DbContext) {}

  /** Case-insensitive (`citext`), after trimming. */
  async findByEmail(email: string): Promise<UserRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(users)
      .where(eq(users.email, email.trim()))
      .limit(1);
    return row;
  }

  async findById(id: string): Promise<UserRow | undefined> {
    const [row] = await this.db.executor.select().from(users).where(eq(users.id, id)).limit(1);
    return row;
  }

  /** Records a successful login and, when given, a rehashed password. */
  async recordLogin(userId: string, now: Date, rehashed?: string): Promise<void> {
    await this.db.executor
      .update(users)
      .set({ lastLoginAt: now, ...(rehashed === undefined ? {} : { passwordHash: rehashed }) })
      .where(eq(users.id, userId));
  }

  toSummary(user: UserRow): UserSummary {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      locale: user.locale,
      avatarUrl: null,
    };
  }
}

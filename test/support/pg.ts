import { Client } from 'pg';

/** Runs `fn` with a dedicated connection and always closes it. */
export async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** The SQLSTATE of a failed query, for example `42501` (insufficient_privilege). */
export async function sqlStateOf(query: Promise<unknown>): Promise<string | undefined> {
  try {
    await query;
  } catch (error) {
    const state = sqlStateFrom(error);
    if (state !== undefined) {
      return state;
    }
    throw error;
  }
  return undefined;
}

/** The SQLSTATE of a `pg` error, also when Drizzle wraps it (`DrizzleQueryError.cause`). */
export function sqlStateFrom(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      /^[0-9A-Z]{5}$/.test(current.code)
    ) {
      return current.code;
    }
  }
  return undefined;
}

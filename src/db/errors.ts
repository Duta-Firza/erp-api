/**
 * The constraint behind a unique violation (SQLSTATE 23505), also when Drizzle wraps the `pg` error
 * (`DrizzleQueryError.cause`). Services map known constraints to problem codes.
 */
export function uniqueViolationConstraint(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ('code' in current && current.code === '23505') {
      return 'constraint' in current && typeof current.constraint === 'string'
        ? current.constraint
        : '';
    }
  }
  return undefined;
}

/** Escapes `%`, `_` and `\` so user input matches literally in LIKE / ILIKE. */
export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (character) => `\\${character}`);
}

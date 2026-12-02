import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '..');
const ROOT = resolve(SRC, '..');

/**
 * ADR 0009: one helper per database context, and nothing else calls `set_config`. This test is the
 * "lint rule" the ADR asks for. It scans every non-test source file.
 */
describe('database context settings', () => {
  it('are only ever set in src/db/db-context.ts', () => {
    const offenders = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
      .filter((file) => /set_config/i.test(readFileSync(join(SRC, file), 'utf8')))
      .map((file) => relative(ROOT, join(SRC, file)));
    expect(offenders).toEqual(['src/db/db-context.ts']);
  });
});

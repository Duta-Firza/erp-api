import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { generatePermissionMatrix } from './generate';
import { PERMISSION_MATRIX_FILE } from './permission-matrix';

/**
 * `pnpm permission-matrix` writes docs/permission-matrix.md. `pnpm permission-matrix:check` exits
 * with code 1 when the committed file differs from what the code generates (CI runs it, OPS-05).
 */
async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const content = await generatePermissionMatrix();
  const file = relative(process.cwd(), PERMISSION_MATRIX_FILE) || PERMISSION_MATRIX_FILE;
  if (!check) {
    mkdirSync(dirname(PERMISSION_MATRIX_FILE), { recursive: true });
    writeFileSync(PERMISSION_MATRIX_FILE, content);
    process.stdout.write(`Wrote ${file}.\n`);
    return;
  }
  const committed = existsSync(PERMISSION_MATRIX_FILE)
    ? readFileSync(PERMISSION_MATRIX_FILE, 'utf8')
    : undefined;
  if (committed === content) {
    process.stdout.write(`${file} is up to date.\n`);
    return;
  }
  process.stderr.write(
    `${file} is out of date with the routes or the permission catalog. ` +
      'Run `pnpm permission-matrix` and commit the updated file.\n',
  );
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
  process.exit(1);
});

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { generateOpenApiDocument, OPENAPI_FILE } from './generate';
import { serializeOpenApiDocument } from './normalize';

/**
 * `pnpm openapi` writes openapi.json. `pnpm openapi:check` exits with code 1 when the committed
 * file differs from what the code generates (CI runs it).
 */
async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const document = await generateOpenApiDocument();
  const content = serializeOpenApiDocument(document);
  const file = relative(process.cwd(), OPENAPI_FILE) || OPENAPI_FILE;

  if (!check) {
    writeFileSync(OPENAPI_FILE, content);
    const paths = Object.keys(document.paths).length;
    const schemas = Object.keys(document.components?.schemas ?? {}).length;
    process.stdout.write(`Wrote ${file} (${paths} paths, ${schemas} schemas).\n`);
    return;
  }

  const committed = existsSync(OPENAPI_FILE) ? readFileSync(OPENAPI_FILE, 'utf8') : undefined;
  if (committed === content) {
    process.stdout.write(`${file} is up to date.\n`);
    return;
  }

  const reason =
    committed === undefined
      ? `${file} does not exist.`
      : describeFirstDifference(committed, content);
  process.stderr.write(
    `${file} is out of date with the API code. ${reason}\n` +
      'Run `pnpm openapi` and commit the updated openapi.json.\n',
  );
  process.exitCode = 1;
}

function describeFirstDifference(committed: string, generated: string): string {
  const committedLines = committed.split('\n');
  const generatedLines = generated.split('\n');
  const length = Math.max(committedLines.length, generatedLines.length);
  for (let index = 0; index < length; index++) {
    if (committedLines[index] !== generatedLines[index]) {
      return (
        `First difference at line ${index + 1}:\n` +
        `  committed: ${committedLines[index]?.trim() ?? '(end of file)'}\n` +
        `  generated: ${generatedLines[index]?.trim() ?? '(end of file)'}`
      );
    }
  }
  return '';
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
  process.exit(1);
});

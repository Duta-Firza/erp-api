import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** `package.json` sits at the same depth above `src/monitoring` and `dist/monitoring`. */
const PACKAGE_JSON = resolve(__dirname, '../../package.json');

/** The API's version from `package.json` (`0.1.0`), shown on "Status sistem" (OPS-04). */
export const API_VERSION: string = readVersion();

/** When this process started: the API's or the worker's `startedAt` on "Status sistem". */
export const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000));

function readVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
      return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
    }
  } catch {
    // An image without package.json still starts: the version is unknown.
  }
  return '0.0.0';
}

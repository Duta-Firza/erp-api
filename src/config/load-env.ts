import type { z } from 'zod';
import { ConfigValidationError, parseEnv } from './env';

/**
 * Validates the environment for an entrypoint. On failure it prints the readable list of problems
 * and exits with code 1 before anything else starts.
 */
export function loadEnvOrExit<TSchema extends z.ZodType>(schema: TSchema): z.output<TSchema> {
  try {
    return parseEnv(schema);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

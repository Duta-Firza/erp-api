import type { DynamicModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { httpLoggerOptions } from './logger.options';

/**
 * An optional pino destination instead of stdout. Nothing provides it in the API or the worker;
 * the log hygiene test (OPS-04) provides a stream from a global module to read every line.
 */
export const LOG_DESTINATION = Symbol('LOG_DESTINATION');

/**
 * nestjs-pino with request context: logs written through Nest's `Logger` or `PinoLogger` during a
 * request automatically include its `requestId`.
 */
export function loggingModule(name: string): DynamicModule {
  return LoggerModule.forRootAsync({
    inject: [APP_ENV, { token: LOG_DESTINATION, optional: true }],
    useFactory: (env: AppEnv, destination?: DestinationStream) => {
      const options = httpLoggerOptions(env, name);
      return { pinoHttp: destination === undefined ? options : [options, destination] };
    },
  });
}

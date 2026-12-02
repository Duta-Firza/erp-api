import { type BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common';

/** Logs the signal that starts a graceful shutdown (enabled by `enableShutdownHooks`). */
@Injectable()
export class LifecycleLogger implements BeforeApplicationShutdown {
  private readonly logger = new Logger('Lifecycle');

  beforeApplicationShutdown(signal?: string): void {
    this.logger.log(
      signal ? `Received ${signal}, shutting down gracefully` : 'Shutting down gracefully',
    );
  }
}

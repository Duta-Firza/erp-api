/** Queue for platform housekeeping jobs. */
export const SYSTEM_QUEUE = 'system';

export const SystemJob = {
  /** No-op round trip, used to check that a worker is consuming the queue. */
  Ping: 'ping',
} as const;

export interface PingResult {
  readonly pong: true;
  readonly processedAt: string;
}

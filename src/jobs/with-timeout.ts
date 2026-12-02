/**
 * Resolves like `promise`, or rejects with `onTimeout()` after `ms`. BullMQ waits for Redis to come
 * back instead of failing, so request paths that enqueue jobs bound the wait with this.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

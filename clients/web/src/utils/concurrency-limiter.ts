export function createConcurrencyLimiter<Args extends unknown[]>(
  fn: (...args: Args) => Promise<void>,
  limit: number,
): (...args: Args) => Promise<void> {
  let active = 0;

  return async (...args: Args): Promise<void> => {
    if (active >= limit) {
      return;
    }
    active++;
    try {
      await fn(...args);
    } finally {
      active--;
    }
  };
}

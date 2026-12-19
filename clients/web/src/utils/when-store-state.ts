interface ReadableStore<T> {
  getState: () => T;
  subscribe: (listener: (state: T) => void) => () => void;
}

export function whenStoreState<T>(
  store: ReadableStore<T>,
  predicate: (state: T) => boolean,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  if (predicate(store.getState())) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      unsubscribe();
      resolve();
    };
    const unsubscribe = store.subscribe((state) => {
      if (predicate(state)) {
        finish();
      }
    });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(finish, options.timeoutMs);
    }
  });
}

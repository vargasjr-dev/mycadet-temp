import type { StoreApi, UseBoundStore } from "zustand";

type WithSelectors<S> = S extends { getState: () => infer T }
  ? S & { use: { [K in keyof T]: () => T[K] } }
  : never;

export function createSelectors<S extends UseBoundStore<StoreApi<object>>>(
  _store: S,
) {
  const store = _store as WithSelectors<typeof _store>;
  store.use = new Proxy({} as typeof store.use, {
    get: (_target, prop: string) => () =>
      store((s) => s[prop as keyof typeof s]),
  });
  return store;
}

import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";

interface BannerVisibilityState {
  /** Number of currently mounted nudge banner overlays. */
  visibleBannerCount: number;
}

interface BannerVisibilityActions {
  registerVisibleBanner: () => void;
  unregisterVisibleBanner: () => void;
}

const useBannerVisibilityStoreBase = create<
  BannerVisibilityState & BannerVisibilityActions
>()((set) => ({
  visibleBannerCount: 0,

  registerVisibleBanner: () =>
    set((state) => ({ visibleBannerCount: state.visibleBannerCount + 1 })),
  unregisterVisibleBanner: () =>
    set((state) => ({
      visibleBannerCount: Math.max(0, state.visibleBannerCount - 1),
    })),
}));

export const useBannerVisibilityStore = createSelectors(
  useBannerVisibilityStoreBase,
);

/** Reactive read for activation surfaces while any nudge banner is mounted. */
export const useBannerVisible = () =>
  useBannerVisibilityStore.use.visibleBannerCount() > 0;

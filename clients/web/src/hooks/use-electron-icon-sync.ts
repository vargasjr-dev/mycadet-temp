import { useEffect } from "react";

import { isElectron } from "@/runtime/is-electron";
import { setAssistantCharacter, setAssistantIcon } from "@/runtime/icon";
import { rasterizeAvatar } from "@/utils/avatar-raster";
import { resolveAvatarRender } from "@/utils/avatar-render";
import type { CharacterComponents, CharacterTraits } from "@/types/avatar";

/**
 * Square the avatar is rasterized to before publishing. 512px covers the
 * largest consumer (the macOS Dock icon); main downsamples for the menu-bar
 * Tray. Matches the native app's avatar rendering size.
 */
const ICON_SIZE = 512;

export function useElectronIconSync(
  customImageUrl: string | null,
  components: CharacterComponents | null,
  traits: CharacterTraits | null,
  accentHex: string | null,
): void {
  useEffect(() => {
    if (!isElectron()) {
      return;
    }

    const render = resolveAvatarRender(
      customImageUrl,
      components,
      traits,
      ICON_SIZE,
    );
    setAssistantCharacter(
      render.kind === "character" ? render.traits : null,
      accentHex,
    );
    if (render.kind === "none") {
      setAssistantIcon(null);
      return;
    }

    let cancelled = false;
    const src = render.kind === "character" ? render.dataUri : render.url;
    void rasterizeAvatar(src, ICON_SIZE)
      .then((bytes) => {
        if (!cancelled) {
          setAssistantIcon(bytes);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAssistantIcon(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [customImageUrl, components, traits, accentHex]);
}

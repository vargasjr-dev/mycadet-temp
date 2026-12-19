/** Draw the live call’s screen-share border, label and annotations. */

import { useEffect, useRef, useState, type CSSProperties } from "react";

import {
  companionAccentHexFor,
  COMPANION_DEFAULT_ACCENT,
} from "@/components/companion-accent";
import { CompanionCoachmarks } from "@/components/companion-coachmarks";
import { CompanionShareAnnotation } from "@/components/companion-share-annotation";
import { useTranslation } from "@/i18n";
import {
  getCompanionState,
  reportCompanionFrameDrawn,
  subscribeCompanionState,
} from "@/runtime/companion-surface";
import type {
  CompanionSurfaceState,
  ScreenShareTarget,
} from "@mycadet/ipc-contract";

function CompanionWatchFrameLabel({
  read,
  assistantName,
  style,
}: {
  read: ScreenShareTarget;
  assistantName: string;
  style: CSSProperties | undefined;
}) {
  const { t } = useTranslation();
  const named = assistantName !== "";
  const words =
    read.kind === "display"
      ? named
        ? t("companionWatchFramePage.sharingScreenNamed", {
            name: assistantName,
          })
        : t("companionWatchFramePage.sharingScreen")
      : named
        ? t("companionWatchFramePage.sharingWindowNamed", {
            name: assistantName,
          })
        : t("companionWatchFramePage.sharingWindow");
  return (
    <div
      className="companion-watch-frame-label"
      data-testid="companion-watch-frame-label"
      data-read="sharing"
      style={style}
    >
      <span className="companion-watch-frame-label-dot" />
      {words}
    </div>
  );
}

/**
 * Tell main, once, that the border is on the page, so it can put the window on
 * the screen. Two animation frames after the border mounts: the first runs
 * before the frame holding the border is painted, the second after it.
 *
 * Main holds the window until this lands because a frame shown before its page
 * has drawn stays blank on a whole display, and the border is not there on the
 * page's first paint: it waits on the companion state.
 */
function useReportFrameDrawn(lit: boolean): void {
  const reported = useRef(false);
  useEffect(() => {
    if (!lit || reported.current) {
      return;
    }
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        reported.current = true;
        reportCompanionFrameDrawn();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [lit]);
}

export function CompanionWatchFramePage() {
  const [state, setState] = useState<CompanionSurfaceState | null>(null);

  useEffect(() => {
    const unsubscribe = subscribeCompanionState(setState);
    // The route chunk loads lazily after the window is created, so a state
    // pushed before this subscription registered was dropped. Catch up.
    void getCompanionState().then((initial) => {
      if (initial) {
        setState(initial);
      }
    });
    return unsubscribe;
  }, []);
  const read = state?.screenShare ?? null;
  const lit = read !== null;
  useReportFrameDrawn(lit);

  // The assistant's colour, resolved exactly as the surface resolves it: the
  // running call's first, then what the app published with the character,
  // then the character's own palette. Left unset when none of them parse,
  // which hands the class its own default rather than dropping the custom
  // property and taking the border's colour with it.
  const accentHex = companionAccentHexFor(
    state?.call ?? null,
    state?.accentHex,
    state?.character,
  );
  const accentStyle =
    accentHex === undefined
      ? undefined
      : { ["--companion-ring-accent" as string]: accentHex };

  // The label's, on top of the accent: how far down the framed surface it
  // has to start to clear the menu bar, when a whole display is framed and
  // the bar draws over the top of this window. The shell reports it from
  // where it put the window; a shell that says nothing is one whose frame
  // has no bar over it, or predates the field, and the label sits against
  // the edge as it did.
  const inset = state?.frameInsetTop ?? 0;
  const labelStyle =
    inset > 0
      ? { ...accentStyle, ["--companion-frame-inset" as string]: `${inset}px` }
      : accentStyle;

  const annotating = state?.annotating === true;

  // A mark is a fraction of the surface the frame encloses, and a watch
  // session outranks a share for the frame (`framedTarget` in
  // `companion-window.ts`). So the marks describe what this window is around
  // only while no session is being read beside the share. Main holds them to
  // the same terms; this is that fact read where it is drawn.
  const coachmarks = lit ? (state?.coachmarks ?? []) : [];

  return (
    <div
      className="pointer-events-none h-screen w-screen bg-transparent"
      role="presentation"
      aria-hidden
    >
      {lit && (
        <div
          className="companion-watch-frame fixed inset-0"
          style={accentStyle}
        />
      )}
      {/* The sentence the edge cannot say. Drawn off the same read the edge
          is, so the two go up and come down together, and inside the same
          accent so the words and the border are one light. */}
      {read !== null && (
        <CompanionWatchFrameLabel
          read={read}
          assistantName={state?.assistantName ?? ""}
          style={labelStyle}
        />
      )}
      {/* Drawn in the same accent as the edge around it, since the marks and
          the border say one thing about one session. The border may leave its
          colour to the class when nothing resolves; ink on a canvas cannot,
          so the default the class carries is named for it. */}
      {annotating && (
        <CompanionShareAnnotation
          ink={accentHex ?? COMPANION_DEFAULT_ACCENT}
          // The pill's Clear, as the count main steps on it. Read off the
          // same push as the mode, so a clear cannot arrive for a layer the
          // same push is taking down.
          cleared={state?.marksCleared ?? 0}
          // Read off the same push as the mode, so the tool chosen on the
          // pill and the one under the hand here are never two.
          tool={state?.annotationTool}
        />
      )}
      {/* Above the user's own ink in the markup for the reason it is drawn at
          all: a mark says where to go next, and the user's marks are about
          where they have already been. Neither takes the mouse, so the order
          is about the eye alone. */}
      {coachmarks.length > 0 && (
        <CompanionCoachmarks
          marks={coachmarks}
          ink={accentHex ?? COMPANION_DEFAULT_ACCENT}
        />
      )}
    </div>
  );
}

/**
 * The explicit load-older affordance at the top of the timeline (board 06):
 * expands the turn window, never the calls within turns.
 */

import type { ReactNode } from "react";

import { t } from "@/i18n";
import { inspectorColors as c } from "@/domains/chat/inspector/inspector-tokens";

interface LoadOlderTurnsProps {
  olderTurns: number;
  windowRange: string | null;
  onLoad: () => void;
}

export function LoadOlderTurns({
  olderTurns,
  windowRange,
  onLoad,
}: LoadOlderTurnsProps): ReactNode {
  return (
    <button
      type="button"
      onClick={onLoad}
      className="flex w-full items-center justify-between rounded-[10px] px-4 py-[10px] text-left"
      style={{ background: c.lift, border: `1px solid ${c.borderSubtle}` }}
    >
      <span className="text-[11px] font-semibold" style={{ color: c.text }}>
        {t("chat:inspectPage.loadOlderTurns", {
          count: Math.min(olderTurns, 20),
        })}
      </span>
      {windowRange ? (
        <span className="text-[9.5px]" style={{ color: c.text3 }}>
          {windowRange}
        </span>
      ) : null}
    </button>
  );
}

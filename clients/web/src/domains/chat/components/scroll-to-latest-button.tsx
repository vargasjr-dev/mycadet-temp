import { ChevronDown } from "lucide-react";

import { useTranslation } from "@/i18n";

import { ChatPill } from "@/components/chat-pill";

export function ScrollToLatestButton({
  onClick,
  isAssistantBusy = false,
}: {
  onClick: () => void;
  isAssistantBusy?: boolean;
}) {
  const { t } = useTranslation("chat");
  return (
    <ChatPill
      onClick={onClick}
      ariaLabel={t("scrollToLatestButton.aria")}
      size="regular"
      // `max-md:shadow-lg`: the pill needs a stronger shadow on mobile to
      // lift off the busy chat background. The shared ChatPill chrome keeps
      // `shadow-md` on desktop and for the other pill consumers.
      className="text-[var(--content-emphasised)] max-md:shadow-lg"
    >
      {isAssistantBusy && (
        <span aria-hidden className="inline-flex items-center gap-[3px]">
          {([-0.333, 0, -0.667] as const).map((delay, i) => (
            <span
              key={i}
              className="typing-dot block h-2 w-2 rounded-full bg-[var(--content-tertiary)]"
              style={{
                animation: "typing-dot-pulse 1s ease-in-out infinite",
                animationDelay: `${delay}s`,
              }}
            />
          ))}
        </span>
      )}
      {t("scrollToLatestButton.label")}
      <ChevronDown className="h-3 w-3" />
    </ChatPill>
  );
}

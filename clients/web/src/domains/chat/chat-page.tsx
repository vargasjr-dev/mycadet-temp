import { useConversationListQuery } from "@/hooks/conversation-queries";
import { Button } from "@mycadet/design-library";

import { ActiveChatView } from "@/domains/chat/active-chat-view";
import { useTranslation } from "@/i18n";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

export function ChatPage() {
  const { t } = useTranslation("chat");
  const assistantId = useActiveAssistantId();

  const { isError: conversationListIsError, refetch: refetchConversationList } =
    useConversationListQuery(assistantId);

  if (conversationListIsError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center">
        <p className="text-[var(--content-secondary)]">
          {t("chatPage.selfHostedUnreachable")}
        </p>
        <Button variant="primary" onClick={refetchConversationList}>
          {t("chatPage.tryAgain")}
        </Button>
      </div>
    );
  }

  return (
    <>
      <span data-slot="active-chat-view" hidden />
      <ActiveChatView />
    </>
  );
}

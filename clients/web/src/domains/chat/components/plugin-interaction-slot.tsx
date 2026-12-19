import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { pluginInteractionsSyncTag } from "@mycadet/assistant-api";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { Button, Card } from "@mycadet/design-library";
import {
  getPendingInteractions,
  type ConversationPendingInteractions,
} from "@/domains/chat/api/interactions";
import { plugininteractionresponsePost } from "@/generated/daemon/sdk.gen";
import { useTranslation } from "@/i18n";

type Prompt = NonNullable<ConversationPendingInteractions["pendingPlugin"]>;
type Decision = { accepted: true; text: string } | { accepted: false };

export function PluginInteractionSlot({
  conversationId,
}: {
  conversationId: string;
}) {
  const assistantId = useActiveAssistantId();
  const { data, refetch } = useQuery({
    queryKey: ["pending-plugin", assistantId, conversationId],
    queryFn: async () =>
      (await getPendingInteractions(assistantId, conversationId))
        .pendingPlugin ?? null,
    // Allow a change event to supersede an in-flight initial fetch.
    initialData: null,
    refetchOnMount: "always",
    gcTime: 0,
    retry: false,
  });
  useBusSubscription("sse.event", ({ message }) => {
    if (
      message.type === "sync_changed" &&
      message.tags.includes(pluginInteractionsSyncTag(conversationId))
    ) {
      void refetch();
    }
  });
  useBusSubscription("sse.opened", (event) => {
    if (event.assistantId === assistantId) {
      void refetch();
    }
  });
  if (!data) {
    return null;
  }
  return (
    <PluginInteractionCard
      key={data.requestId}
      prompt={data}
      submit={async (decision) => {
        const { response } = await plugininteractionresponsePost({
          path: { assistant_id: assistantId },
          body: { requestId: data.requestId, conversationId, decision },
          throwOnError: false,
        });
        if (!response?.ok && response?.status !== 404) {
          throw new Error("Plugin response failed");
        }
        await refetch();
      }}
    />
  );
}

// Plugin strings are rendered only as React text and textarea values.
export function PluginInteractionCard({
  prompt,
  submit,
}: {
  prompt: Prompt;
  submit: (decision: Decision) => Promise<void>;
}) {
  const { t } = useTranslation("chat");
  const [value, setValue] = useState(prompt.fields[0].value);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  async function decide(decision: Decision) {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setFailed(false);
    try {
      await submit(decision);
    } catch {
      setFailed(true);
      setSubmitting(false);
    }
  }
  return (
    <div className="mb-2">
      <Card.Root noPadding>
        <div className="flex flex-col gap-3 p-4">
          <label className="flex flex-col gap-2 break-words">
            {prompt.title}
            <textarea
              className="w-full resize-y rounded-lg border bg-transparent p-2"
              rows={3}
              maxLength={4096}
              value={value}
              disabled={submitting}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          {failed && (
            <div role="alert">{t("questionActions.submitFailed")}</div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outlined"
              disabled={submitting}
              onClick={() => void decide({ accepted: false })}
            >
              {prompt.dismiss.label}
            </Button>
            <Button
              variant="primary"
              disabled={submitting || !value.trim()}
              onClick={() =>
                void decide({ accepted: true, text: value.trim() })
              }
            >
              {prompt.accept.label}
            </Button>
          </div>
        </div>
      </Card.Root>
    </div>
  );
}

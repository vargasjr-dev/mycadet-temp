import { useState } from "react";

import {
  usePluginInteraction,
  type PluginDecision,
} from "@/domains/chat/hooks/use-plugin-interaction";
import { Button, Card } from "@mycadet/design-library";
import type { ConversationPendingInteractions } from "@/domains/chat/api/interactions";
import { useTranslation } from "@/i18n";

type Prompt = NonNullable<ConversationPendingInteractions["pendingPlugin"]>;

export function PluginInteractionSlot({
  conversationId,
}: {
  conversationId: string;
}) {
  const interaction = usePluginInteraction(conversationId);
  return interaction ? (
    <PluginInteractionCard
      key={interaction.prompt.requestId}
      {...interaction}
    />
  ) : null;
}

// Plugin strings are rendered only as React text and textarea values.
export function PluginInteractionCard({
  prompt,
  submit,
}: {
  prompt: Prompt;
  submit: (decision: PluginDecision) => Promise<void>;
}) {
  const { t } = useTranslation("chat");
  const [value, setValue] = useState(prompt.fields[0].value);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  async function decide(decision: PluginDecision) {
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

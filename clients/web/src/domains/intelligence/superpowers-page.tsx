import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { SuperpowersTab } from "@/domains/intelligence/components/superpowers/superpowers-tab";

export function SuperpowersPage() {
  const assistantId = useActiveAssistantId();
  return <SuperpowersTab assistantId={assistantId} />;
}

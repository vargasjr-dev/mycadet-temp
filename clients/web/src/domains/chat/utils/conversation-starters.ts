export interface ConversationStarter {
  id: string;
  label: string;
  /** Sent verbatim as the first user message when the chip is clicked. */
  prompt: string;
  category?: string | null;
  batch?: number;
}

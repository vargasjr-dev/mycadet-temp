import { z } from "zod";

/**
 * Identifiers for the different agents/subsystems that consume LLM tokens.
 */
export const usageActorSchema = z.enum([
  "main_agent",
  "context_compactor",
  "task_classifier",
  "title_generator",
  "ambient_analyzer",
  "suggestion_generator",
  "computer_use_agent",
  "memory_embedding",
  "llm_call_site",
]);
export type UsageActor = z.infer<typeof usageActorSchema>;

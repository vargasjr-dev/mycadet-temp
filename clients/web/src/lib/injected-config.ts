import z from "zod";

export const InjectedConfigSchema = z.object({
  assistantId: z.string().min(1),
  /** Serving assistant's display name, stamped by every host that fronts one assistant. */
  assistantName: z.string().optional(),
  interfaceId: z.string().optional(),
  sameOriginLiveVoice: z.boolean().optional(),
});

type InjectedConfig = z.infer<typeof InjectedConfigSchema>;

export function readInjectedConfig(): InjectedConfig {
  const parsed = InjectedConfigSchema.safeParse(window.__CADET_CONFIG__);
  if (!parsed.success) {
    throw new Error(
      "No usable injected config. The serving host must stamp a truthy assistantId",
    );
  }
  return parsed.data;
}

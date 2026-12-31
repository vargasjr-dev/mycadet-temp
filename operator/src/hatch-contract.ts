import { z } from "zod";

/** The provider selection shared by interactive hatch clients. */
export const HatchProviderSchema = z
  .object({
    name: z.string().min(1),
    /** Empty for a keyless endpoint or an explicit skip. */
    key: z.string().optional(),
    model: z
      .string()
      .trim()
      .min(1)
      .regex(/^[^,]+$/)
      .optional(),
    baseUrl: z.url({ protocol: /^https?$/ }).optional(),
  })
  .refine(({ name, model, baseUrl }) => {
    if (name === "openai-compatible") return !!baseUrl && !!model;
    return !baseUrl && (name !== "ollama" || !!model);
  });
export type HatchProvider = z.infer<typeof HatchProviderSchema>;

export const HatchOptionsSchema = z.object({
  remote: z
    .string()
    .nullish()
    .catch(undefined)
    .transform((remote) => remote ?? "local"),
  provider: HatchProviderSchema.nullish(),
});
export type HatchOptions = Partial<z.output<typeof HatchOptionsSchema>>;

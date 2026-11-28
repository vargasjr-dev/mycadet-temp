import z from "zod";

/**
 * The runtime config a shell injects (`window.__CADET_CONFIG__`). This schema
 * is the single shape: hosts stamp it, served bundles parse the window
 * through it instead of re-declaring per-file object types.
 *
 * Deliberately remote-agnostic: the config carries the identity a served
 * surface needs (which assistant, its name) and nothing about which kind of
 * host serves it — the bundle's transport is same-origin regardless, and the
 * device id is the client's own (generated and persisted client side, like
 * every other client), never a host stamp.
 *
 * The URL fields are distinct origins in the topology, not synonyms:
 * `cloudUrl` is the cloud API base and `hubUrl` the cloud hub SPA the
 * pairing/settings pages link back to. The cloud login base is
 * deliberately absent: the loopback handoff reads it from the build's
 * environment seed (see startLoopbackAuth), keeping this config to the
 * origins a served bundle can't infer.
 */
export const InjectedConfigSchema = z.object({
  /** Serving assistant's id — required truthy: a host that can't name its assistant doesn't serve the bundle. */
  assistantId: z.string().min(1),
  /** Serving assistant's display name, stamped by every host that fronts one assistant. */
  assistantName: z.string().optional(),
  /** The embedding shell's interface id; absent in plain browsers. A newer host may name an interface this bundle doesn't know — the enum vetting lives in client-identity, which falls back to "web". */
  interfaceId: z.string().optional(),
});

type InjectedConfig = z.infer<typeof InjectedConfigSchema>;

/**
 * The parsed injected config. Every host that serves the bundle stamps a
 * usable one — a missing or unparseable stamp is a broken host, and fails
 * loudly here instead of booting the bundle on a made-up id.
 */
export function readInjectedConfig(): InjectedConfig {
  const parsed = InjectedConfigSchema.safeParse(window.__CADET_CONFIG__);
  if (!parsed.success) {
    throw new Error(
      "No usable injected config — the serving host must stamp a truthy assistantId",
    );
  }
  return parsed.data;
}

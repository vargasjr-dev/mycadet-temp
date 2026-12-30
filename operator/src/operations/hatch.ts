import { z } from "zod";
import type { LifecycleReporter } from "../lifecycle-reporter";
import { ensureLockfile } from "../lockfile";
import { notifyGatewayOfPublicUrl } from "../ingress-url";
import { getGatewayUrl } from "../lockfile-contract";
import { hatchCloud } from "../remotes/cloud/hatch";
import { hatchDocker } from "../remotes/docker/hatch";
import { hatchLocal } from "../remotes/local/hatch";
import { hatchBaseten } from "../remotes/baseten/hatch";
import { hatchNameConflict } from "./lookup";
import { HatchAssistantResult } from "./types";

/**
 * The hatch operation: the scoped surface's provision door. Unlike the
 * other operations it takes NO entry — a hatch creates one — so the router
 * switches on the REQUESTED remote, not `entry.cloud`.
 *
 * Every remote's leg owns the same post-hatch mechanics: the local arm
 * leases the guardian token, sets up the provider credentials, and
 * registers a Cadet-Cloud pick with the platform, exactly like the docker
 * leg; the baseten leg records the sandbox and its token the same way. The
 * interactive provider prompt stays at the CLI's command layer (it needs a
 * TTY), and so does the narration — the art banner and the hatched summary
 * print once, after this op returns, whatever the remote was.
 *
 * The local arm is the pure provision core under the machine-wide hatch
 * lock. The docker arm is the same shape at docker scale: toolchain check,
 * image acquisition (pull, or build from a source tree for the CLI's
 * --watch / --source flows), the network/volume stack, the config-overlay
 * staging, the containers, then the readiness wait and guardian-token
 * lease. The cloud arm is the platform hatch call with the caller's stored
 * token. The baseten arm builds, pushes, and creates the sandbox.
 */
export const HatchAssistantParamsSchema = z
  .object({
    remote: z
      .string()
      .nullish()
      .catch(undefined)
      .transform((remote) => remote ?? "local"),
    name: z.string().nullable().optional(),
    watch: z.boolean().optional(),
    /** Show the arms' per-service startup logs (the local leg). */
    verbose: z.boolean().optional(),
    /** The caller's release version. */
    version: z.string().optional(),
    /** docker arm: build images from a source tree instead of pulling. */
    sourcePath: z.string().nullable().optional(),
    netnsContainer: z.string().optional(),
    gatewayPort: z.number().optional(),
    assistantCaCertPath: z.string().optional(),
    /** Undefined skips provider credential setup. */
    provider: z.string().nullable().optional(),
    precollectedApiKey: z.string().optional(),
    providerConfig: z
      .object({
        baseUrl: z.string().optional(),
        models: z.array(z.string()),
      })
      .optional(),
    /** In-process narration sink; never accepted from HTTP callers. */
    reporter: z
      .custom<LifecycleReporter>(
        (value) =>
          value !== null &&
          typeof value === "object" &&
          ["progress", "log", "warn", "error"].every(
            (key) =>
              key in value && typeof Reflect.get(value, key) === "function",
          ),
      )
      .optional(),
  })
  .catch({ remote: "local" });

export type HatchAssistantParams = z.infer<typeof HatchAssistantParamsSchema>;

export async function hatchAssistant(
  params: HatchAssistantParams,
): Promise<HatchAssistantResult> {
  const result = await hatchRemote(params);
  // A failed hatch still leaves the lockfile behind — an empty registry (and
  // its xdg directory), so the assistant's absence is recorded state and the
  // next writer has its home.
  if (!result.ok) ensureLockfile();
  // One ingress publication for every leg: once the lease has handed the
  // entry a guardian token, tell the gateway its own public address — the
  // entry's gateway URL — so the pairing mint reads a saved value instead
  // of falling back to the internal bind port. Best-effort; the tunnel's
  // later publication supersedes it (its tag owns the reconcile).
  if (result.ok && result.ready && result.assistant) {
    await notifyGatewayOfPublicUrl({
      publicUrl: getGatewayUrl(result.assistant),
      assistantId: result.assistant.assistantId,
      managedBy: "hatch",
    });
  }
  return result;
}

async function hatchRemote(
  params: HatchAssistantParams,
): Promise<HatchAssistantResult> {
  // No two assistants may share a name — ids key the lockfile, the token
  // files, and the docker resources. Refused here, before any leg runs, so
  // every remote answers 409 without building or starting anything. (The
  // local leg's withLocalHatchLock serializes cross-process starts for port
  // allocation; the name check itself lives only here.)
  if (params.name) {
    const conflict = hatchNameConflict(params.name);
    if (conflict) {
      return {
        ok: false,
        status: 409,
        error: conflict,
        assistantId: params.name,
      };
    }
  }
  switch (params.remote) {
    case "local": {
      const {
        name,
        watch,
        verbose,
        version,
        provider,
        precollectedApiKey,
        providerConfig,
        reporter,
      } = params;
      return await hatchLocal({
        name,
        watch,
        verbose,
        version,
        provider,
        precollectedApiKey,
        providerConfig,
        reporter,
      });
    }
    case "docker": {
      const {
        name,
        watch,
        sourcePath,
        netnsContainer,
        gatewayPort,
        assistantCaCertPath,
        version,
        provider,
        precollectedApiKey,
        providerConfig,
        reporter,
      } = params;
      return await hatchDocker({
        name,
        watch,
        sourcePath,
        netnsContainer,
        gatewayPort,
        assistantCaCertPath,
        version,
        provider,
        precollectedApiKey,
        providerConfig,
        reporter,
      });
    }
    case "baseten": {
      const { name, verbose, version, reporter } = params;
      return await hatchBaseten({
        name: name ?? undefined,
        verbose,
        version,
        reporter,
      });
    }
    case "cloud": {
      return await hatchCloud();
    }
    default:
      return {
        ok: false,
        status: 400,
        error: `the hatch operation does not support the '${params.remote}' remote`,
      };
  }
}

import {
  type CredentialMetadata,
  getCredentialMetadata,
  upsertCredentialMetadata,
} from "../tools/credentials/metadata-store.js";
import { serverUseDenialReason } from "../tools/credentials/tool-policy.js";
import { ACP_SERVICE } from "./acp-credentials.js";

export const ACP_SPAWN_TOOL = "acp_spawn";

/**
 * `usageDescription` recorded on `acp/claude_oauth_token` when a record is
 * created, shared by the spawn-time ensure and the Connect repair so the two
 * paths can't describe the same credential differently.
 */
export const ACP_CLAUDE_OAUTH_USAGE_DESCRIPTION =
  "Claude OAuth token for ACP agent authentication";

/**
 * Stable, machine-readable marker carried on the `FailedDependencyError.details`
 * when a `claude-agent-acp` spawn is missing `CLAUDE_CODE_OAUTH_TOKEN`. Threaded
 * through the tool result / error payload as a structured field so clients can
 * offer the inline "Connect Claude Code" flow instead of re-parsing the human
 * message string. Kept in lockstep with the web literal in
 * `clients/web/src/domains/chat/utils/acp-connect.ts`.
 */
export const ACP_CLAUDE_OAUTH_MISSING_CODE = "acp_claude_oauth_missing";

/**
 * The metadata an `acp/<field>` credential has once the `acp_spawn` read policy
 * is ensured, given what is stored now. This is the single definition of that
 * decision: {@link ensureAcpCredentialPolicy} persists the result and
 * {@link acpSpawnCredentialDenialReason} evaluates it without writing.
 *
 * The policy is only repaired for legacy/unmanaged cases:
 *
 * - No metadata at all: a record with `allowedTools: ["acp_spawn"]` and the
 *   caller's `usageDescription`.
 * - Metadata with an empty `allowedTools`: default provisioning path (user ran
 *   `credentials set` without `--allowed-tools`), so `acp_spawn` is added.
 * - Metadata with a non-empty `allowedTools`: explicit policy set by the
 *   user/admin, returned as the very same object so callers can tell by
 *   identity that there is nothing to persist. It stands even when `acp_spawn`
 *   is absent; the broker denies the read and the caller decides whether that's
 *   fatal.
 *
 * Everything else on an existing record, `allowedDomains` included, is
 * preserved.
 */
function projectEnsuredAcpPolicy(
  meta: CredentialMetadata | undefined,
  field: string,
  usageDescription?: string,
): CredentialMetadata {
  if (!meta) {
    return {
      credentialId: "",
      service: ACP_SERVICE,
      field,
      allowedTools: [ACP_SPAWN_TOOL],
      allowedDomains: [],
      usageDescription,
      createdAt: 0,
      updatedAt: 0,
    };
  }
  if ((meta.allowedTools ?? []).length === 0) {
    return { ...meta, allowedTools: [ACP_SPAWN_TOOL] };
  }
  return meta;
}

/**
 * Bring the stored metadata for `acp/<field>` up to the policy
 * {@link projectEnsuredAcpPolicy} describes, writing only the fields that
 * projection decides and only when it differs from what is stored.
 */
export async function ensureAcpCredentialPolicy(
  field: string,
  usageDescription: string,
): Promise<void> {
  const meta = getCredentialMetadata(ACP_SERVICE, field);
  const ensured = projectEnsuredAcpPolicy(meta, field, usageDescription);
  if (ensured === meta) {
    return;
  }
  await upsertCredentialMetadata(ACP_SERVICE, field, {
    allowedTools: ensured.allowedTools,
    usageDescription: ensured.usageDescription,
  });
}

/**
 * Make `acp/<field>` readable by the spawn: union `acp_spawn` into any existing
 * `allowedTools` and drop any domain restriction, in ONE write and only when the
 * stored record fails either half. This is the whole repair the Connect flow
 * performs, so a new dimension of {@link serverUseDenialReason} is repaired in
 * exactly one place.
 *
 * Unlike {@link ensureAcpCredentialPolicy} (which PRESERVES an explicit non-empty
 * policy so a passive spawn can't silently widen it), this is for the EXPLICIT
 * Connect flow: a user connecting Claude is a deliberate opt-in to `acp_spawn`,
 * so granting it makes the CTA actually repair a policy-denied credential instead
 * of dead-looping the missing-token card. Domains are cleared under the same
 * opt-in: this field is OAuth-only and server-use-only, and the broker refuses a
 * domain-restricted credential server-side, so a lingering restriction would keep
 * every spawn failing even after a successful connect.
 */
export async function repairAcpSpawnPolicy(
  field: string,
  usageDescription: string,
): Promise<void> {
  const meta = getCredentialMetadata(ACP_SERVICE, field);
  const tools = meta?.allowedTools ?? [];
  const spawnAllowed = tools.includes(ACP_SPAWN_TOOL);
  const domainUnrestricted = (meta?.allowedDomains ?? []).length === 0;
  if (meta && spawnAllowed && domainUnrestricted) {
    return;
  }
  await upsertCredentialMetadata(ACP_SERVICE, field, {
    allowedTools: spawnAllowed ? tools : [...tools, ACP_SPAWN_TOOL],
    allowedDomains: [],
    // Only a fresh record takes the description; an existing one keeps its own.
    ...(meta ? {} : { usageDescription }),
  });
}

/**
 * Why the `acp_spawn` broker read for `acp/<field>` would be denied, or
 * `undefined` when it would be permitted. Lets a connected-status check avoid
 * reporting "connected" for a token the spawn is policy-denied from reading
 * (which would otherwise hide the repair CTA and trap the user in a
 * missing-token loop).
 *
 * The verdict comes from `serverUseDenialReason`, the single policy source the
 * broker itself consults, so the status check and the spawn read can never
 * disagree. The stored metadata is first run through
 * {@link projectEnsuredAcpPolicy}, the same repair the spawn persists, computed
 * in memory and never written: this runs on a side-effect-free GET route, so it
 * has to predict what the spawn's ensure-then-read sequence would do rather
 * than perform it.
 */
export function acpSpawnCredentialDenialReason(
  field: string,
): string | undefined {
  const meta = getCredentialMetadata(ACP_SERVICE, field);
  return serverUseDenialReason(
    projectEnsuredAcpPolicy(meta, field),
    ACP_SPAWN_TOOL,
    ACP_SERVICE,
    field,
  );
}

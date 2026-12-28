/**
 * The custom (ssh-reachable) topology's gateway-command surface.
 *
 * The transport is known — the machine is ssh-reachable (`retireCustom`
 * already ssh's to `root@<host>`) — but the lockfile records nothing about
 * how the gateway CLI is invoked on the machine (no instance dir, service
 * manager, or runtime layout), so the invocation itself is a stub until
 * that state is recorded.
 */
import type { LockfileAssistant } from "../../lockfile-contract";

export async function customGatewayCommand(
  entry: LockfileAssistant,
  _args: string[],
): Promise<string> {
  throw new Error(
    `Running the gateway's commands on a custom (SSH) assistant isn't wired ` +
      `up yet — '${entry.assistantId}' records no gateway CLI invocation ` +
      "state on its machine.",
  );
}

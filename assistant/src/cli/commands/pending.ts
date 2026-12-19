import type { Command } from "commander";

import { applyCommandHelp, subcommand } from "../lib/cli-command-help.js";
import { registerCommand } from "../lib/register-command.js";
import { log } from "../logger.js";
import { pendingHelp } from "./pending.help.js";

export function registerPendingCommand(program: Command): void {
  registerCommand(program, {
    name: pendingHelp.name,
    transport: "local",
    description: pendingHelp.description,
    build: (pending) => {
      applyCommandHelp(pending, pendingHelp);

      // The "ls" alias is not expressible in CliCommandHelp, so it is
      // attached imperatively after the declarative registration.
      subcommand(pending, "list")
        .alias("ls")
        .action(
          async (opts: {
            kind?: string;
            conversation?: string;
            json?: boolean;
          }) => {
            try {
              const { listPendingIndex } =
                await import("../../runtime/pending-index.js");
              let interactions = listPendingIndex();

              if (opts.kind) {
                interactions = interactions.filter((i) => i.kind === opts.kind);
              }
              if (opts.conversation) {
                interactions = interactions.filter(
                  (i) => i.conversationId === opts.conversation,
                );
              }

              if (opts.json) {
                console.log(JSON.stringify(interactions, null, 2));
                return;
              }

              if (interactions.length === 0) {
                console.log("No pending interactions.");
                return;
              }

              const kindWidth = Math.max(
                4,
                ...interactions.map((i) => i.kind.length),
              );
              const header = `${"KIND".padEnd(kindWidth)}  ${"REQUEST ID".padEnd(36)}  ${"CONVERSATION".padEnd(36)}  DETAILS`;
              console.log(header);

              for (const i of interactions) {
                const details = i.toolName
                  ? `${i.toolName} (${i.riskLevel ?? "?"})`
                  : "";
                console.log(
                  `${i.kind.padEnd(kindWidth)}  ${i.requestId.padEnd(36)}  ${(i.conversationId ?? "-").padEnd(36)}  ${details}`,
                );
              }

              console.log(`\n${interactions.length} pending interaction(s)`);
            } catch (err) {
              log.error({ err }, "Failed to list pending interactions");
              process.exitCode = 1;
            }
          },
        );
    },
  });
}

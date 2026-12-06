import type { Command } from "commander";

import type { ConversationGroupRow } from "../../persistence/group-crud.js";
import { subcommand } from "../lib/cli-command-help.js";
import { log } from "../logger.js";
import { resolveConversationId } from "../utils/conversation-id.js";

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function formatGroupRow(g: ConversationGroupRow): string {
  const kind = g.isSystemGroup ? "system" : "custom";
  const icon = g.icon ? ` ${g.icon}` : "";
  return `  ${g.name}${icon}  (${kind}, id: ${g.id})`;
}

export function registerConversationsGroupsCommand(parent: Command): void {
  const groups = subcommand(parent, "groups");

  subcommand(groups, "list").action(async () => {
    const { listGroups } = await import("../../persistence/group-crud.js");
    const all = listGroups();
    if (all.length === 0) {
      log.info("No groups");
      return;
    }
    for (const g of all) {
      log.info(formatGroupRow(g));
    }
  });

  subcommand(groups, "create").action(
    async (name: string, opts?: { icon?: string }) => {
      const { createGroup, listGroups } =
        await import("../../persistence/group-crud.js");
      const { publishConversationListChanged } =
        await import("../../runtime/sync/resource-sync-events.js");

      const trimmed = name.trim();
      if (!trimmed) {
        log.error("Error: name is required and must be a non-empty string");
        process.exitCode = 1;
        return;
      }

      const lowered = trimmed.toLowerCase();
      const existing = listGroups().find(
        (g) => g.name.trim().toLowerCase() === lowered,
      );
      if (existing?.isSystemGroup) {
        log.error(
          `Error: "${existing.name}" is a built-in system group and cannot be recreated. Move conversations into it directly with 'assistant conversations groups move'.`,
        );
        process.exitCode = 1;
        return;
      }
      if (existing) {
        log.info(
          `Group "${existing.name}" already exists (id: ${existing.id}). Reusing it — no new group was created.`,
        );
        return;
      }

      const group = createGroup(trimmed, opts?.icon ?? null);
      publishConversationListChanged("created");
      log.info(
        `Created group "${group.name}" (id: ${group.id}). It now appears in the sidebar; file conversations into it with 'assistant conversations groups move'.`,
      );
    },
  );

  subcommand(groups, "move").action(
    async (groupRef: string, opts?: { conversation?: string }) => {
      const { fileConversationIntoGroup } =
        await import("../../persistence/group-reference.js");

      let conversationId: string;
      try {
        conversationId = resolveConversationId({
          explicit: opts?.conversation,
          failureHelp:
            "No conversation ID provided. Pass --conversation <id>, or run from a conversation (__CONVERSATION_ID).",
        });
      } catch (err) {
        log.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }

      const result = fileConversationIntoGroup(conversationId, groupRef);
      if (!result.ok) {
        log.error(`Error: ${result.message}`);
        process.exitCode = 1;
        return;
      }
      if (result.alreadyInGroup) {
        log.info(`Conversation is already in group "${result.groupName}".`);
        return;
      }
      const notes: string[] = [];
      if (result.pinned) {
        notes.push("It is now pinned.");
      }
      if (result.demoted) {
        notes.push(
          `Moving into ${result.groupName} demotes it out of the Recents listing.`,
        );
      }
      if (result.surfacedConversation) {
        notes.push(
          "Note: this is a non-standard conversation, so filing it here also surfaces it into the sidebar.",
        );
      }
      log.info(
        [
          `Moved the conversation to group "${result.groupName}".`,
          ...notes,
        ].join(" "),
      );
    },
  );
}

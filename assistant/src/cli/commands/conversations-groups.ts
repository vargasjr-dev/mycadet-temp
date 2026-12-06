import type { Command } from "commander";

import { cliIpcCall, exitFromIpcResult } from "../../ipc/cli-client.js";
import { subcommand } from "../lib/cli-command-help.js";
import { log } from "../logger.js";
import { resolveConversationId } from "../utils/conversation-id.js";

type GroupRow = {
  id: string;
  name: string;
  icon: string | null | undefined;
  sortPosition: number;
  isSystemGroup: boolean;
};

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerConversationsGroupsCommand(parent: Command): void {
  const groups = subcommand(parent, "groups");

  subcommand(groups, "list").action(async () => {
    const result = await cliIpcCall<{ groups: GroupRow[] }>("groups_list", {});
    if (!result.ok) {
      return exitFromIpcResult(result);
    }
    const all = result.result!.groups;
    if (all.length === 0) {
      log.info("No groups");
      return;
    }
    for (const g of all) {
      const kind = g.isSystemGroup ? "system" : "custom";
      const icon = g.icon ? ` ${g.icon}` : "";
      log.info(`  ${g.name}${icon}  (${kind}, id: ${g.id})`);
    }
  });

  subcommand(groups, "create").action(
    async (name: string, opts?: { icon?: string }) => {
      const trimmed = name.trim();
      if (!trimmed) {
        log.error("Error: name is required and must be a non-empty string");
        process.exitCode = 1;
        return;
      }

      const listed = await cliIpcCall<{ groups: GroupRow[] }>(
        "groups_list",
        {},
      );
      if (!listed.ok) {
        return exitFromIpcResult(listed);
      }
      const lowered = trimmed.toLowerCase();
      const existing = listed.result!.groups.find(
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

      const result = await cliIpcCall<GroupRow>("groups_create", {
        body: { name: trimmed, icon: opts?.icon ?? null },
      });
      if (!result.ok) {
        return exitFromIpcResult(result);
      }
      const group = result.result!;
      log.info(
        `Created group "${group.name}" (id: ${group.id}). It now appears in the sidebar; file conversations into it with 'assistant conversations groups move'.`,
      );
    },
  );

  subcommand(groups, "move").action(
    async (groupRef: string, opts?: { conversation?: string }) => {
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

      const result = await cliIpcCall<{
        ok: boolean;
        conversationId: string;
        groupId: string;
        groupName: string;
        alreadyInGroup: boolean;
        pinned: boolean;
        demoted: boolean;
        surfacedConversation: boolean;
      }>("setConversationGroup", {
        pathParams: { id: conversationId },
        body: { group: groupRef },
      });
      if (!result.ok) {
        return exitFromIpcResult(result);
      }

      const moved = result.result!;
      if (moved.alreadyInGroup) {
        log.info(`Conversation is already in group "${moved.groupName}".`);
        return;
      }
      const notes: string[] = [];
      if (moved.pinned) {
        notes.push("It is now pinned.");
      }
      if (moved.demoted) {
        notes.push(
          `Moving into ${moved.groupName} demotes it out of the Recents listing.`,
        );
      }
      if (moved.surfacedConversation) {
        notes.push(
          "Note: this is a non-standard conversation, so filing it here also surfaces it into the sidebar.",
        );
      }
      log.info(
        [
          `Moved the conversation to group "${moved.groupName}".`,
          ...notes,
        ].join(" "),
      );
    },
  );
}

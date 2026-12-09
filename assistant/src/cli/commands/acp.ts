import type { Command } from "commander";

import { cliIpcCall, exitFromIpcResult } from "../../ipc/cli-client.js";
import { applyCommandHelp, subcommand } from "../lib/cli-command-help.js";
import { confirmPrompt } from "../lib/confirm-prompt.js";
import { registerCommand } from "../lib/register-command.js";
import { log } from "../logger.js";
import { writeOutput } from "../output.js";
import { acpHelp } from "./acp.help.js";

interface AcpAgentEntry {
  id: string;
  command: string;
  description?: string | null;
  source: string;
  available: boolean;
  unavailableReason?: string;
  setupHint?: string;
}

interface ListAcpAgentsResponse {
  agents: AcpAgentEntry[];
}

interface AcpSessionEntry {
  acpSessionId: string;
  agentId: string;
  status: string;
  startedAt: number;
  completedAt?: number | null;
  error?: string | null;
  model?: string;
  usedTokens?: number;
  contextSize?: number;
  costAmount?: number;
  costCurrency?: string;
  authErrorCode?: string;
}

interface ListAcpSessionsResponse {
  sessions: AcpSessionEntry[];
}

interface SpawnAcpSessionResponse {
  acpSessionId: string;
  protocolSessionId: string;
  agent: string;
  requestedModel: string | null;
  effectiveModel: string | null;
  modelWarning?: string;
}

interface SteerAcpSessionResponse {
  acpSessionId: string;
  steered: boolean;
  resumed?: boolean;
  approvalPending?: boolean;
}

interface CancelAcpSessionResponse {
  acpSessionId: string;
  cancelled: boolean;
}

interface CloseAcpSessionResponse {
  acpSessionId: string;
  closed: boolean;
}

interface DeleteAcpSessionResponse {
  deleted: boolean;
}

interface BulkDeleteAcpSessionsResponse {
  deleted: number;
}

function formatTokens(n: number | undefined): string {
  if (n === undefined) {
    return "-";
  }
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function registerAcpCommand(program: Command): void {
  registerCommand(program, {
    name: acpHelp.name,
    transport: "ipc",
    description: acpHelp.description,
    build: (acp) => {
      applyCommandHelp(acp, acpHelp);

      subcommand(acp, "spawn").action(
        async (
          agent: string,
          task: string,
          opts: {
            conversation?: string;
            cwd?: string;
            model?: string;
            json?: boolean;
          },
          cmd: Command,
        ) => {
          if (!agent?.trim() || !task?.trim()) {
            log.error("Agent and task are required");
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<SpawnAcpSessionResponse>(
            "acp_spawn",
            {
              body: {
                agent: agent.trim(),
                task: task.trim(),
                conversationId: opts.conversation,
                ...(opts.cwd ? { cwd: opts.cwd } : {}),
                ...(opts.model ? { model: opts.model } : {}),
              },
            },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          const r = result.result ?? {
            acpSessionId: "",
            protocolSessionId: "",
            agent: agent.trim(),
            requestedModel: null,
            effectiveModel: null,
          };
          log.info(`Spawned ${r.agent} session: ${r.acpSessionId}`);
          if (r.modelWarning) {
            log.warn(r.modelWarning);
          }
        },
      );

      subcommand(acp, "sessions").action(
        async (
          opts: { limit?: string; conversation?: string; json?: boolean },
          cmd: Command,
        ) => {
          const queryParams: Record<string, string> = {};
          if (opts.limit) {
            queryParams.limit = opts.limit;
          }
          if (opts.conversation) {
            queryParams.conversationId = opts.conversation;
          }

          const result = await cliIpcCall<ListAcpSessionsResponse>(
            "acp_list_sessions",
            { queryParams },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          const sessions = result.result?.sessions ?? [];
          if (sessions.length === 0) {
            log.info("No ACP sessions found.");
            return;
          }
          for (const s of sessions) {
            const bits = [
              `${s.status}`,
              s.model ? `model ${s.model}` : null,
              s.usedTokens !== undefined
                ? `${formatTokens(s.usedTokens)} tok`
                : null,
              s.costAmount !== undefined ? `$${s.costAmount.toFixed(4)}` : null,
              s.error ? `error: ${s.error}` : null,
              s.authErrorCode ? `auth: ${s.authErrorCode}` : null,
            ].filter(Boolean);
            log.info(`${s.acpSessionId}  ${bits.join("  ")}`);
          }
        },
      );

      subcommand(acp, "agents").action(
        async (opts: { json?: boolean }, cmd: Command) => {
          const result =
            await cliIpcCall<ListAcpAgentsResponse>("acp_list_agents");

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          for (const a of result.result?.agents ?? []) {
            const bits = [
              a.available ? "available" : "unavailable",
              `(${a.command})`,
              a.source === "config" ? "configured" : "bundled",
              a.setupHint ? `— ${a.setupHint}` : null,
            ].filter(Boolean);
            log.info(`${a.id}  ${bits.join(" ")}`);
          }
        },
      );

      subcommand(acp, "steer").action(
        async (
          id: string,
          instructionParts: string[],
          opts: { json?: boolean },
          cmd: Command,
        ) => {
          const instruction = (instructionParts ?? []).join(" ").trim();
          if (!id?.trim() || !instruction) {
            log.error("Session ID and instruction are required");
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<SteerAcpSessionResponse>(
            "acp_steer",
            {
              pathParams: { id: id.trim() },
              body: { instruction: instruction.trim() },
            },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          const r = result.result ?? {
            acpSessionId: id.trim(),
            steered: false,
          };
          if (r.approvalPending) {
            log.info(
              `Resume of session ${r.acpSessionId} awaits guardian approval; steering continues once approved.`,
            );
          } else {
            log.info(`Steered session ${r.acpSessionId}`);
          }
        },
      );

      subcommand(acp, "cancel").action(
        async (id: string, opts: { json?: boolean }, cmd: Command) => {
          if (!id?.trim()) {
            log.error("Session ID is required");
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<CancelAcpSessionResponse>(
            "acp_cancel",
            { pathParams: { id: id.trim() } },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          const cancelled = result.result?.cancelled ?? false;
          log.info(
            cancelled
              ? `Cancelled session ${id.trim()}`
              : `Session ${id.trim()} was not cancelled (already terminal)`,
          );
        },
      );

      subcommand(acp, "close").action(
        async (id: string, opts: { json?: boolean }, cmd: Command) => {
          if (!id?.trim()) {
            log.error("Session ID is required");
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<CloseAcpSessionResponse>(
            "acp_close",
            { pathParams: { id: id.trim() } },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          const closed = result.result?.closed ?? false;
          log.info(
            closed
              ? `Closed session ${id.trim()}`
              : `Session ${id.trim()} was not closed (not completed)`,
          );
        },
      );

      subcommand(acp, "delete").action(
        async (
          id: string,
          opts: { force?: boolean; json?: boolean },
          cmd: Command,
        ) => {
          const sessionId = id?.trim();
          if (!sessionId) {
            log.error("Session ID is required");
            process.exitCode = 1;
            return;
          }

          if (!opts.force) {
            const decision = await confirmPrompt({
              question: `Delete session "${sessionId}" from history? [y/N] `,
              isTTY: Boolean(process.stdin.isTTY),
              refuseNonInteractiveMessage: `Refusing to delete session "${sessionId}" non-interactively. Pass --force to confirm.`,
            });
            if (decision === "non-interactive") {
              process.exitCode = 1;
              return;
            }
            if (decision === "denied") {
              log.info("Delete cancelled.");
              return;
            }
          }

          const result = await cliIpcCall<DeleteAcpSessionResponse>(
            "acp_delete_session",
            { pathParams: { id: sessionId } },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(
            result.result?.deleted
              ? `Deleted session: ${sessionId}`
              : `Session ${sessionId} was not in history (already gone)`,
          );
        },
      );

      subcommand(acp, "clear").action(
        async (
          opts: { completed?: boolean; force?: boolean; json?: boolean },
          cmd: Command,
        ) => {
          if (!opts.completed) {
            log.error("Pass --completed to clear every terminal session");
            process.exitCode = 1;
            return;
          }

          if (!opts.force) {
            const decision = await confirmPrompt({
              question:
                "Delete every terminal session (completed/failed/cancelled) from history? [y/N] ",
              isTTY: Boolean(process.stdin.isTTY),
              refuseNonInteractiveMessage:
                "Refusing to clear session history non-interactively. Pass --force to confirm.",
            });
            if (decision === "non-interactive") {
              process.exitCode = 1;
              return;
            }
            if (decision === "denied") {
              log.info("Clear cancelled.");
              return;
            }
          }

          const result = await cliIpcCall<BulkDeleteAcpSessionsResponse>(
            "acp_bulk_delete_sessions",
            { queryParams: { status: "completed" } },
          );

          if (!result.ok) {
            return exitFromIpcResult(result, cmd);
          }

          if (opts.json) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(`Deleted ${result.result?.deleted ?? 0} session(s)`);
        },
      );
    },
  });
}

import type { Command } from "commander";

import { cliIpcCall, exitCodeFromIpcResult } from "../../ipc/cli-client.js";
import { applyCommandHelp, subcommand } from "../lib/cli-command-help.js";
import { registerCommand } from "../lib/register-command.js";
import { log } from "../logger.js";
import { shouldOutputJson, writeError, writeOutput } from "../output.js";
import { callsHelp } from "./calls.help.js";

interface CallsStartResponse {
  callSessionId: string;
  callSid: string;
  status: string;
  toNumber: string;
  fromNumber: string;
  callerIdentityMode: string;
}

interface CallsStatusResponse {
  callSessionId: string;
  conversationId: string;
  status: string;
  toNumber: string;
  fromNumber: string;
  provider: string;
  providerCallSid: string | null;
  task: string;
  startedAt: string | null;
  endedAt: string | null;
  lastError: string | null;
  pendingQuestion: { id?: string; questionText?: string } | null;
  createdAt: string;
  updatedAt: string;
}

interface CallsCancelResponse {
  callSessionId: string;
  status: string;
}

export function registerCallsCommand(program: Command): void {
  registerCommand(program, {
    name: callsHelp.name,
    transport: "local",
    description: callsHelp.description,
    build: (calls) => {
      applyCommandHelp(calls, callsHelp);

      subcommand(calls, "start").action(
        async (
          phoneNumber: string,
          opts: {
            task?: string;
            context?: string;
            from?: string;
            conversation?: string;
            json?: boolean;
          },
          cmd: Command,
        ) => {
          if (!phoneNumber?.trim()) {
            writeError(cmd, "Phone number is required");
            process.exitCode = 1;
            return;
          }
          if (!opts.task?.trim()) {
            writeError(
              cmd,
              "--task is required: what should the call accomplish?",
            );
            process.exitCode = 1;
            return;
          }
          if (!opts.conversation) {
            writeError(
              cmd,
              "--conversation is required: the call session attaches to a conversation.",
            );
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<CallsStartResponse>("calls_start", {
            body: {
              phoneNumber: phoneNumber.trim(),
              task: opts.task.trim(),
              ...(opts.context ? { context: opts.context } : {}),
              conversationId: opts.conversation,
              ...(opts.from ? { callerIdentityMode: opts.from } : {}),
            },
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "Call failed to start");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(
            [
              "Call initiated successfully.",
              `  Call Conversation ID: ${result.result.callSessionId}`,
              `  Call SID: ${result.result.callSid}`,
              `  To: ${result.result.toNumber}`,
              `  From: ${result.result.fromNumber}`,
              `  Caller Identity Mode: ${result.result.callerIdentityMode}`,
              `  Status: ${result.result.status}`,
              "",
              "The AI voice assistant is now placing the call. Use 'assistant calls status' to check progress.",
            ].join("\n"),
          );
        },
      );

      subcommand(calls, "status").action(
        async (
          callSessionId: string,
          opts: { json?: boolean },
          cmd: Command,
        ) => {
          if (!callSessionId?.trim()) {
            writeError(cmd, "Call session id is required");
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<CallsStatusResponse>("calls_get", {
            pathParams: { callSessionId: callSessionId.trim() },
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "Failed to fetch call status");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          const session = result.result;
          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, session);
            return;
          }

          const lines = [
            `Call Conversation: ${session.callSessionId}`,
            `  Status: ${session.status}`,
            `  To: ${session.toNumber}`,
            `  From: ${session.fromNumber}`,
          ];
          if (session.providerCallSid) {
            lines.push(`  Call SID: ${session.providerCallSid}`);
          }
          if (session.task) {
            lines.push(`  Task: ${session.task}`);
          }
          if (session.startedAt) {
            const endMs = session.endedAt
              ? Date.parse(session.endedAt)
              : Date.now();
            const durationSec = Math.round(
              (endMs - Date.parse(session.startedAt)) / 1000,
            );
            lines.push(`  Duration: ${durationSec}s`);
          }
          if (session.lastError) {
            lines.push(`  Last Error: ${session.lastError}`);
          }
          if (session.pendingQuestion) {
            lines.push("");
            lines.push(
              `  Pending Question: ${session.pendingQuestion.questionText ?? ""}`,
            );
            lines.push(`  Question ID: ${session.pendingQuestion.id ?? ""}`);
          }
          log.info(lines.join("\n"));
        },
      );

      subcommand(calls, "cancel").action(
        async (
          callSessionId: string,
          opts: { reason?: string; json?: boolean },
          cmd: Command,
        ) => {
          if (!callSessionId?.trim()) {
            writeError(cmd, "Call session id is required");
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<CallsCancelResponse>("calls_cancel", {
            pathParams: { callSessionId: callSessionId.trim() },
            body: opts.reason ? { reason: opts.reason } : {},
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "Failed to cancel the call");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(
            `Call ${result.result.callSessionId} cancelled (status: ${result.result.status}).`,
          );
        },
      );
    },
  });
}

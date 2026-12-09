import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import type { Command } from "commander";
import { z } from "zod";

import { cliIpcCall, exitCodeFromIpcResult } from "../../ipc/cli-client.js";
import { applyCommandHelp, subcommand } from "../lib/cli-command-help.js";
import { confirmPrompt } from "../lib/confirm-prompt.js";
import { registerCommand } from "../lib/register-command.js";
import { log } from "../logger.js";
import { shouldOutputJson, writeError, writeOutput } from "../output.js";
import { appsHelp } from "./apps.help.js";

interface AppListEntry {
  name: string;
  source: string;
}

interface AppsRefreshResponse {
  ok: true;
  appId: string;
  name: string;
  compiled: boolean;
  compile_duration_ms: number;
  compile_errors?: Array<{
    text: string;
    location?: { file: string; line: number; column: number };
  }>;
  compile_warnings?: Array<{
    text: string;
    location?: { file: string; line: number; column: number };
  }>;
}

interface AppsCreateResponse {
  ok: true;
  app_id: string;
  payload: Record<string, unknown>;
}

interface AppsUpdateResponse {
  ok: true;
  app_id: string;
  payload: Record<string, unknown>;
}

interface AppsIconResponse {
  ok: true;
}

interface AppsOpenResponse {
  appId: string;
  dirName: string;
  name: string;
  html: string;
  origin: string;
}

interface AppsDeleteResponse {
  success: boolean;
}

function refreshHint(appId: string): string {
  return `Run 'assistant apps refresh ${appId}' to compile.`;
}

function formatDiagnostic(diag: {
  text: string;
  location?: { file: string; line: number; column: number };
}): string {
  if (!diag.location) {
    return diag.text;
  }
  return `${diag.location.file}:${diag.location.line}: ${diag.text}`;
}

export function registerAppsCommand(program: Command): void {
  registerCommand(program, {
    name: appsHelp.name,
    transport: "local",
    description: appsHelp.description,
    build: (apps) => {
      applyCommandHelp(apps, appsHelp);

      subcommand(apps, "list").action(async (opts: { json?: boolean }) => {
        // Lazy-import the app store so the daemon module graph loads only when
        // this command runs (cli/no-daemon-internals).
        const { listAllApps } = await import("../../apps/app-store.js");

        const entries: AppListEntry[] = listAllApps()
          .map(({ name, sourcePath }) => ({ name, source: sourcePath }))
          .sort((a, b) => a.name.localeCompare(b.name));

        if (opts.json) {
          console.log(JSON.stringify({ ok: true, apps: entries }));
          return;
        }

        if (entries.length === 0) {
          log.info("No apps found.");
          return;
        }

        // Name and source lead; align the name into a column so the source
        // path (which also identifies the app's origin) stays scannable.
        const nameWidth = Math.max(4, ...entries.map((e) => e.name.length));
        log.info(`Apps (${entries.length}):\n`);
        log.info(`  ${"NAME".padEnd(nameWidth)}  SOURCE`);
        for (const e of entries) {
          log.info(`  ${e.name.padEnd(nameWidth)}  ${e.source}`);
        }
      });

      subcommand(apps, "inspect").action(
        async (appName: string, opts: { json?: boolean }, cmd: Command) => {
          const { resolveAppQuery, appNotFoundMessage, appAmbiguousMessage } =
            await import("../../apps/resolve-app.js");
          const { inspectAppSource } =
            await import("../../apps/source-fingerprint.js");

          const resolved = resolveAppQuery(appName);
          if (!resolved.ok) {
            const message =
              resolved.reason === "ambiguous"
                ? appAmbiguousMessage(resolved.query, resolved.matches)
                : appNotFoundMessage(resolved.query);
            writeError(cmd, message);
            process.exitCode = 1;
            return;
          }

          const { app } = resolved;
          const inspect = inspectAppSource(app.sourcePath);
          const origin =
            app.origin.kind === "plugin"
              ? { kind: "plugin" as const, plugin: app.origin.pluginName }
              : { kind: "workspace" as const };

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, {
              ok: true,
              app: {
                id: app.id,
                name: app.name,
                source: app.sourcePath,
                origin,
              },
              compile: inspect,
            });
            return;
          }

          const originLabel =
            origin.kind === "plugin" ? `plugin ${origin.plugin}` : "workspace";
          log.info(`App: ${app.name} (${originLabel})`);
          log.info(`Id: ${app.id}`);
          log.info(`Source: ${app.sourcePath}`);

          if (inspect.status === "clean") {
            const when = inspect.compiledAt
              ? ` (compiled ${inspect.compiledAt})`
              : "";
            log.info(`Compile: up to date${when}`);
            return;
          }
          if (inspect.status === "never_compiled") {
            log.info("Compile: never compiled");
            log.info(refreshHint(app.id));
            return;
          }
          if (inspect.status === "unknown_baseline") {
            log.info(
              "Compile: compiled, but no source fingerprint is recorded.",
            );
            log.info(
              `Run 'assistant apps refresh ${app.id}' to record one and rebuild.`,
            );
            return;
          }

          const when = inspect.compiledAt
            ? ` (last compiled ${inspect.compiledAt})`
            : "";
          log.info(`Compile: source changed since last compile${when}`);
          if (inspect.modified.length > 0) {
            log.info("Modified:");
            for (const path of inspect.modified) {
              log.info(`  ${path}`);
            }
          }
          if (inspect.added.length > 0) {
            log.info("Added:");
            for (const path of inspect.added) {
              log.info(`  ${path}`);
            }
          }
          if (inspect.removed.length > 0) {
            log.info("Removed:");
            for (const path of inspect.removed) {
              log.info(`  ${path}`);
            }
          }
          log.info(refreshHint(app.id));
        },
      );

      subcommand(apps, "refresh").action(
        async (appName: string, opts: { json?: boolean }, cmd: Command) => {
          const { resolveAppQuery, appNotFoundMessage, appAmbiguousMessage } =
            await import("../../apps/resolve-app.js");

          const resolved = resolveAppQuery(appName);
          if (!resolved.ok) {
            const message =
              resolved.reason === "ambiguous"
                ? appAmbiguousMessage(resolved.query, resolved.matches)
                : appNotFoundMessage(resolved.query);
            writeError(cmd, message);
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<AppsRefreshResponse>("apps_refresh", {
            pathParams: { id: resolved.app.id },
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "Refresh failed");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          const payload = result.result;
          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, payload);
            if (!payload.compiled) {
              process.exitCode = 1;
            }
            return;
          }

          if (!payload.compiled) {
            log.error(
              `Compile failed for "${payload.name}" (${payload.compile_duration_ms}ms).`,
            );
            for (const diag of payload.compile_errors ?? []) {
              log.error(`  ${formatDiagnostic(diag)}`);
            }
            process.exitCode = 1;
            return;
          }

          log.info(
            `Compiled "${payload.name}" in ${payload.compile_duration_ms}ms.`,
          );
        },
      );

      subcommand(apps, "create").action(
        async (
          name: string,
          opts: {
            description?: string;
            icon?: string;
            schemaJson?: string;
            file?: string[];
            sourceFiles?: string;
            conversation?: string;
            json?: boolean;
          },
          cmd: Command,
        ) => {
          if (!name?.trim()) {
            writeError(cmd, "App name is required");
            process.exitCode = 1;
            return;
          }

          let sourceFiles: Record<string, string> | undefined;
          try {
            sourceFiles = await collectSourceFiles(opts);
          } catch (err) {
            writeError(cmd, err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
            return;
          }
          if (opts.sourceFiles) {
            try {
              sourceFiles = {
                ...sourceFiles,
                ...JSON.parse(opts.sourceFiles),
              };
            } catch {
              writeError(cmd, "--source-files must be a JSON object");
              process.exitCode = 1;
              return;
            }
          }

          const result = await cliIpcCall<AppsCreateResponse>("apps_create", {
            body: {
              name: name.trim(),
              ...(opts.description ? { description: opts.description } : {}),
              ...(opts.icon ? { icon: opts.icon } : {}),
              ...(opts.schemaJson ? { schema_json: opts.schemaJson } : {}),
              ...(sourceFiles && Object.keys(sourceFiles).length > 0
                ? { source_files: sourceFiles }
                : {}),
              ...(opts.conversation
                ? { conversation_id: opts.conversation }
                : {}),
            },
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "App create failed");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result.payload);
            return;
          }

          const { app, compile_errors: compileErrors } = z
            .object({
              app: z.looseObject({ name: z.string().optional() }),
              compile_errors: z.array(z.unknown()).optional(),
            })
            .parse(result.result.payload);
          log.info(
            `Created app "${app.name ?? name.trim()}" (${result.result.app_id}).`,
          );
          if (Array.isArray(compileErrors)) {
            log.warn("Compile finished with errors; check 'apps inspect'.");
          }
        },
      );

      subcommand(apps, "update").action(
        async (
          appName: string,
          opts: {
            name?: string;
            description?: string;
            schemaJson?: string;
            file?: string[];
            json?: boolean;
          },
          cmd: Command,
        ) => {
          const resolved = await resolveAppOrExit(appName, cmd);
          if (!resolved) {
            return;
          }

          let sourceFiles: Record<string, string>;
          try {
            sourceFiles = await collectSourceFiles(opts);
          } catch (err) {
            writeError(cmd, err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
            return;
          }

          const result = await cliIpcCall<AppsUpdateResponse>("apps_update", {
            pathParams: { id: resolved.app.id },
            body: {
              ...(opts.name ? { name: opts.name } : {}),
              ...(opts.description ? { description: opts.description } : {}),
              ...(opts.schemaJson ? { schema_json: opts.schemaJson } : {}),
              ...(Object.keys(sourceFiles).length > 0
                ? { source_files: sourceFiles }
                : {}),
            },
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "App update failed");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result.payload);
            return;
          }

          log.info(`Updated app ${result.result.app_id}.`);
        },
      );

      subcommand(apps, "icon").action(
        async (
          appName: string,
          opts: { description?: string; json?: boolean },
          cmd: Command,
        ) => {
          const resolved = await resolveAppOrExit(appName, cmd);
          if (!resolved) {
            return;
          }

          const result = await cliIpcCall<AppsIconResponse>(
            "apps_generate_icon",
            {
              pathParams: { id: resolved.app.id },
              body: opts.description ? { description: opts.description } : {},
            },
          );

          if (!result.ok) {
            writeError(cmd, result.error ?? "Icon generation failed");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(`Generated icon for "${resolved.app.name}".`);
        },
      );

      subcommand(apps, "open").action(
        async (appName: string, opts: { json?: boolean }, cmd: Command) => {
          const resolved = await resolveAppOrExit(appName, cmd);
          if (!resolved) {
            return;
          }

          const result = await cliIpcCall<AppsOpenResponse>("apps_open", {
            pathParams: { id: resolved.app.id },
          });

          if (!result.ok || !result.result) {
            writeError(cmd, result.error ?? "Open failed");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(
            `Opened "${result.result.name}". Open surfaces show it on next refresh.`,
          );
        },
      );

      subcommand(apps, "delete").action(
        async (
          appName: string,
          opts: { force?: boolean; json?: boolean },
          cmd: Command,
        ) => {
          const resolved = await resolveAppOrExit(appName, cmd);
          if (!resolved) {
            return;
          }

          if (!opts.force) {
            const decision = await confirmPrompt({
              question: `Delete app "${resolved.app.name}"? [y/N] `,
              isTTY: Boolean(process.stdin.isTTY),
              refuseNonInteractiveMessage: `Refusing to delete app "${resolved.app.name}" non-interactively. Pass --force to confirm.`,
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

          const result = await cliIpcCall<AppsDeleteResponse>("apps_delete", {
            pathParams: { id: resolved.app.id },
          });

          if (!result.ok) {
            writeError(cmd, result.error ?? "App delete failed");
            process.exitCode = exitCodeFromIpcResult(result);
            return;
          }

          if (opts.json || shouldOutputJson(cmd)) {
            writeOutput(cmd, result.result);
            return;
          }

          log.info(`Deleted app "${resolved.app.name}".`);
        },
      );
    },
  });
}

/** Resolve a CLI app query to an app, writing the error and exiting on miss. */
async function resolveAppOrExit(
  query: string,
  cmd: Command,
): Promise<{ app: { id: string; name: string } } | null> {
  const { resolveAppQuery, appNotFoundMessage, appAmbiguousMessage } =
    await import("../../apps/resolve-app.js");

  const resolved = resolveAppQuery(query);
  if (!resolved.ok) {
    const message =
      resolved.reason === "ambiguous"
        ? appAmbiguousMessage(resolved.query, resolved.matches)
        : appNotFoundMessage(resolved.query);
    writeError(cmd, message);
    process.exitCode = 1;
    return null;
  }
  return { app: { id: resolved.app.id, name: resolved.app.name } };
}

/**
 * Collect `--file <local-path[:app-path]>` repeatable flags into a
 * source_files record (the app tool contract: `{ "src/App.tsx": "..." }`).
 * A bare path lands under `src/<basename>`; a `local:app` pair lands at the
 * exact app path.
 */
async function collectSourceFiles(opts: {
  file?: string[];
}): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const spec of opts.file ?? []) {
    const [localPath, appPath] = spec.split("=", 2);
    const dest = appPath ?? `src/${basename(localPath)}`;
    files[dest] = await readFile(localPath, "utf8");
  }
  return files;
}

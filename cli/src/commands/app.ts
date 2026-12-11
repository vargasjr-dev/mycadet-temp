import {
  appAuthProviderSchema,
  resetAppCredentials,
  type AppAuthProvider,
} from "../lib/servers/app-auth.js";
import { cliCommand } from "@mycadet/local-mode";
import {
  ensureAppServer,
  getAppServerPaths,
  getForeignAppServerProcess,
  isAppServerRunning,
  killForeignAppServerProcess,
  readAppServerState,
  restartAppServer,
  stopAppServer,
  type AppServer,
} from "../lib/servers/common.js";
import { confirmAction } from "../lib/confirm-action.js";
import { printRootProcessDetail } from "./ps.js";

function printAppHelp(): void {
  console.log(
    `Usage: ${cliCommand()} app start [--provider local|workos]\n       ${cliCommand()} app stop\n       ${cliCommand()} app status\n       ${cliCommand()} app restart [--provider local|workos]\n       ${cliCommand()} app reset-password`,
  );
  console.log("");
  console.log(
    "The App server hosts the assistant-agnostic frontend bundle, is the home",
  );
  console.log(
    "for assistant management commands, and proxies all assistant-specific",
  );
  console.log("APIs to the correct Cadet.");
  console.log(
    "The first start prints the local app login. Default provider: local.",
  );
  console.log("Use --provider workos to select WorkOS AuthKit.");
  console.log(
    "WorkOS requires WORKOS_CLIENT_ID, WORKOS_API_KEY, CADET_APP_WORKOS_USER_ID,",
  );
  console.log(
    "and CADET_APP_PUBLIC_URL (HTTPS). Register /_cadet/auth/callback at that origin.",
  );
  console.log("");
  console.log(
    `Start the app server before running \`${cliCommand()} tunnel start\`.`,
  );
  process.exit(0);
}

/** `cadet app start`: bring the app server up for the active local assistant. */
async function startAppServer(provider?: AppAuthProvider): Promise<void> {
  let server: AppServer;
  try {
    server = await ensureAppServer(provider);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  console.log(
    `${server.started ? "Started" : "Reusing"} the app server on 127.0.0.1:${server.port}.`,
  );
  console.log(`Stop with: ${cliCommand()} app stop`);
}

/** `cadet app stop`: take the app server down. */
async function stopAppServerCommand(): Promise<void> {
  // One machine-level app server: its pid/state live under the XDG data
  // dir, not any assistant workspace, so there is exactly one candidate.
  if (!isAppServerRunning()) {
    // A recorded PID the OS handed to something else reads as "not
    // running" while the squatter still holds the port — surface it and
    // offer to clear the way instead of the misleading no-op.
    const foreign = getForeignAppServerProcess();
    if (foreign) {
      console.log(
        `The recorded app server pid ${foreign.pid} is held by another process: ${foreign.command || "(unidentified)"}`,
      );
      if (
        await confirmAction(
          "Kill that process so the app server can be stopped? [Enter/Esc] ",
        )
      ) {
        if (await killForeignAppServerProcess(foreign.pid)) {
          console.log(`Killed pid ${foreign.pid}. No app server is running.`);
        } else {
          console.error(
            `Error: pid ${foreign.pid} did not exit — kill it manually and re-run.`,
          );
          process.exit(1);
        }
      } else {
        console.log("Left it running.");
      }
      return;
    }
    console.log("No app server is running.");
    return;
  }
  const port = readAppServerState()?.listenPort;
  if (await stopAppServer()) {
    console.log(`Stopped the app server on 127.0.0.1:${port ?? "?"}.`);
  } else {
    console.error(
      `Error: could not stop the app server on 127.0.0.1:${port ?? "?"}. Check the log: ${getAppServerPaths().logPath}`,
    );
    process.exit(1);
  }
}

function parseProvider(args: string[]): AppAuthProvider | undefined {
  if (args.length === 0) return undefined;
  const parsed = appAuthProviderSchema.safeParse(args[1]);
  if (args.length !== 2 || args[0] !== "--provider" || !parsed.success) {
    console.error("Usage: app start|restart [--provider local|workos]");
    process.exit(1);
  }
  return parsed.data;
}

export const app = Object.assign(
  async function app(): Promise<void> {
    const subcommand = process.argv[3];
    if (subcommand === "--help" || subcommand === "-h" || !subcommand) {
      printAppHelp();
      return;
    }
    if (subcommand === "start")
      return startAppServer(parseProvider(process.argv.slice(4)));
    if (subcommand === "reset-password") {
      resetAppCredentials();
      return;
    }
    if (subcommand === "stop") return stopAppServerCommand();
    if (subcommand === "status") {
      await printRootProcessDetail("app");
      return;
    }
    if (subcommand === "restart") {
      const server = await restartAppServer(
        parseProvider(process.argv.slice(4)),
      );
      console.log(`App server restarted on 127.0.0.1:${server.port}.`);
      return;
    }
    console.error(`Error: Unknown argument '${subcommand}'.`);
    printAppHelp();
  },
  { description: "Start or stop the local app server" },
);

import { progress } from "../progress.js";
import type { World } from "../trial.js";
import { collect, encodeRequest } from "./guest.js";

export const baseten: World = {
  name: "baseten",
  async run(scenario, profile) {
    progress("Running baseten guest");
    const name = "eval-" + crypto.randomUUID().slice(0, 12);
    const sandbox = async (action: string, ...args: string[]) => {
      const key =
        action === "exec" && profile.provider === "anthropic"
          ? process.env.ANTHROPIC_API_KEY
          : undefined;
      const command = Bun.spawn(
        [
          "baseten",
          "sandbox",
          action,
          "--name",
          name,
          ...(key ? ["--stdin"] : []),
          ...args,
        ],
        {
          timeout: action === "exec" ? 1_260_000 : 120_000,
          env: { ...process.env, ANTHROPIC_API_KEY: undefined },
          stdin: key ? Buffer.from(key) : "ignore",
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      const output = await new Response(command.stdout).text();
      if ((await command.exited) !== 0)
        throw new Error(`Baseten sandbox ${action} failed for ${name}`);
      return output.trim();
    };
    await sandbox(
      "create",
      "--image",
      "sandbox/cadet-evals:latest",
      "--memory",
      "8192",
    );
    try {
      const deadline = Date.now() + 180_000;
      for (;;) {
        const status = (await sandbox("describe", "--jq", ".status")).replace(
          /^"|"$/g,
          "",
        );
        if (status === "DEPLOYED") break;
        if (status !== "DEPLOYING" || Date.now() >= deadline)
          throw new Error(`Sandbox ${name} failed to deploy (${status})`);
        await Bun.sleep(2000);
      }
      const output = await sandbox(
        "exec",
        "--timeout",
        "1200s",
        "--",
        "/cadet/evals/src/worlds/run-guest.sh",
        encodeRequest(scenario, profile),
      );
      return collect(output, scenario, profile);
    } finally {
      await sandbox("delete", "--yes");
    }
  },
};

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { World } from "../trial.js";
import { collect } from "./guest.js";

const exec = promisify(execFile);

export const baseten: World = {
  name: "baseten",
  async run(scenario, evidence) {
    const name = "eval-" + crypto.randomUUID().slice(0, 12);
    const sandbox = async (action: string, ...args: string[]) => {
      const { stdout } = await exec(
        "baseten",
        ["sandbox", action, "--name", name, ...args],
        {
          timeout: action === "exec" ? 1_260_000 : 120_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      return stdout.trim();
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
        "bun",
        "/cadet/evals/src/worlds/guest.ts",
        Buffer.from(JSON.stringify(scenario)).toString("base64"),
      );
      collect(output, scenario, evidence);
    } finally {
      await sandbox("delete", "--yes");
    }
  },
};

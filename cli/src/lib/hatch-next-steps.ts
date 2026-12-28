import { cliCommand } from "@mycadet/operator";

export function logHatchNextSteps(log: (message: string) => void): void {
  const command = cliCommand();
  log("Next steps:");
  log(
    `  - Run \`${command} client\` to interact with your cadet via the terminal`,
  );
  log(
    `  - Run \`${command} tunnel start\` to make your cadet publicly accessible and interact with it via the browser`,
  );
  log("");
}

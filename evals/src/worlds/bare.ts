import { execute, type World } from "../trial.js";

export const bare: World = {
  name: "bare",
  run: (scenario, evidence) => execute(scenario, "docker", evidence),
};

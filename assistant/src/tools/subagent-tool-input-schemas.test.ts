import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "bun:test";

import type { z } from "zod";

import {
  expectNoSchemaDrift,
  toolManifestSchema,
} from "./__tests__/tool-schema-drift-harness.js";
import { toToolInputSchema } from "./shared/zod-tool-schema.js";
import { subagentAbortInputSchema } from "./subagent/abort.js";
import { subagentMessageInputSchema } from "./subagent/message.js";
import { subagentReadInputSchema } from "./subagent/read.js";
import { subagentSpawnInputSchema } from "./subagent/spawn.js";
import { subagentStatusInputSchema } from "./subagent/status.js";

/**
 * Drift guard between the subagent skill's hand-written `TOOLS.json`
 * `input_schema`s (the advertised contract) and the executors' runtime Zod
 * schemas. See `tool-schema-drift-harness.ts` for what is (and deliberately
 * is not) compared.
 */

function loadToolsJson(
  skill: string,
): Parameters<typeof expectNoSchemaDrift>[1] {
  return toolManifestSchema.parse(
    JSON.parse(
      readFileSync(
        join(
          import.meta.dir,
          `../../config/bundled-skills/${skill}/TOOLS.json`,
        ),
        "utf8",
      ),
    ),
  );
}

const CASES: {
  skill: string;
  name: string;
  schema: z.ZodType;
  advertiseRequired?: string[];
  passthrough?: Record<string, string>;
}[] = [
  {
    skill: "subagent",
    name: "subagent_spawn",
    schema: subagentSpawnInputSchema,
    advertiseRequired: ["label", "objective"],
    passthrough: {
      fork: "deliberate `=== true` coercion owns malformed values",
      send_result_to_user:
        "deliberate `=== true` / `!== false` coercions own malformed values",
      role: "resolveSubagentRole is total: every string lands on a type, so there is nothing to reject",
    },
  },
  {
    skill: "subagent",
    name: "subagent_status",
    schema: subagentStatusInputSchema,
  },
  {
    skill: "subagent",
    name: "subagent_abort",
    schema: subagentAbortInputSchema,
  },
  {
    skill: "subagent",
    name: "subagent_message",
    schema: subagentMessageInputSchema,
    advertiseRequired: ["content"],
  },
  {
    skill: "subagent",
    name: "subagent_read",
    schema: subagentReadInputSchema,
    passthrough: {
      last_n:
        "typeof-guarded read ignores malformed values (including non-integer numbers the advertised type wouldn't admit)",
    },
  },
];

describe("subagent TOOLS.json ↔ runtime Zod schema drift guard", () => {
  for (const c of CASES) {
    test(`${c.skill}:${c.name}`, () => {
      expectNoSchemaDrift(
        {
          name: c.name,
          derived: toToolInputSchema(c.schema, {
            advertiseRequired: c.advertiseRequired,
          }),
          passthrough: c.passthrough,
        },
        loadToolsJson(c.skill),
      );
    });
  }
});

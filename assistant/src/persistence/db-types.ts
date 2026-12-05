import type { drizzle } from "drizzle-orm/bun-sqlite";

import { schema } from "./schema/index.js";

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

import type { drizzle } from "drizzle-orm/bun-sqlite";

import type * as schema from "./schema/index.js";

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

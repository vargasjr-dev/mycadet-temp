import { unlinkSync } from "node:fs";
import type { Server } from "node:http";

/** One dedicated, non-reconnecting database session for this worker's lifetime. */
interface Session {
  connect(): Promise<unknown>;
  on(event: "error" | "end", callback: () => void): unknown;
  query(sql: string): Promise<{ rows: { acquired?: boolean }[] }>;
}

export async function acquireOperatorSession(session: Session, lost: () => void) {
  session.on("error", lost);
  session.on("end", lost);
  await session.connect();
  const result = await session.query("SELECT pg_try_advisory_lock(4815162342) AS acquired");
  if (!result.rows[0]?.acquired) {
    throw new Error("Another Operator owns this database");
  }
  setInterval(() => {
    void session.query("SELECT 1").catch(lost);
  }, 5000).unref();
}

/** The cloud adapter supplies authenticated routes. Never bind a public port. */
export async function serveCloudOperator(
  session: Session,
  createServer: () => Promise<Server>,
) {
  await acquireOperatorSession(session, () => process.exit(1));
  const server = await createServer();
  const socket = "/run/cadet/operator.sock";
  try {
    unlinkSync(socket);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  process.umask(0o077);
  server.listen(socket);
  process.once("SIGTERM", () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 20000).unref();
  });
}

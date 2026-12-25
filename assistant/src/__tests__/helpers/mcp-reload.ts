import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach } from "bun:test";

import { MCP_RELOAD_SIGNAL_FILE } from "../../mcp/reload-signal.js";
import { getSignalsDir } from "../../util/layout.js";
export function useMcpReloadSignal() {
  const signal = () => join(getSignalsDir(), MCP_RELOAD_SIGNAL_FILE);
  beforeEach(() => rmSync(signal(), { force: true }));
  return () => existsSync(signal());
}

import { join } from "node:path";

import { resetPersistentClient } from "../../ipc/gateway-client.js";

export async function withoutGateway<T>(request: () => Promise<T>): Promise<T> {
  const dir = process.env.GATEWAY_IPC_SOCKET_DIR!;
  resetPersistentClient();
  process.env.GATEWAY_IPC_SOCKET_DIR = join(dir, "absent");
  try {
    return await request();
  } finally {
    resetPersistentClient();
    process.env.GATEWAY_IPC_SOCKET_DIR = dir;
  }
}

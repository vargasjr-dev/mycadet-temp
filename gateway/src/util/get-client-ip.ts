import type { Server } from "bun";

/**
 * Best-effort client identity for rate limiting: the raw socket peer of the
 * request. The gateway fronts all traffic itself, so the socket peer is the
 * client we hold accountable — no forwarded headers are honored.
 */
export function getClientIp(
  req: Request,
  server: Server<unknown> | undefined,
): string {
  const addr = server?.requestIP(req);
  return addr ? addr.address : "unknown";
}

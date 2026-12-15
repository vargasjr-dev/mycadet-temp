export function isWebsocketUpgradeRequest(req: Request) {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** Installed desktop forwarders may omit the API version on this result POST. */
export function isLegacyHostBashResultPath(pathname: string): boolean {
  return pathname === "/host-bash-result" || pathname === "/host-bash-result/";
}

export function isWebsocketUpgradeRequest(req: Request) {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

export function withoutVersionPrefix(pathname: string): string {
  const stripped = pathname.replace(/^\/v1(?=\/|$)/, "");
  return stripped === "" ? "/" : stripped;
}

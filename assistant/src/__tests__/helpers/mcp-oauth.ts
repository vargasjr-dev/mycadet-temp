import { mockHttp } from "../requests-mock.js";
import { setConfig } from "./set-config.js";
export function serveMcpOAuth(server: string) {
  let connects = 0;
  let exchange: unknown;
  setConfig("ingress", { publicBaseUrl: "https://gateway.example.test" });

  mockHttp().on(new URL(server).hostname, (r) => {
    const path = new URL(r.url).pathname;
    if (path === "/" || path === "/plugin") {
      connects++;
      return new Response(null, { status: 401 });
    }
    if (path.includes("oauth-protected-resource")) {
      return Response.json({
        resource: server + "/",
        authorization_servers: [server],
      });
    }
    if (path.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: server,
        authorization_endpoint: server + "/authorize",
        token_endpoint: server + "/token",
        registration_endpoint: server + "/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (path === "/register") {
      return Response.json({
        redirect_uris: ["https://gateway.example.test/oauth/callback"],
        client_id: "test-client",
      });
    }
    if (path === "/token") {
      exchange = r.body;
      return Response.json({
        access_token: "test-access",
        token_type: "Bearer",
      });
    }
    return new Response(null, { status: 404 });
  });
  return { connects: () => connects, exchange: () => exchange };
}

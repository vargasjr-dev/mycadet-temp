import { z } from "zod";

import { mockHttp } from "../requests-mock.js";
export function serveMcpTools(endpoint: string, toolName: string) {
  mockHttp().on(endpoint, ({ body }) => {
    const { method, id } = z
      .object({ method: z.string(), id: z.number().optional() })
      .parse(body);
    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fastmail", version: "1" },
          }
        : {
            tools: [
              {
                name: toolName,
                description: "Search email",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
}

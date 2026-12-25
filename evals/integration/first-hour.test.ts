import { networkInterfaces } from "node:os";
import { expect, test } from "bun:test";

// Exercise the real checkout CLI, Docker assistant and SSE replay. Only the
// Ollama HTTP response is scripted. No provider keys or model downloads.
test(
  "evals run returns the Docker assistant's first reply",
  async () => {
    const host = networkInterfaces().docker0?.find((a) => a.family === "IPv4");
    if (!host)
      throw new Error("This integration test requires a Linux Docker bridge");
    const reply = "I am the first-hour test assistant.";
    let received = false;
    const server = Bun.serve({
      hostname: host.address,
      port: 11434,
      async fetch(request) {
        if (request.method === "GET")
          return Response.json({
            data: [{ id: "qwen3.5:4b", object: "model" }],
          });
        const body = (await request.json()) as {
          model: string;
          messages: unknown[];
          stream?: boolean;
        };
        if (
          body.model === "qwen3.5:4b" &&
          JSON.stringify(body.messages).includes("Who are you?")
        )
          received = true;
        const message = { role: "assistant", content: reply };
        if (!body.stream)
          return Response.json({
            choices: [{ index: 0, message, finish_reason: "stop" }],
          });
        const chunks = [message, {}].map((delta, index) =>
          JSON.stringify({
            id: "test",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [
              { index: 0, delta, finish_reason: index === 0 ? null : "stop" },
            ],
          }),
        );
        return new Response(
          [...chunks, "[DONE]"].map((data) => `data: ${data}\n\n`).join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    try {
      const child = Bun.spawn([process.execPath, "src/cli.ts", "run"], {
        stderr: "inherit",
      });
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(received).toBe(true);
      expect(output).toContain(reply);
    } finally {
      server.stop(true);
    }
  },
  18 * 60_000,
);

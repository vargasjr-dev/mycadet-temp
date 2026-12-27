/** Serve a Messages response over the SDK's event stream. */
export function anthropicStream(
  content: Record<string, unknown>[],
  tokens = { inputTokens: 100, outputTokens: 20 },
  stopReason = "end_turn",
) {
  const usage = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const frames = [
    {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-4-6",
        usage: { ...usage, output_tokens: 0 },
        stop_reason: null,
        stop_sequence: null,
      },
    },
    ...content.flatMap((content_block, i) => [
      { type: "content_block_start", index: i, content_block },
      { type: "content_block_stop", index: i },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage,
    },
    { type: "message_stop" },
  ];
  return new Response(
    frames
      .map(
        (frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
      )
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

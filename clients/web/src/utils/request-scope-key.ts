export function requestScopeKey(input: {
  assistantId: string | null | undefined;
}): string {
  return `assistant:${input.assistantId ?? "none"}`;
}

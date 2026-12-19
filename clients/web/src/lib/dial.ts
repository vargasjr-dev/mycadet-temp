export interface DialOutcome {
  /** The response, or `null` when the fetch itself threw. */
  response: Response | null;
  /** The response's parsed JSON body; `null` when absent or unparseable. */
  data: unknown;
  /** The server's `detail` string, when an error body carried one. */
  detail: string | null;
  /** The thrown value, when the fetch itself failed. */
  networkError: unknown;
}

/** Read a `detail` string off a parsed error body, tolerating other shapes. */
function readDetail(data: unknown): string | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const detail = (data as { detail?: unknown }).detail;
  return typeof detail === "string" ? detail : null;
}

export async function dial(
  path: string,
  init?: RequestInit,
): Promise<DialOutcome> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (networkError) {
    return {
      response: null,
      data: null,
      detail: null,
      networkError,
    };
  }
  const bodyText = await response.text().catch(() => null);
  let data: unknown = null;
  if (bodyText !== null) {
    try {
      data = JSON.parse(bodyText) as unknown;
    } catch {
      data = null;
    }
  }
  return {
    response,
    data,
    detail: response.ok ? null : readDetail(data),
    networkError: null,
  };
}

import {
  getClientId,
  getClientRegistrationHeaders,
} from "@/lib/client-identity";

const DISCONNECT_ENDPOINT = "/v1/clients/disconnect";

let armed = false;

export function armUnloadDisconnect(): void {
  if (armed || typeof window === "undefined") {
    return;
  }
  armed = true;
  window.addEventListener("pagehide", () => {
    // Fire-and-forget: the daemon 404s when the subscriber already left
    // (e.g. the abort-path dispose won the race), and a failed beacon is
    // exactly the case the server-side cleanup must eventually cover.
    // `keepalive` is what lets this fetch outlive the page that sent it.
    void fetch(DISCONNECT_ENDPOINT, {
      method: "POST",
      keepalive: true,
      headers: {
        ...getClientRegistrationHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ clientId: getClientId() }),
    }).catch(() => {});
  });
}

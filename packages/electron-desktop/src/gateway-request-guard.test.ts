import { beforeEach, describe, expect, mock, test } from "bun:test";
import { electronMock } from "../test-setup";

type BeforeRequestListener = (
  details: { frame?: { origin: string } | null },
  callback: (response: { cancel?: boolean }) => void,
) => void;

let registeredFilter: { urls: string[] } | undefined;
let registeredListener: BeforeRequestListener | null | undefined;
const onBeforeRequest = mock(
  (filter: { urls: string[] }, listener: BeforeRequestListener | null) => {
    registeredFilter = filter;
    registeredListener = listener;
  },
);

mock.module("electron", () =>
  electronMock({
    session: { defaultSession: { webRequest: { onBeforeRequest } } },
  }),
);

const { installGatewayRequestGuard } = await import("./gateway-request-guard");

const APP_ORIGIN = { protocol: "app:", host: "mycadet.ai" };

beforeEach(() => {
  registeredFilter = undefined;
  registeredListener = undefined;
  onBeforeRequest.mockClear();
});

describe("installGatewayRequestGuard", () => {
  test("gates the scoped data plane and both legacy proxy paths by frame origin", () => {
    const remove = installGatewayRequestGuard({
      appOrigin: APP_ORIGIN,
      resolveAllowedOrigin: () => APP_ORIGIN,
    });

    // The legacy __gateway proxy paths stopped being client surfaces (#479);
    // only the scoped data plane is gated now.
    expect(registeredFilter?.urls).toEqual([
      "app://mycadet.ai/v1/assistants/*",
    ]);

    let cancel: boolean | undefined;
    registeredListener?.(
      { frame: { origin: "app://mycadet.ai" } },
      (response) => {
        cancel = response.cancel;
      },
    );
    expect(cancel).toBe(false);

    registeredListener?.(
      { frame: { origin: "http://127.0.0.1:9999" } },
      (response) => {
        cancel = response.cancel;
      },
    );
    expect(cancel).toBe(true);

    registeredListener?.({ frame: null }, (response) => {
      cancel = response.cancel;
    });
    expect(cancel).toBe(true);

    remove();
    expect(onBeforeRequest).toHaveBeenLastCalledWith(registeredFilter, null);
  });
});

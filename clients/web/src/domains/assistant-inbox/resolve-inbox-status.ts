export type InboxStatus = "unavailable" | "loading" | "setup" | "ready";

export interface InboxStatusInputs {
  /** `undefined` until the address list has been read once. */
  addressCount: number | undefined;
  /**
   * The domain list has answered, with rows or an error. Setup decides what
   * to register from it, so setup is not offered until it has.
   */
  domainsSettled: boolean;
}

/** Pure so the decision can be tested without the hooks that feed it. */
export function resolveInboxStatus(inputs: InboxStatusInputs): InboxStatus {
  if (inputs.addressCount === undefined) {
    return "loading";
  }
  if (inputs.addressCount > 0) {
    return "ready";
  }
  return inputs.domainsSettled ? "setup" : "loading";
}

import type { ProviderConnection } from "../../providers/inference/auth.js";
export type ConnectionFixture = Pick<
  ProviderConnection,
  "name" | "provider" | "auth"
>;
export function connectionRow(c: ConnectionFixture): ProviderConnection {
  return {
    ...c,
    label: null,
    baseUrl: null,
    models: null,
    createdAt: 0,
    updatedAt: 0,
    isManaged: c.name === "cadet",
  };
}

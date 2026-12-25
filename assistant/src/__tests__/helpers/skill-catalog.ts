import { invalidateCatalogCache } from "../../skills/catalog-cache.js";
import { mockHttp } from "../requests-mock.js";
import { embeddingConfig } from "./embedding-requests.js";
import { setConfig } from "./set-config.js";

/** Serve skill descriptions and exercise the offline embedding fallback. */
export function serveSkills(
  skills: { id: string; content: string; name?: string }[],
  online = false,
) {
  invalidateCatalogCache();
  setConfig("memory", embeddingConfig);
  mockHttp().on("/v1/skills/", () => ({
    skills: skills.map(({ id, content, name }) => ({
      id,
      name: name ?? id,
      description: content,
    })),
  }));
  if (!online) {
    mockHttp().on(
      "embedding.test/v1/embeddings",
      () => new Response("Offline", { status: 400 }),
    );
  }
}

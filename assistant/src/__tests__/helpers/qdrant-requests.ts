import { beforeEach } from "bun:test";

import { z } from "zod";

import { initQdrantClient } from "../../persistence/embeddings/qdrant-client.js";
import { type HttpRequestRecord, mockHttp } from "../requests-mock.js";
import { jsonObjectSchema } from "./json-object-schema.js";

interface QdrantResponses {
  collectionExists?(name: string): unknown;
  getCollection?(name: string): unknown;
  deleteCollection?(name: string): unknown;
  createCollection?(name: string, body: unknown): unknown;
  updateCollection?(name: string, body: unknown): unknown;
  createPayloadIndex?(name: string, body: unknown): unknown;
  retrieve?(name: string, body: unknown): unknown;
  search?(name: string, body: unknown): unknown;
  query?(name: string, body: unknown): unknown;
  scroll?(name: string, body: unknown): unknown;
  setPayload?(name: string, body: unknown): unknown;
  upsert?(name: string, body: unknown): unknown;
  delete?(name: string, body: unknown): unknown;
  count?(name: string, body: unknown): unknown;
}
const routes: Record<string, keyof QdrantResponses> = {
  "GET /exists": "collectionExists",
  "GET /": "getCollection",
  "DELETE /": "deleteCollection",
  "PUT /": "createCollection",
  "PATCH /": "updateCollection",
  "PUT /index": "createPayloadIndex",
  "POST /points": "retrieve",
  "POST /points/search": "search",
  "POST /points/query": "query",
  "POST /points/scroll": "scroll",
  "POST /points/payload": "setPayload",
  "PUT /points": "upsert",
  "POST /points/delete": "delete",
  "POST /points/count": "count",
};
/** Respond to the REST requests made by the real Qdrant SDK. */
export function useQdrantRequests(responses: QdrantResponses) {
  beforeEach(() => {
    mockHttp().on(
      /\/collections\//,
      async ({ url, method, body }: HttpRequestRecord) => {
        const { pathname, searchParams } = new URL(url);
        const [, name, ...path] = pathname.slice(1).split("/");
        const operation = routes[method + " /" + path.join("/")];
        const handle = operation && responses[operation];
        if (!name || !handle) {
          throw new Error("Unexpected Qdrant request " + method + " " + url);
        }
        if (searchParams.has("wait") && body && typeof body === "object") {
          body = { ...body, wait: searchParams.get("wait") === "true" };
        }
        const result = await handle.call(
          responses,
          decodeURIComponent(name),
          body,
        );
        return { result: result ?? true, status: "ok", time: 0 };
      },
    );
  });
}

export function useMemoryCollection(responses: QdrantResponses) {
  beforeEach(() => {
    initQdrantClient({
      url: "http://127.0.0.1:6333",
      collection: "memory",
      vectorSize: 3,
      onDisk: false,
      quantization: "none",
    });
  });
  useQdrantRequests({
    collectionExists: () => ({ exists: false }),
    createCollection: () => true,
    createPayloadIndex: () => true,
    updateCollection: () => true,
    ...responses,
  });
}

export function qdrantFilterValues(body: unknown) {
  const { filter } = z
    .object({
      filter: z.object({
        must: z.array(
          z.object({ key: z.string(), match: z.object({ value: z.string() }) }),
        ),
      }),
    })
    .parse(body);
  return Object.fromEntries(
    filter.must.map(({ key, match }) => [key, match.value]),
  );
}

/** Payloads from the points in one Qdrant upsert request. */
export function qdrantPointPayloads(body: unknown) {
  const { points } = z
    .object({ points: z.array(z.object({ payload: jsonObjectSchema })) })
    .parse(body);
  return points.map(({ payload }) => payload);
}

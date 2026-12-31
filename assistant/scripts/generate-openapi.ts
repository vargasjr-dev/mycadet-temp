#!/usr/bin/env bun
/**
 * Generate a minimal OpenAPI 3.0 YAML specification from the assistant's
 * HTTP route definitions.
 *
 * Pipeline:
 *   1. Import the assembled `ROUTES` table from src/runtime/routes/index.ts —
 *      the same single source of truth the HTTP and IPC servers serve.
 *   2. Include the shared page route.
 *   3. Convert to OpenAPI path items.
 *   4. Write to openapi.yaml.
 *
 * Usage:
 *   cd assistant && bun run scripts/generate-openapi.ts
 *   cd assistant && bun run generate:openapi            # via npm script
 *   cd assistant && bun run generate:openapi -- --check  # local drift check
 *
 * The spec is not checked in — the web codegen pipeline regenerates it.
 */

import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { format } from "prettier";
import { stringify } from "yaml";
import { z } from "zod";
import type {
  oas31,
  ZodOpenApiOperationObject,
  ZodOpenApiPathsObject,
  ZodOpenApiResponseObject,
} from "zod-openapi";
import { createDocument } from "zod-openapi";

import { ROUTES } from "../src/runtime/routes/index.js";

// The recursive JSON-value schema (`claims`/`suggestions` item type) must be
// hoisted into a named component so it can `$ref` itself; without a registered
// id zod-openapi falls back to an anonymous `__schema0`. Name it explicitly so
// the spec + generated SDK read as `JsonValue`.
type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);
z.globalRegistry.add(jsonValueSchema, { id: "JsonValue" });

const ROOT = resolve(import.meta.dir, "..");
const OUTPUT_PATH = join(ROOT, "openapi.yaml");
const PKG_PATH = join(ROOT, "package.json");

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const RouteQueryParamSchema = z.object({
  name: z.string(),
  type: z.string().optional(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Accepts either a Zod schema instance (has _zod property) or a plain
 * JSON-Schema-style object for backward compatibility with inline routes.
 */
const RouteBodySchemaSchema = z.any().refine(
  (v): v is z.ZodType | oas31.SchemaObject =>
    v != null &&
    typeof v === "object" &&
    // Zod schema instance (Zod 4 uses _zod branded property)
    ("_zod" in v ||
      // Plain JSON Schema fallback
      "type" in v),
  { message: "Expected a Zod schema or a plain JSON Schema object" },
);

/** Explicit `{ contentType, schema }` body for non-JSON media types. */
const RouteBodyWithContentTypeSchema = z.object({
  contentType: z.string(),
  /** Zod schema OR plain JSON Schema fragment. */
  schema: z.any(),
});

/**
 * A route's request or success-response body: either a bare Zod/JSON schema
 * (advertised as `application/json`) or an explicit `{ contentType, schema }`
 * pair for non-JSON media (e.g. an `application/octet-stream` upload or binary
 * download).
 */
const RouteContentBodySchema = z.union([
  RouteBodyWithContentTypeSchema,
  RouteBodySchemaSchema,
]);

const RouteAdditionalResponseSchema = z.object({
  description: z.string(),
  schema: z.any().optional(),
});

const RouteEntrySchema = z.object({
  operationId: z.string(),
  method: z.string(),
  /** Root path or endpoint relative to /v1/. */
  endpoint: z.string(),
  /** Short summary for OpenAPI operation. */
  summary: z.string().optional(),
  /** Longer description for OpenAPI operation. */
  description: z.string().optional(),
  /** Grouping tags. */
  tags: z.array(z.string()).optional(),
  /** Query parameter definitions. */
  queryParams: z.array(RouteQueryParamSchema).optional(),
  /** Request body: a bare Zod/JSON schema (JSON) or `{ contentType, schema }`. */
  requestBody: RouteContentBodySchema.optional(),
  /** Success response body: a bare Zod/JSON schema (JSON) or `{ contentType, schema }`. */
  responseBody: RouteContentBodySchema.optional(),
  /** HTTP status code for the success response. Defaults to "200".
   * Callable responseStatus values (used at runtime) are ignored here. */
  responseStatus: z.preprocess(
    (v) => (typeof v === "string" ? v : undefined),
    z.string().optional(),
  ),
  /** Extra response codes documented in the spec. */
  additionalResponses: z
    .record(z.string(), RouteAdditionalResponseSchema)
    .optional(),
});

type RouteEntry = z.infer<typeof RouteEntrySchema>;

type ContentSchema = z.ZodType | oas31.SchemaObject;

const httpMethodSchema = z.enum([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

type HttpStatusCode = `${1 | 2 | 3 | 4 | 5}${string}`;

function isHttpStatus(status: string): status is HttpStatusCode {
  return /^[1-5]\d{2}$/.test(status);
}

function toHttpStatus(status: string): HttpStatusCode {
  if (!isHttpStatus(status)) {
    throw new Error(`Invalid HTTP status code: ${status}`);
  }
  return status;
}

/**
 * Resolve a schema source to a value suitable for zod-openapi's
 * `schema` field. If it's a Zod schema, pass it through directly (so
 * createDocument can extract components and produce $ref pointers).
 * For plain JSON Schema objects (backward compat), pass as-is —
 * createDocument accepts SchemaObject too.
 */
const jsonSchemaType = z.enum([
  "integer",
  "number",
  "string",
  "boolean",
  "object",
  "null",
  "array",
]);
const inlineSchema = z.looseObject({
  type: z.union([jsonSchemaType, z.array(jsonSchemaType)]).optional(),
  format: z.string().optional(),
});

function isInlineSchema(value: unknown): value is oas31.SchemaObject {
  return inlineSchema.safeParse(value).success;
}

function resolveSchemaForDocument(schemaSource: unknown): ContentSchema {
  if (schemaSource instanceof z.ZodType) {
    return schemaSource;
  }
  return isInlineSchema(schemaSource) ? schemaSource : { type: "object" };
}

// ---------------------------------------------------------------------------
// Programmatic route extraction
// ---------------------------------------------------------------------------

/**
 * Collect the OpenAPI-relevant fields of every route from the assembled
 * `runtime/routes/index.ts` `ROUTES` table — the same single source of truth
 * the HTTP and IPC servers serve. Each `RouteDefinition` is parsed through
 * {@link RouteEntrySchema}, which keeps only the documentable fields (method,
 * endpoint, summary, tags, request/response bodies, …) and drops the runtime
 * ones (handler, policy). Routes that omit `tags` are surfaced without a tag —
 * a lint-style guard test asserts every route sets one, so the spec never
 * loses grouping.
 */
function collectRoutes(): RouteEntry[] {
  const routes: RouteEntry[] = [];
  for (const raw of ROUTES) {
    const result = RouteEntrySchema.safeParse(raw);
    if (result.success) {
      routes.push(result.data);
    }
  }
  return routes;
}

// ---------------------------------------------------------------------------
// OpenAPI helpers
// ---------------------------------------------------------------------------

/** Convert route endpoint `:param` / `:param*` syntax to OpenAPI `{param}`. */
function toOpenApiPath(endpoint: string): string {
  const path = endpoint.startsWith("/") ? endpoint : "/v1/" + endpoint;
  return path.replace(/:(\w+)\*/g, "{$1}").replace(/:(\w+)/g, "{$1}");
}

/** Derive a unique operationId from the endpoint and HTTP method. */
function toOperationId(endpoint: string, method: string): string {
  const slug = endpoint
    .replace(/:(\w+)\*/g, "by_$1")
    .replace(/:(\w+)/g, "by_$1")
    .replace(/[/]/g, "_")
    .replace(/[^a-zA-Z0-9_]/g, "");
  return `${slug}_${method.toLowerCase()}`;
}

/** Extract path parameter names from an OpenAPI-style path. */
function extractPathParams(openApiPath: string): string[] {
  const params: string[] = [];
  const re = /\{(\w+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(openApiPath)) !== null) {
    params.push(m[1]);
  }
  return params;
}

// ---------------------------------------------------------------------------
// Spec builder
// ---------------------------------------------------------------------------

interface OpenApiParameter {
  name: string;
  in: string;
  required: boolean;
  schema: { type: string };
  description?: string;
}

/**
 * Resolve a body declaration (request or success response) into its media type
 * and the schema source to convert. A bare Zod/JSON schema is advertised as
 * `application/json`; the explicit `{ contentType, schema }` form carries its
 * own media type (e.g. `application/octet-stream` for binary bodies).
 */
function hasContentType(
  body: unknown,
): body is { contentType: string; schema: unknown } {
  return typeof body === "object" && body !== null && "contentType" in body;
}

function resolveBodyContent(body: unknown): {
  contentType: string;
  schemaSource: unknown;
} {
  if (hasContentType(body)) {
    return { contentType: body.contentType, schemaSource: body.schema };
  }
  return { contentType: "application/json", schemaSource: body };
}

function buildSpec(
  routes: RouteEntry[],
  version: string,
): Record<string, unknown> {
  // Deduplicate by path+method
  const seen = new Set<string>();
  const uniqueRoutes: Array<{
    path: string;
    method: string;
    endpoint: string;
    entry: RouteEntry;
  }> = [];

  for (const r of [
    { method: "GET", endpoint: "/pages/{id}", operationId: "pages__id__get" },
    ...routes,
  ]) {
    const openApiPath = toOpenApiPath(r.endpoint);
    const key = `${r.method}:${openApiPath}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueRoutes.push({
        path: openApiPath,
        method: r.method,
        endpoint: r.endpoint,
        entry: r,
      });
    }
  }

  // Sort by path, then by method for deterministic output
  uniqueRoutes.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) {
      return pathCmp;
    }
    return a.method.localeCompare(b.method);
  });

  // Build paths object for zod-openapi's createDocument
  const paths: ZodOpenApiPathsObject = {};
  for (const route of uniqueRoutes) {
    if (!paths[route.path]) {
      paths[route.path] = {};
    }

    const methodLower = httpMethodSchema.parse(route.method.toLowerCase());
    const operationId = route.path.startsWith("/v1/")
      ? toOperationId(route.endpoint, route.method)
      : route.entry.operationId;

    const { entry } = route;

    // Build parameters: path params + query params from metadata
    const pathParams = extractPathParams(route.path);
    const parameters: OpenApiParameter[] = pathParams.map((name) => ({
      name,
      in: "path" as const,
      required: true,
      schema: { type: "string" },
    }));

    if (entry.queryParams) {
      for (const qp of entry.queryParams) {
        parameters.push({
          name: qp.name,
          in: "query",
          required: qp.required ?? false,
          schema: qp.schema ?? { type: qp.type ?? "string" },
          ...(qp.description ? { description: qp.description } : {}),
        });
      }
    }

    const tags: string[] | undefined =
      entry.tags && entry.tags.length > 0 ? entry.tags : undefined;

    // Build the operation. Default success status is 200; async endpoints
    // that enqueue a job and return immediately set responseStatus: "202"
    // so the generated spec matches the handler's actual response code.
    const successStatus = toHttpStatus(entry.responseStatus ?? "200");
    let successResponse: ZodOpenApiResponseObject = {
      description: "Successful response",
    };
    if (entry.responseBody) {
      const { contentType, schemaSource } = resolveBodyContent(
        entry.responseBody,
      );
      successResponse = {
        description: "Successful response",
        content: {
          [contentType]: {
            schema: resolveSchemaForDocument(schemaSource),
          },
        },
      };
    }
    const operation: ZodOpenApiOperationObject = {
      operationId,
      ...(entry.summary ? { summary: entry.summary } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      ...(tags ? { tags } : {}),
      responses: {
        [successStatus]: successResponse,
      },
    };

    if (parameters.length > 0) {
      operation.parameters = parameters;
    }

    if (entry.requestBody) {
      const { contentType, schemaSource } = resolveBodyContent(
        entry.requestBody,
      );
      operation.requestBody = {
        required: true,
        content: {
          [contentType]: {
            schema: resolveSchemaForDocument(schemaSource),
          },
        },
      };
    }

    // Extra documented response variants (e.g. 502 fetch_failed).
    if (entry.additionalResponses) {
      for (const [status, resp] of Object.entries(entry.additionalResponses)) {
        operation.responses[toHttpStatus(status)] = {
          description: resp.description,
          ...(resp.schema
            ? {
                content: {
                  "application/json": {
                    schema: resolveSchemaForDocument(resp.schema),
                  },
                },
              }
            : {}),
        };
      }
    }

    paths[route.path][methodLower] = operation;
  }

  return createDocument({
    openapi: "3.1.0",
    info: {
      title: "Cadet Assistant API",
      version,
      description:
        "Auto-generated OpenAPI specification for the Cadet Assistant runtime HTTP server.",
    },
    servers: [
      {
        url: "http://127.0.0.1:7821",
        description: "Local assistant (default port)",
      },
    ],
    paths,
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const isCheck = process.argv.includes("--check");

  // Read package version
  const { version } = z
    .object({ version: z.string() })
    .parse(JSON.parse(readFileSync(PKG_PATH, "utf-8")));

  // Collect routes from the assembled shared route table
  const allRoutes: RouteEntry[] = collectRoutes();

  // Build the spec
  const spec = buildSpec(allRoutes, version);
  const rawYaml =
    "# Auto-generated by scripts/generate-openapi.ts — DO NOT EDIT\n" +
    "# Regenerate: cd assistant && bun run generate:openapi\n" +
    stringify(spec, { lineWidth: 120 });

  // Format with prettier so the output matches what the pre-commit hook produces.
  const yamlOutput = await format(rawYaml, { parser: "yaml" });

  if (isCheck) {
    let existing: string;
    try {
      existing = await readFile(OUTPUT_PATH, "utf-8");
    } catch {
      console.error(
        "openapi.yaml does not exist. Run: bun run generate:openapi",
      );
      process.exit(1);
    }
    if (existing !== yamlOutput) {
      console.error("openapi.yaml is stale. Run: bun run generate:openapi");
      // Emit the first byte-level divergence and a windowed diff around it
      // so CI logs are actionable without a follow-up local repro.
      const maxLen = Math.max(existing.length, yamlOutput.length);
      let firstDiff = -1;
      for (let i = 0; i < maxLen; i++) {
        if (existing[i] !== yamlOutput[i]) {
          firstDiff = i;
          break;
        }
      }
      if (firstDiff >= 0) {
        const lineNo =
          (existing.slice(0, firstDiff).match(/\n/g) ?? []).length + 1;
        const winStart = Math.max(0, firstDiff - 120);
        const winEnd = Math.min(maxLen, firstDiff + 120);
        console.error(
          `First divergence at byte ${firstDiff} (~line ${lineNo}):`,
        );
        console.error(`  existing[${winStart}..${winEnd}]:`);
        console.error(
          `    ${JSON.stringify(existing.slice(winStart, winEnd))}`,
        );
        console.error(`  generated[${winStart}..${winEnd}]:`);
        console.error(
          `    ${JSON.stringify(yamlOutput.slice(winStart, winEnd))}`,
        );
      }
      // Also flag which path operations are present in one but not the other —
      // the common failure mode is a missing or duplicated route entry, and
      // the path keys are the actionable thing for the human reading the log.
      const pathsRe = /^\s\s(\/\S+):/gm;
      const existingPaths = new Set(
        Array.from(existing.matchAll(pathsRe), (m) => m[1]),
      );
      const generatedPaths = new Set(
        Array.from(yamlOutput.matchAll(pathsRe), (m) => m[1]),
      );
      const inExistingOnly = [...existingPaths].filter(
        (p) => !generatedPaths.has(p),
      );
      const inGeneratedOnly = [...generatedPaths].filter(
        (p) => !existingPaths.has(p),
      );
      if (inExistingOnly.length || inGeneratedOnly.length) {
        console.error(
          `Path set drift: existing has ${existingPaths.size} paths, generated has ${generatedPaths.size}`,
        );
        if (inGeneratedOnly.length) {
          console.error(`  Only in generated (missing from committed yaml):`);
          for (const p of inGeneratedOnly.slice(0, 20)) {
            console.error(`    + ${p}`);
          }
        }
        if (inExistingOnly.length) {
          console.error(
            `  Only in existing (stale entries in committed yaml):`,
          );
          for (const p of inExistingOnly.slice(0, 20)) {
            console.error(`    - ${p}`);
          }
        }
      }
      process.exit(1);
    }
    console.log("openapi.yaml is up to date.");
    return;
  }

  await writeFile(OUTPUT_PATH, yamlOutput);

  // Count stats
  const paths = spec.paths ?? {};
  const pathCount = Object.keys(paths).length;
  const operationCount = Object.values(paths).reduce(
    (n, methods) => n + Object.keys(methods ?? {}).length,
    0,
  );

  console.log(`Generated ${OUTPUT_PATH}`);
  console.log(`  ${pathCount} paths, ${operationCount} operations`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { seedApp } from "../__tests__/helpers/seed-app.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { getAppDirPath, getAppsDir } from "../apps/app-store.js";
import {
  getActivePublishedPageByAppId,
  insertPublishedPage,
} from "../apps/published-pages-store.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { publishedPages } from "../persistence/schema/infrastructure.js";
import { credentialKey } from "../security/credential-key.js";
import { upsertCredentialMetadata } from "../tools/credentials/metadata-store.js";

/**
 * Tests that the auto-redeploy path deploys the app's *effective* HTML
 * (compiled dist/index.html) rather than the empty `htmlDefinition`.
 */

const keys = useMemorySecureKeyMap();
await initializeDb();
const deployments: unknown[] = [];
function publish(htmlHash = "old") {
  insertPublishedPage({
    id: "pp-1",
    deploymentId: "initial",
    publicUrl: "https://example.com",
    pageTitle: null,
    htmlHash,
    publishedAt: Date.now(),
    status: "active",
    appId: "app-1",
    projectSlug: "slug",
  });
}
const { updatePublishedAppDeployment } =
  await import("./published-app-updater.js");

/** Seeds the real app row and writes its compiled dist/index.html. */
function seedAppWithDist(distHtml: string | null) {
  seedApp({ id: "app-1", name: "App", schemaJson: "{}" });
  const appDir = getAppDirPath("app-1");
  if (distHtml === null) {
    rmSync(join(appDir, "dist"), { recursive: true, force: true });
    return;
  }
  mkdirSync(join(appDir, "dist"), { recursive: true });
  writeFileSync(join(appDir, "dist", "index.html"), distHtml);
}

// ── Tests ───────────────────────────────────────────────────────────────

describe("updatePublishedAppDeployment", () => {
  beforeEach(() => {
    getDb().delete(publishedPages).run();
    keys.set(credentialKey("vercel", "api_token"), "test-token");
    upsertCredentialMetadata("vercel", "api_token", {
      allowedTools: ["publish_page"],
    });
    deployments.length = 0;
    mockHttp().on("api.vercel.com/v13/deployments", ({ body }) => {
      deployments.push(body);
      return { id: "dep-1", url: "example.vercel.app" };
    });
  });

  afterEach(() => {
    rmSync(getAppsDir(), { recursive: true, force: true });
  });

  test("deploys the resolved effective HTML, not the empty htmlDefinition", async () => {
    // htmlDefinition is "" (as it is for every app); the real content comes
    // from the compiled dist/index.html the store resolves.
    publish();
    seedAppWithDist("<html><body>real app</body></html>");

    await updatePublishedAppDeployment("app-1");

    expect(deployments).toMatchObject([
      {
        name: "slug",
        files: [
          {
            file: "index.html",
            encoding: "base64",
            data: Buffer.from("<html><body>real app</body></html>").toString(
              "base64",
            ),
          },
        ],
      },
    ]);
    expect(getActivePublishedPageByAppId("app-1")).toMatchObject({
      deploymentId: "dep-1",
      publicUrl: "https://example.vercel.app",
    });
  });

  test("skips deploy when the app has no compiled output", async () => {
    publish();
    seedAppWithDist(null);

    await updatePublishedAppDeployment("app-1");

    expect(deployments).toHaveLength(0);
  });

  test("skips deploy when content hash is unchanged", async () => {
    const html = "<html>same</html>";
    seedAppWithDist(html);
    const { createHash } = await import("node:crypto");
    publish(createHash("sha256").update(html).digest("hex"));

    await updatePublishedAppDeployment("app-1");

    expect(deployments).toHaveLength(0);
  });

  test("skips deploy when the app has no active published page", async () => {
    seedAppWithDist("<html>x</html>");

    await updatePublishedAppDeployment("app-1");

    expect(deployments).toHaveLength(0);
  });
});

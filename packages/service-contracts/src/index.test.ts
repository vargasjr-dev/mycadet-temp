/**
 * Guard test: enforce import discipline for @mycadet/service-contracts.
 *
 * Rules enforced:
 *
 * 1. No imports of `@mycadet/ces-contracts` anywhere in the codebase.
 *    The compatibility shim package has been deleted; all code must import
 *    from `@mycadet/service-contracts` directly using explicit subpaths.
 *
 * 2. `assistant/`, `gateway/`, and `credential-executor/` source files must
 *    not import the aggregate root `@mycadet/service-contracts` (i.e.
 *    `from "@mycadet/service-contracts"`). They must use explicit domain
 *    subpaths (e.g. `@mycadet/service-contracts/credential-rpc`).
 *
 * See ARCHITECTURE.md (Credential Execution Service section) and
 * assistant/docs/credential-execution-service.md (Shared Private Packages)
 * for the rationale.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

/** Resolve the repo root from the service-contracts source directory. */
function getRepoRoot(): string {
  return join(import.meta.dir, "..", "..", "..");
}

function isTestFile(filePath: string): boolean {
  return (
    filePath.includes("/__tests__/") ||
    filePath.endsWith(".test.ts") ||
    filePath.endsWith(".test.js") ||
    filePath.endsWith(".spec.ts") ||
    filePath.endsWith(".spec.js")
  );
}

/**
 * No files are permitted to reference `@mycadet/ces-contracts`.
 * The compatibility shim package has been deleted; all code must import
 * from `@mycadet/service-contracts` directly.
 */
const CES_CONTRACTS_ALLOWLIST = new Set<string>([]);

/**
 * No files are permitted to import the aggregate root
 * `@mycadet/service-contracts` (without a subpath).
 * All runtime code must use explicit domain subpaths.
 */
const AGGREGATE_ROOT_ALLOWLIST = new Set<string>([]);

describe("service-contracts import discipline", () => {
  // ---------------------------------------------------------------------------
  // Rule 1: No @mycadet/ces-contracts anywhere (shim package deleted)
  // ---------------------------------------------------------------------------

  test("no @mycadet/ces-contracts imports anywhere in the codebase", () => {
    const repoRoot = getRepoRoot();

    let grepOutput: string;
    try {
      // Scan all tracked TypeScript files for any import/require statements
      // referencing ces-contracts. The compatibility shim has been deleted —
      // there should be zero references.
      grepOutput = execFileSync(
        "git",
        [
          "grep",
          "-lE",
          "from\\s+[\"']@mycadet/ces-contracts|require\\s*\\(\\s*[\"']@mycadet/ces-contracts",
          "--",
          ":(glob)**/*.ts",
        ],
        { encoding: "utf-8", cwd: repoRoot },
      ).trim();
    } catch (err) {
      // Exit code 1 means no matches — happy path
      if (
        err !== null &&
        typeof err === "object" &&
        "status" in err &&
        err.status === 1
      ) {
        return;
      }
      throw err;
    }

    const files = grepOutput.split("\n").filter((f) => f.length > 0);
    const violations = files.filter((f) => {
      if (isTestFile(f)) {
        return false;
      }
      if (CES_CONTRACTS_ALLOWLIST.has(f)) {
        return false;
      }
      return true;
    });

    if (violations.length > 0) {
      const message = [
        "Found files importing @mycadet/ces-contracts.",
        "",
        "The @mycadet/ces-contracts package has been deleted.",
        "All code must import from @mycadet/service-contracts using explicit subpaths:",
        "  @mycadet/service-contracts/credential-rpc",
        "  @mycadet/service-contracts/trust-rules",
        "  @mycadet/service-contracts/handles",
        "  @mycadet/service-contracts/rpc",
        "  @mycadet/service-contracts/error",
        "",
        "Violations:",
        ...violations.map((f) => `  - ${f}`),
        "",
        "To fix: replace @mycadet/ces-contracts with the appropriate",
        "@mycadet/service-contracts/<subpath> import.",
      ].join("\n");

      expect(violations, message).toEqual([]);
    }
  });

  // ---------------------------------------------------------------------------
  // Rule 2: No aggregate-root @mycadet/service-contracts in runtime directories
  // ---------------------------------------------------------------------------

  test("assistant/gateway/credential-executor use explicit service-contracts subpaths (no aggregate root)", () => {
    const repoRoot = getRepoRoot();

    // Match the aggregate root import: from "@mycadet/service-contracts" (with closing quote, no slash after)
    // This catches both single and double quote forms.
    const aggregateRootPattern = "from ['\"]@mycadet/service-contracts['\"]";

    let grepOutput: string;
    try {
      grepOutput = execFileSync(
        "git",
        [
          "grep",
          "-lE",
          aggregateRootPattern,
          "--",
          "assistant/**/*.ts",
          "gateway/**/*.ts",
          "credential-executor/**/*.ts",
        ],
        { encoding: "utf-8", cwd: repoRoot },
      ).trim();
    } catch (err) {
      // Exit code 1 means no matches — happy path
      if (
        err !== null &&
        typeof err === "object" &&
        "status" in err &&
        err.status === 1
      ) {
        return;
      }
      throw err;
    }

    const files = grepOutput.split("\n").filter((f) => f.length > 0);
    const violations = files.filter((f) => {
      if (isTestFile(f)) {
        return false;
      }
      if (AGGREGATE_ROOT_ALLOWLIST.has(f)) {
        return false;
      }
      return true;
    });

    if (violations.length > 0) {
      const message = [
        "Found files importing the aggregate root @mycadet/service-contracts.",
        "",
        "assistant/, gateway/, and credential-executor/ must import service-contracts",
        "using explicit domain subpaths, not the aggregate root barrel:",
        "  @mycadet/service-contracts/credential-rpc",
        "  @mycadet/service-contracts/trust-rules",
        "  @mycadet/service-contracts/handles",
        "  @mycadet/service-contracts/rpc",
        "  @mycadet/service-contracts/error",
        "",
        "Violations:",
        ...violations.map((f) => `  - ${f}`),
        "",
        'To fix: replace `from "@mycadet/service-contracts"` with the',
        'appropriate `from "@mycadet/service-contracts/<subpath>"` import.',
        "If this is an intentional exception, add it to AGGREGATE_ROOT_ALLOWLIST",
        "in packages/service-contracts/src/index.test.ts.",
      ].join("\n");

      expect(violations, message).toEqual([]);
    }
  });
});

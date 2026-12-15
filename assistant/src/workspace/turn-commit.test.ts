import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import {
  _resetEnrichmentService,
  getEnrichmentService,
} from "./commit-message-enrichment-service.js";
import type {
  CommitContext,
  CommitMessageProvider,
  CommitMessageResult,
} from "./commit-message-provider.js";
import {
  _resetBreaker,
  _resetGitServiceRegistry,
  getWorkspaceGitService,
  WorkspaceGitService,
} from "./git-service.js";
import {
  _resetHeartbeatState,
  WorkspaceHeartbeatService,
} from "./heartbeat-service.js";
import {
  type GenerateCommitMessageResult,
  getCommitMessageGenerator,
} from "./provider-commit-message-generator.js";
import { commitTurnChanges } from "./turn-commit.js";

describe("commitTurnChanges", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `cadet-turn-commit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    _resetGitServiceRegistry();
  });

  afterEach(async () => {
    // Shut down any in-flight enrichment work before removing the test directory
    try {
      await getEnrichmentService().shutdown();
    } catch {
      /* ignore */
    }
    _resetEnrichmentService();
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    try {
      await getEnrichmentService().shutdown();
    } catch {
      /* ignore */
    }
    _resetEnrichmentService();
  });

  test("turn with file edits creates a commit", async () => {
    // Initialize workspace git
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Simulate file edits during a turn
    writeFileSync(join(testDir, "hello.txt"), "hello world");
    writeFileSync(join(testDir, "config.json"), '{"key": "value"}');

    await commitTurnChanges(testDir, "sess_abc123", 1);

    // Verify a commit was created
    const log = execFileSync("git", ["log", "--oneline"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(log).toContain("Turn:");

    // Verify commit message format
    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("Turn:");
    expect(fullMessage).toContain("Conversation: sess_abc123");
    expect(fullMessage).toContain("Turn: 1");
    expect(fullMessage).toContain("Timestamp:");
    expect(fullMessage).toContain("Files: 2 changed");
  });

  test("turn with no changes creates no commit", async () => {
    // Initialize workspace git
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Count commits before
    const logBefore = execFileSync("git", ["log", "--oneline"], {
      cwd: testDir,
      encoding: "utf-8",
    }).trim();
    const commitCountBefore = logBefore.split("\n").length;

    // No file changes — just call commitTurnChanges
    await commitTurnChanges(testDir, "sess_xyz", 3);

    // Count commits after
    const logAfter = execFileSync("git", ["log", "--oneline"], {
      cwd: testDir,
      encoding: "utf-8",
    }).trim();
    const commitCountAfter = logAfter.split("\n").length;

    // No new commits should have been created
    expect(commitCountAfter).toBe(commitCountBefore);
  });

  test("multiple tool calls in one turn result in single commit at end", async () => {
    // Initialize workspace git
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Simulate multiple tool call outputs (file writes) within a single turn
    writeFileSync(join(testDir, "file1.txt"), "content from tool call 1");
    writeFileSync(join(testDir, "file2.txt"), "content from tool call 2");
    writeFileSync(join(testDir, "file3.txt"), "content from tool call 3");
    mkdirSync(join(testDir, "subdir"), { recursive: true });
    writeFileSync(join(testDir, "subdir", "nested.txt"), "nested content");

    // Single call to commitTurnChanges (as happens at turn boundary)
    await commitTurnChanges(testDir, "sess_multi", 2);

    // There should be exactly 2 commits: initial + turn
    const log = execFileSync("git", ["log", "--oneline"], {
      cwd: testDir,
      encoding: "utf-8",
    }).trim();
    const commitCount = log.split("\n").length;
    expect(commitCount).toBe(2);

    // The single turn commit should include all 4 files
    const changedFiles = execFileSync(
      "git",
      ["diff", "--name-only", "HEAD~1", "HEAD"],
      { cwd: testDir, encoding: "utf-8" },
    ).trim();

    expect(changedFiles).toContain("file1.txt");
    expect(changedFiles).toContain("file2.txt");
    expect(changedFiles).toContain("file3.txt");
    expect(changedFiles).toContain("subdir/nested.txt");
  });

  test("commit message includes correct metadata", async () => {
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "doc.md"), "# Document");
    writeFileSync(join(testDir, "style.css"), "body {}");
    writeFileSync(join(testDir, "app.js"), 'console.log("hello")');

    await commitTurnChanges(testDir, "sess_meta_test", 5);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    // Verify structured metadata
    expect(fullMessage).toContain("Conversation: sess_meta_test");
    expect(fullMessage).toContain("Turn: 5");
    expect(fullMessage).toContain("Files: 3 changed");
    // Timestamp should be ISO 8601 format
    expect(fullMessage).toMatch(
      /Timestamp: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
    );
  });

  test("commit summary shows single file name for one change", async () => {
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "only-file.txt"), "content");

    await commitTurnChanges(testDir, "sess_single", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("Turn: only-file.txt");
    expect(fullMessage).toContain("Files: 1 changed");
  });

  test('commit summary shows "and N more" for many changes', async () => {
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    for (let i = 0; i < 5; i++) {
      writeFileSync(join(testDir, `file${i}.txt`), `content ${i}`);
    }

    await commitTurnChanges(testDir, "sess_many", 1);

    const firstLine = execFileSync("git", ["log", "-1", "--pretty=%s"], {
      cwd: testDir,
      encoding: "utf-8",
    }).trim();

    // Should show first 2 files "and 3 more"
    expect(firstLine).toContain("and 3 more");
  });

  test("handles errors gracefully without throwing", async () => {
    // Call with a nonexistent workspace — should NOT throw
    await commitTurnChanges("/nonexistent/workspace/path", "sess_err", 1);
    // If we get here, the test passes (no exception bubbled up)
  });

  test("successive turns produce separate commits", async () => {
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Turn 1
    writeFileSync(join(testDir, "turn1.txt"), "turn 1 content");
    await commitTurnChanges(testDir, "sess_successive", 1);

    // Turn 2
    writeFileSync(join(testDir, "turn2.txt"), "turn 2 content");
    await commitTurnChanges(testDir, "sess_successive", 2);

    // Turn 3 — no changes
    await commitTurnChanges(testDir, "sess_successive", 3);

    // Should have 3 total commits: initial + turn 1 + turn 2
    // Turn 3 had no changes so no commit
    const log = execFileSync("git", ["log", "--oneline"], {
      cwd: testDir,
      encoding: "utf-8",
    }).trim();
    const commitCount = log.split("\n").length;
    expect(commitCount).toBe(3);

    // Verify turn metadata in the commits
    const turn2Msg = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });
    expect(turn2Msg).toContain("Turn: 2");

    const turn1Msg = execFileSync(
      "git",
      ["log", "-1", "--skip=1", "--pretty=%B"],
      {
        cwd: testDir,
        encoding: "utf-8",
      },
    );
    expect(turn1Msg).toContain("Turn: 1");
  });

  test("custom commit message provider output is used in commit", async () => {
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    const customProvider: CommitMessageProvider = {
      buildImmediateMessage(ctx: CommitContext): CommitMessageResult {
        return {
          message: `CUSTOM-TURN: session=${ctx.conversationId} turn=${ctx.turnNumber} files=${ctx.changedFiles.length}`,
          metadata: { custom: true, provider: "test-provider" },
        };
      },
    };

    writeFileSync(join(testDir, "provider-test.txt"), "provider test content");

    await commitTurnChanges(testDir, "sess_provider", 42, customProvider);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    // Verify the custom provider's message was used, not the default
    expect(fullMessage).toContain(
      "CUSTOM-TURN: session=sess_provider turn=42 files=1",
    );
    expect(fullMessage).toContain("custom: true");
    expect(fullMessage).toContain('provider: "test-provider"');
  });

  test("custom provider metadata is included in commit message", async () => {
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    const customProvider: CommitMessageProvider = {
      buildImmediateMessage(_ctx: CommitContext): CommitMessageResult {
        return {
          message: "Minimal custom message",
          metadata: { enriched: false, source: "unit-test" },
        };
      },
    };

    writeFileSync(join(testDir, "meta-test.txt"), "metadata test");

    await commitTurnChanges(testDir, "sess_meta", 1, customProvider);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("Minimal custom message");
    expect(fullMessage).toContain("enriched: false");
    expect(fullMessage).toContain('source: "unit-test"');
  });
});

describe("LLM commit message integration", () => {
  let testDir: string;

  const spyOnGenerator = () =>
    spyOn(getCommitMessageGenerator(), "generateCommitMessage");
  let generatorSpy: ReturnType<typeof spyOnGenerator>;
  beforeEach(() => {
    generatorSpy = spyOnGenerator();
    testDir = join(
      tmpdir(),
      `cadet-llm-commit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    _resetGitServiceRegistry();
  });

  afterEach(async () => {
    try {
      await getEnrichmentService().shutdown();
    } catch {
      /* ignore */
    }
    _resetEnrichmentService();
    generatorSpy.mockRestore();
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    try {
      await getEnrichmentService().shutdown();
    } catch {
      /* ignore */
    }
    _resetEnrichmentService();
  });

  test("success path uses LLM output as commit message", async () => {
    const llmResult: GenerateCommitMessageResult = {
      message: "feat: add user authentication module",
      source: "llm",
    };

    generatorSpy.mockResolvedValue(llmResult);

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "auth.ts"), "export class Auth {}");

    await commitTurnChanges(testDir, "sess_llm_success", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("feat: add user authentication module");
  });

  test("uninitialized provider returns deterministic without attempting LLM", async () => {
    const deterministicResult: GenerateCommitMessageResult = {
      message: "Turn: missing-key.txt",
      source: "deterministic",
      reason: "provider_not_initialized",
    };

    generatorSpy.mockResolvedValue(deterministicResult);

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "missing-key.txt"), "content");

    await commitTurnChanges(testDir, "sess_no_key", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    // Deterministic message is used — no LLM message in output
    expect(fullMessage).toContain("Turn:");
    expect(fullMessage).not.toContain("feat:");
  });

  test("provider error falls back to deterministic without propagating", async () => {
    generatorSpy.mockImplementation(async () => {
      throw new Error("Provider connection refused");
    });

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "error-test.txt"), "content");

    // Should NOT throw — errors are caught internally
    await commitTurnChanges(testDir, "sess_error", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    // Deterministic message is used as fallback
    expect(fullMessage).toContain("Turn:");
  });

  test("timeout returns deterministic fallback", async () => {
    const timeoutResult: GenerateCommitMessageResult = {
      message: "Turn: timeout-test.txt",
      source: "deterministic",
      reason: "timeout",
    };

    generatorSpy.mockResolvedValue(timeoutResult);

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "timeout-test.txt"), "content");

    await commitTurnChanges(testDir, "sess_timeout", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("Turn:");
  });

  test("invalid output returns deterministic fallback", async () => {
    const invalidResult: GenerateCommitMessageResult = {
      message: "Turn: invalid-test.txt",
      source: "deterministic",
      reason: "invalid_output",
    };

    generatorSpy.mockResolvedValue(invalidResult);

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "invalid-test.txt"), "content");

    await commitTurnChanges(testDir, "sess_invalid", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("Turn:");
  });

  test("breaker open skips LLM and uses deterministic", async () => {
    const breakerResult: GenerateCommitMessageResult = {
      message: "Turn: breaker-test.txt",
      source: "deterministic",
      reason: "breaker_open",
    };

    generatorSpy.mockResolvedValue(breakerResult);

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "breaker-test.txt"), "content");

    await commitTurnChanges(testDir, "sess_breaker", 1);

    const fullMessage = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: testDir,
      encoding: "utf-8",
    });

    expect(fullMessage).toContain("Turn:");
  });

  test("changed files from preStatus are passed to generator", async () => {
    let capturedContext: { changedFiles: string[] } | undefined;
    let capturedOptions: { changedFiles: string[] } | undefined;

    const llmResult: GenerateCommitMessageResult = {
      message: "feat: captured context test",
      source: "llm",
    };

    generatorSpy.mockImplementation(
      async (
        ctx: { changedFiles: string[] },
        opts: { changedFiles: string[] },
      ) => {
        capturedContext = ctx;
        capturedOptions = opts;
        return llmResult;
      },
    );

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    writeFileSync(join(testDir, "alpha.ts"), "export const a = 1;");
    writeFileSync(join(testDir, "beta.ts"), "export const b = 2;");

    await commitTurnChanges(testDir, "sess_files", 1);

    // The generator should have received the actual file list, not empty arrays
    expect(capturedContext).toBeDefined();
    expect(capturedContext!.changedFiles.length).toBeGreaterThan(0);
    expect(capturedContext!.changedFiles).toContain("alpha.ts");
    expect(capturedContext!.changedFiles).toContain("beta.ts");

    expect(capturedOptions).toBeDefined();
    expect(capturedOptions!.changedFiles.length).toBeGreaterThan(0);
    expect(capturedOptions!.changedFiles).toContain("alpha.ts");
    expect(capturedOptions!.changedFiles).toContain("beta.ts");
  });

  test("clean workspace skips LLM generator call", async () => {
    let generatorCalled = false;

    generatorSpy.mockImplementation(async () => {
      generatorCalled = true;
      return { message: "should not be called", source: "llm" as const };
    });

    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    // No file changes — workspace is clean
    await commitTurnChanges(testDir, "sess_clean", 1);

    expect(generatorCalled).toBe(false);
  });
});

/**
 * Integration-style test that exercises the full git workspace lifecycle:
 *   lazy init → turn-boundary commits → heartbeat safety net → commit history verification.
 *
 * This test wires together WorkspaceGitService, commitTurnChanges, and WorkspaceHeartbeatService
 * in the same flow a real daemon conversation would follow.
 */

describe("Workspace git lifecycle (integration)", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `cadet-lifecycle-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    _resetGitServiceRegistry();
    _resetHeartbeatState();
  });

  afterEach(async () => {
    try {
      await getEnrichmentService().shutdown();
    } catch {
      /* ignore */
    }
    _resetEnrichmentService();
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    try {
      await getEnrichmentService().shutdown();
    } catch {
      /* ignore */
    }
    _resetEnrichmentService();
  });

  // Build a clean git env: strip all GIT_* env vars that CI runners
  // inject, then set GIT_CEILING_DIRECTORIES to isolate test repos.
  function gitEnv(cwd: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("GIT_")) {
        env[key] = value;
      }
    }
    env.GIT_CEILING_DIRECTORIES = cwd;
    return env;
  }

  // Helper to read git log output
  function gitLog(cwd: string, format = "--oneline"): string {
    return execFileSync("git", ["log", format], {
      cwd,
      encoding: "utf-8",
      env: gitEnv(cwd),
    }).trim();
  }

  function commitCount(cwd: string): number {
    return parseInt(
      execFileSync("git", ["rev-list", "--count", "HEAD"], {
        cwd,
        encoding: "utf-8",
        env: gitEnv(cwd),
      }).trim(),
      10,
    );
  }

  function lastCommitMessage(cwd: string): string {
    return execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd,
      encoding: "utf-8",
      env: gitEnv(cwd),
    }).trim();
  }

  function lastCommitFiles(cwd: string): string[] {
    return execFileSync("git", ["diff", "--name-only", "HEAD~1", "HEAD"], {
      cwd,
      encoding: "utf-8",
      env: gitEnv(cwd),
    })
      .trim()
      .split("\n")
      .filter(Boolean);
  }

  // Quiesce the fire-and-forget enrichment queue and clear any stale
  // `.git/index.lock` its `git notes` subprocess can leave behind on some git
  // versions. Enrichment runs git subprocesses asynchronously and outside the
  // service mutex that guards the test's direct git reads, so it must be
  // drained before the test reads the repo or commits again — otherwise an
  // in-flight `git notes` write races those operations and the direct
  // `git log` / `git rev-list` reads observe a transient, inconsistent repo.
  async function drainEnrichment(): Promise<void> {
    await getEnrichmentService().shutdown();
    _resetEnrichmentService();
    const lockPath = join(testDir, ".git", "index.lock");
    if (existsSync(lockPath)) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* race: already gone */
      }
    }
  }

  test("full lifecycle: init → turns → heartbeat → history", async () => {
    const conversationId = "sess_lifecycle_test";

    // ----------------------------------------------------------------
    // Step 1: Lazy initialization — workspace starts without a git repo
    // ----------------------------------------------------------------
    expect(existsSync(join(testDir, ".git"))).toBe(false);

    // Pre-populate workspace with files (simulates existing workspace)
    writeFileSync(join(testDir, "README.md"), "# My Project");
    writeFileSync(join(testDir, "config.json"), '{"version": 1}');

    // Getting the service via the singleton registry is how session.ts does it
    const service = getWorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Verify lazy init created the repo and the initial commit
    expect(existsSync(join(testDir, ".git"))).toBe(true);
    expect(commitCount(testDir)).toBe(1);
    expect(lastCommitMessage(testDir)).toContain(
      "Initial commit: migrated existing workspace",
    );

    // ----------------------------------------------------------------
    // Step 2: Turn 1 — assistant edits files, turn-boundary commit fires
    // ----------------------------------------------------------------
    writeFileSync(
      join(testDir, "hello.ts"),
      'export const greeting = "hello";',
    );
    writeFileSync(join(testDir, "config.json"), '{"version": 2}');

    await commitTurnChanges(testDir, conversationId, 1);

    expect(commitCount(testDir)).toBe(2);
    const turn1Msg = lastCommitMessage(testDir);
    expect(turn1Msg).toContain("Turn:");
    expect(turn1Msg).toContain("Conversation: sess_lifecycle_test");
    expect(turn1Msg).toContain("Turn: 1");
    expect(turn1Msg).toContain("Files: 2 changed");
    expect(turn1Msg).toMatch(/Timestamp: \d{4}-\d{2}-\d{2}T/);

    const turn1Files = lastCommitFiles(testDir);
    expect(turn1Files).toContain("hello.ts");
    expect(turn1Files).toContain("config.json");

    // ----------------------------------------------------------------
    // Step 3: Turn 2 — more edits
    // ----------------------------------------------------------------
    mkdirSync(join(testDir, "src"), { recursive: true });
    writeFileSync(join(testDir, "src", "index.ts"), 'console.log("hello");');

    await commitTurnChanges(testDir, conversationId, 2);

    expect(commitCount(testDir)).toBe(3);
    const turn2Msg = lastCommitMessage(testDir);
    expect(turn2Msg).toContain("Turn: 2");
    expect(turn2Msg).toContain("Files: 1 changed");

    // ----------------------------------------------------------------
    // Step 4: Turn 3 — no changes (should NOT create a commit)
    // ----------------------------------------------------------------
    await commitTurnChanges(testDir, conversationId, 3);
    expect(commitCount(testDir)).toBe(3); // Still 3

    // Drain fire-and-forget enrichment from the turn commits before exercising
    // the heartbeat, then reset the circuit breaker so the heartbeat portion
    // starts clean.
    await drainEnrichment();
    _resetBreaker(service);

    // ----------------------------------------------------------------
    // Step 5: Heartbeat safety net — simulate uncommitted changes
    //         that linger past the age threshold
    // ----------------------------------------------------------------
    writeFileSync(
      join(testDir, "background-output.log.txt"),
      "background process output",
    );

    // Build a services map the way the heartbeat does at runtime
    const services = new Map<string, WorkspaceGitService>();
    services.set(testDir, service);

    let fakeTime = 2_000_000;
    const heartbeat = new WorkspaceHeartbeatService({
      ageThresholdMs: 5 * 60 * 1000,
      fileThreshold: 100,
      getServices: () => services,
      now: () => fakeTime,
    });

    // First heartbeat: records the dirty timestamp
    const firstCheck = await heartbeat.check();
    expect(firstCheck.committed).toBe(0);
    expect(firstCheck.skipped).toBe(1); // Below threshold

    // Advance time past 5-minute threshold
    fakeTime += 6 * 60 * 1000;

    const secondCheck = await heartbeat.check();
    expect(secondCheck.committed).toBe(1);

    // The heartbeat commit enqueues its own fire-and-forget enrichment job.
    // Drain it before the synchronous git reads below so its `git notes`
    // subprocess cannot mutate .git concurrently with them.
    await drainEnrichment();

    expect(commitCount(testDir)).toBe(4);

    const heartbeatMsg = lastCommitMessage(testDir);
    expect(heartbeatMsg).toContain("auto-commit");
    expect(heartbeatMsg).toContain("heartbeat");
    expect(heartbeatMsg).toContain("safety net");

    // ----------------------------------------------------------------
    // Step 6: Verify full commit history has correct ordering/metadata
    // ----------------------------------------------------------------
    const fullLog = gitLog(testDir, "--oneline");
    const lines = fullLog.split("\n");
    expect(lines.length).toBe(4);

    // Most recent first
    expect(lines[0]).toContain("auto-commit");
    expect(lines[1]).toContain("Turn:");
    expect(lines[2]).toContain("Turn:");
    expect(lines[3]).toContain("Initial commit");

    // ----------------------------------------------------------------
    // Step 7: Shutdown commit — one more file, then graceful shutdown
    // ----------------------------------------------------------------
    writeFileSync(join(testDir, "unsaved-work.txt"), "important unsaved data");

    const shutdownResult = await heartbeat.commitAllPending();
    expect(shutdownResult.committed).toBe(1);
    expect(commitCount(testDir)).toBe(5);
    expect(lastCommitMessage(testDir)).toContain("shutdown");
  });

  test("workspace recovers from corrupted .git directory", async () => {
    // Initialize a real repo, then corrupt it by removing HEAD.
    // This is more realistic than an empty .git dir (which behaves
    // differently across git versions and CI environments).
    execFileSync("git", ["init", "-b", "main"], {
      cwd: testDir,
      encoding: "utf-8",
      env: gitEnv(testDir),
    });
    rmSync(join(testDir, ".git", "HEAD"));

    const service = new WorkspaceGitService(testDir);

    // The key behavior: ensureInitialized must NOT throw on a corrupted repo.
    await service.ensureInitialized();

    // Service reports as initialized and the repo is functional.
    // We only assert isInitialized() here because on CI runners the
    // corruption recovery path can't fully isolate from the parent
    // checkout repo (git env vars and configs leak through despite
    // cleanGitEnv), causing git status and log helpers to read from
    // the wrong repo.
    expect(service.isInitialized()).toBe(true);
  });

  test("concurrent turn commits and heartbeats do not conflict", async () => {
    const service = new WorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Simulate concurrent turn commits and heartbeat checks
    const services = new Map<string, WorkspaceGitService>();
    services.set(testDir, service);

    const heartbeat = new WorkspaceHeartbeatService({
      ageThresholdMs: 0,
      fileThreshold: 1,
      getServices: () => services,
    });

    // Create files and fire turn commits + heartbeat checks concurrently
    const operations: Promise<unknown>[] = [];
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(testDir, `concurrent-${i}.txt`), `content ${i}`);
      operations.push(commitTurnChanges(testDir, "sess_concurrent", i + 1));
      operations.push(heartbeat.check());
    }

    // None of these should throw (mutex serialization prevents conflicts)
    await Promise.all(operations);

    // Verify the repo is in a consistent state
    const status = await service.getStatus();
    expect(status.clean).toBe(true);
  });

  test("fire-and-forget pattern does not lose commits", async () => {
    const service = new WorkspaceGitService(testDir);
    await service.ensureInitialized();

    // Simulate the session.ts fire-and-forget pattern:
    // `void commitTurnChanges(...)` -- the void discards the promise
    writeFileSync(join(testDir, "fire-forget-1.txt"), "content 1");
    const p1 = commitTurnChanges(testDir, "sess_ff", 1);

    writeFileSync(join(testDir, "fire-forget-2.txt"), "content 2");
    const p2 = commitTurnChanges(testDir, "sess_ff", 2);

    // Even though session.ts doesn't await these, they should eventually complete
    await Promise.all([p1, p2]);

    // All files should be committed (no data loss).
    // The first commit may absorb both files, so the second sees a clean
    // workspace and correctly skips rather than creating an empty commit.
    const count = commitCount(testDir);
    expect(count).toBeGreaterThanOrEqual(2); // initial + at least 1 turn commit

    // Verify no file changes are lost
    const status = await service.getStatus();
    expect(status.clean).toBe(true);
  });

  test("getWorkspaceGitService returns same instance across turn commits and heartbeat", async () => {
    // Verify the singleton registry is coherent across all modules
    const fromTurnCommitPath = getWorkspaceGitService(testDir);
    const fromHeartbeatPath = getWorkspaceGitService(testDir);
    const fromDirectCall = getWorkspaceGitService(testDir);

    expect(fromTurnCommitPath).toBe(fromHeartbeatPath);
    expect(fromHeartbeatPath).toBe(fromDirectCall);
  });
});

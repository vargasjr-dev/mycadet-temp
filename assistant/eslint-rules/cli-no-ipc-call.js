import path from "node:path";

/**
 * `cli/no-ipc-call`
 *
 * Bans the `cliIpcCall` family (`cliIpcCall`, `cliIpcCallBinary`,
 * `cliIpcCallStream`) inside `src/cli/**`. The pattern is deprecated: CLI
 * commands should invoke the logic they need directly — the CLI process
 * shares the workspace's SQLite database with the daemon, and the sync
 * event bus hands publishes off to the daemon, so direct invocation works
 * for reads, writes, and live refresh. Existing call sites migrate as they
 * are touched; the lint warning pin in `scripts/lint.ts` counts them down.
 *
 * Flagged forms:
 *   - named imports of a banned name from any module
 *   - dynamic-import destructures binding a banned name
 *   - calls of an identifier named in the ban set
 *   - member calls on a property named in the ban set
 *
 * Test files are exempt (they mock the client to drive command actions).
 */

const BANNED_NAMES = new Set([
  "cliIpcCall",
  "cliIpcCallBinary",
  "cliIpcCallStream",
]);

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban the cliIpcCall family in src/cli — invoke the needed logic directly instead",
    },
    messages: {
      ipcCall:
        "'{{name}}' is deprecated in the CLI — invoke the logic directly (the persistence layer is safe from the CLI process; the sync event bus hands publishes off to the daemon). See assistant/src/cli/commands/conversations-groups.ts for the shape.",
    },
    schema: [],
  },

  create(context) {
    const filename = context.filename ?? context.getFilename();

    // Only apply within src/cli (anchored off the `.../src/cli/` prefix), and
    // never to the CLI's own tests.
    const marker = `${path.sep}src${path.sep}cli${path.sep}`;
    if (filename.indexOf(marker) === -1) {
      return {};
    }
    if (/\.(test|stories)\.[jt]sx?$/.test(filename)) {
      return {};
    }

    function report(name, node) {
      if (BANNED_NAMES.has(name)) {
        context.report({ node, messageId: "ipcCall", data: { name } });
      }
    }

    return {
      ImportDeclaration(node) {
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type"
          ) {
            report(specifier.imported.name, specifier);
          }
        }
      },
      VariableDeclarator(node) {
        if (
          node.init?.type === "AwaitExpression" &&
          node.init.argument?.type === "ImportExpression" &&
          node.id?.type === "ObjectPattern"
        ) {
          for (const property of node.id.properties) {
            if (
              property.type === "Property" &&
              property.key?.type === "Identifier" &&
              property.value?.type === "Identifier"
            ) {
              report(property.key.name, property);
            }
          }
        }
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier") {
          report(node.callee.name, node.callee);
        }
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.property?.type === "Identifier"
        ) {
          report(node.callee.property.name, node.callee.property);
        }
      },
    };
  },
};

export default rule;

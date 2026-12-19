import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ownDomainFor,
  targetDomainFor,
  WEB_ROOT,
} from "./cross-domain-matchers.mjs";

const ALLOWLIST_PATH = path.join(WEB_ROOT, ".cross-domain-allowlist.json");

let allowlistCache = null;
function loadAllowlist() {
  if (allowlistCache === null) {
    allowlistCache = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8"));
  }
  return allowlistCache;
}

/** Posix-style file path relative to WEB_ROOT (matches allow-list keys). */
function relKey(filePath) {
  return path.relative(WEB_ROOT, filePath).split(path.sep).join("/");
}

export const noCrossDomainImports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow cross-domain imports between clients/web/src/domains/<x>/ peers.",
    },
    schema: [],
    messages: {
      crossDomain:
        "Cross-domain import: '{{owner}}' should not import from '{{target}}'. " +
        "Lift the shared code to a top-level dir (hooks/, stores/, utils/, " +
        "types/, components/), or compose at the page level.",
    },
  },
  create(context) {
    const filePath = context.filename ?? context.getFilename();
    const owner = ownDomainFor(filePath);
    if (!owner) {
      return {};
    }

    const allowlist = loadAllowlist();
    const allowedTargets = new Set(allowlist[relKey(filePath)] ?? []);

    function check(node, source) {
      const target = targetDomainFor(source, filePath);
      if (!target || target === owner) {
        return;
      }
      if (allowedTargets.has(target)) {
        return;
      }
      context.report({
        node,
        messageId: "crossDomain",
        data: { owner, target },
      });
    }

    return {
      ImportDeclaration(node) {
        check(node, node.source.value);
      },
      ImportExpression(node) {
        if (node.source.type === "Literal") {
          check(node, node.source.value);
        }
      },
      ExportAllDeclaration(node) {
        if (node.source) {
          check(node, node.source.value);
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source) {
          check(node, node.source.value);
        }
      },
      TSImportType(node) {
        const arg = node.argument;
        if (arg?.type === "Literal" && typeof arg.value === "string") {
          check(node, arg.value);
        } else if (
          arg?.type === "TSLiteralType" &&
          arg.literal?.type === "Literal" &&
          typeof arg.literal.value === "string"
        ) {
          check(node, arg.literal.value);
        }
      },
    };
  },
};

// @ts-check
/**
 * `no-redundant-wrappers` — outlaw functions whose only job is to forward
 * a call with the same arguments it received.
 *
 * A wrapper like `function getLogger() { return getLog(); }` or
 * `const wrap = (x) => inner(x);` hides the true dependency graph, gives
 * the callee a second home that drifts from its defining module, and reads
 * as an abstraction while carrying none. Same review comment every time —
 * delete the wrapper and call the real function. This rule encodes that
 * review.
 *
 * Flagged shapes (body is exactly one value-transparent forward):
 * - `function f(a, b) { return g(a, b); }`
 * - `async function f(a) { return await g(a); }`
 * - `const f = (a) => g(a);` (block or expression body)
 * - `const f = function (a) { return g(a); };`
 * - class/object methods: `f(a) { return g(a); }` / `f(a) { return this.g(a); }`
 *
 * Not flagged:
 * - void forwarding (`function f(a) { g(a); }`) — a side-effect naming
 *   layer is a legitimate seam, not a value-transparent lie.
 * - async wrappers that forward without `await` — the promise wrap changes
 *   the return type, so the wrapper is doing something.
 * - bodies with more than the one forward, transformed or reordered
 *   arguments, or parameters the rule cannot prove pass through unchanged
 *   (destructuring, defaults, rest).
 */

/**
 * A function's parameters are provably passed through when every one is a
 * plain (possibly type-annotated) identifier, and the forwarded call's
 * argument list is exactly those identifiers, in order.
 */
function provablePassthrough(params, callArguments) {
  if (params.length !== callArguments.length) {
    return false;
  }
  return params.every((param, i) => {
    if (param.type !== "Identifier") {
      return false;
    }
    const arg = callArguments[i];
    return arg?.type === "Identifier" && arg.name === param.name;
  });
}

/** The body is a single `return <call>` (or `return await <call>`). */
function forwardedCall(node) {
  const body = node.body;

  // Overload signatures (`declare function f(x: string): number;`, TS
  // method overloads, abstract members) carry no body at all.
  if (!body) {
    return null;
  }

  // Expression-body arrows: `(a) => g(a)`.
  if (body.type === "CallExpression") {
    return { call: body, awaited: false };
  }

  if (body.type !== "BlockStatement" || body.body.length !== 1) {
    return null;
  }
  const statement = body.body[0];
  if (statement.type !== "ReturnStatement" || !statement.argument) {
    return null;
  }

  let expression = statement.argument;
  let awaited = false;
  if (expression.type === "AwaitExpression") {
    awaited = true;
    expression = expression.argument;
  }
  if (expression.type !== "CallExpression") {
    return null;
  }
  return { call: expression, awaited };
}

/**
 * An async wrapper that forwards without `await` changes the return type
 * (value into promise), so it is not redundant — only flag the awaited
 * form, or any forward out of a non-async function.
 */
function isValueTransparent(node, forwarded) {
  if (!node.async) {
    return true;
  }
  return forwarded.awaited;
}

/**
 * Forwarding to a member of `this` is only safe when `this` means the same
 * thing inside the wrapper as at the call site: for methods it does, for
 * plain function declarations it does not.
 */
function calleeAllowed(callee, kind) {
  if (callee.type === "Identifier") {
    return true;
  }
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "ThisExpression"
  ) {
    return kind === "method" || kind === "const";
  }
  return false;
}

/**
 * A forwarding call is only redundant when the callee cannot be swapped out
 * from under the wrapper. Imports, function declarations, and `const`
 * locals are immutable bindings — the wrapper and a direct call are the
 * same thing. A `let`/`var` local or a parameter can be reassigned between
 * the wrapper's creation and its call, which makes the indirection a real
 * late-binding seam; those stay allowed.
 */
function calleeIsImmutable(callee, context) {
  if (callee.type !== "Identifier") {
    // `this.x` depends on the receiver, which a method wrapper preserves.
    return true;
  }
  let scope = context.sourceCode.getScope(callee);
  while (scope) {
    const variable = scope.variables.find((v) => v.name === callee.name);
    if (variable) {
      const def = variable.defs[0];
      if (!def) {
        return false;
      }
      if (def.type === "ImportBinding" || def.type === "FunctionName") {
        return true;
      }
      if (def.type === "Variable") {
        return def.parent?.kind === "const";
      }
      return false;
    }
    scope = scope.upper;
  }
  return false;
}

export const noRedundantWrappers = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow functions that only forward a call" },
    schema: [],
    messages: {
      wrapper:
        "This function only forwards to `{{ name }}` with identical arguments — call `{{ name }}` directly. A wrapper hides the dependency graph and drifts from its defining module.",
    },
  },

  create(context) {
    function check(node, kind) {
      const forwarded = forwardedCall(node);
      if (!forwarded || !isValueTransparent(node, forwarded)) {
        return;
      }
      const { call } = forwarded;
      if (!calleeAllowed(call.callee, kind)) {
        return;
      }
      if (!calleeIsImmutable(call.callee, context)) {
        return;
      }
      if (!provablePassthrough(node.params ?? [], call.arguments)) {
        return;
      }
      const name = context.sourceCode.getText(call.callee);
      context.report({
        node,
        messageId: "wrapper",
        data: { name },
      });
    }

    return {
      FunctionDeclaration: (node) => check(node, "declaration"),
      "VariableDeclarator[init.type='ArrowFunctionExpression']": (node) =>
        check(node.init, "const"),
      "VariableDeclarator[init.type='FunctionExpression']": (node) =>
        check(node.init, "const"),
      "MethodDefinition[kind='method']": (node) => check(node.value, "method"),
      "PropertyDefinition[value.type='FunctionExpression']": (node) =>
        check(node.value, "method"),
      "PropertyDefinition[value.type='ArrowFunctionExpression']": (node) =>
        check(node.value, "const"),
      Property: (node) => {
        if (node.computed) {
          return;
        }
        if (node.value?.type === "FunctionExpression") {
          check(node.value, node.method ? "method" : "const");
        } else if (node.value?.type === "ArrowFunctionExpression") {
          check(node.value, "const");
        }
      },
    };
  },
};

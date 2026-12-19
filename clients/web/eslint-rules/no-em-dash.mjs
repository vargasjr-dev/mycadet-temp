/**
 * Check comments, string literals, template text and JSX in every linted file.
 * Choose punctuation in context. This rule intentionally has no autofix.
 */

/**
 * U+2014 EM DASH, written as an escape so this file does not contain the
 * character it bans and so the rule stays quiet on its own source.
 */
const EM_DASH = "\u2014";

const MESSAGE_ID = "emDash";

/**
 * Every index of {@link EM_DASH} in `text`.
 *
 * All of them, not just the first: a single comment line routinely carries an
 * opening and a closing one around an aside, and reporting one would send
 * someone back for a second pass.
 */
function emDashIndexes(text) {
  const indexes = [];
  let from = text.indexOf(EM_DASH);
  while (from !== -1) {
    indexes.push(from);
    from = text.indexOf(EM_DASH, from + 1);
  }
  return indexes;
}

export const noEmDash = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow em dashes in comments and string literals.",
    },
    schema: [],
    messages: {
      [MESSAGE_ID]:
        "Em dash is not allowed here. Use a period, comma, colon, parentheses, or a plain hyphen instead.",
    },
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    /**
     * Report every em dash in `text`, which starts at `baseIndex` in the file.
     *
     * Positions are resolved through `getLocFromIndex` rather than counted
     * locally, so a dash on the fourth line of a block comment reports on that
     * line instead of on the comment's first.
     */
    function reportEach(text, baseIndex) {
      for (const offset of emDashIndexes(text)) {
        const start = baseIndex + offset;
        context.report({
          loc: {
            start: sourceCode.getLocFromIndex(start),
            end: sourceCode.getLocFromIndex(start + EM_DASH.length),
          },
          messageId: MESSAGE_ID,
        });
      }
    }

    return {
      // Comments hang off no node, so they are swept once per file rather
      // than visited.
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          reportEach(comment.value, comment.range[0] + 2);
        }
      },

      // Each of these reads its own source slice rather than the parsed
      // value, so an index into the text is an index into the file and the
      // report lands on the character itself. A parsed value has had its
      // quotes stripped and its escapes resolved, which shifts every offset
      // after the first `\n`.
      Literal(node) {
        if (typeof node.value !== "string") {
          return;
        }
        reportEach(sourceCode.getText(node), node.range[0]);
      },

      // The static halves of a template. Interpolations are expressions and
      // are visited on their own.
      TemplateElement(node) {
        reportEach(sourceCode.getText(node), node.range[0]);
      },

      JSXText(node) {
        reportEach(sourceCode.getText(node), node.range[0]);
      },
    };
  },
};

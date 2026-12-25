import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";

import { mockHttp } from "../requests-mock.js";
export function useGitCheckout() {
  let dir: string;
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.PATH;
    dir = mkdtempSync(join(tmpdir(), "plugin-git-"));
    writeFileSync(join(dir, "realgit"), Bun.which("git")!);
    process.env.PATH = dir + ":" + previous;
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh
root="$(dirname "$0")"\nrealgit="$(cat "$root/realgit")"
echo "$@" >> "$root/commands"
case "$1" in
 init|remote) ;;
 fetch) if test -f "$root/error"; then cat "$root/error" >&2; exit 1; fi
 echo "$6" > "$root/ref";;
 merge-file) exec "$realgit" "$@";;
 checkout) if test -d "$root/tree"; then cp -R "$root/tree/." .; exit 0; fi
 echo '{"name":"caveman","version":"1.0.0"}' > package.json
 cat "$root/ref" > notes.txt
 printf '\\000%s' "$(cat "$root/ref")" > icon.bin;;
 rev-parse) cat "$root/ref";;
 show|log) echo 1780000000;;
 *) exit 1;;
esac
`,
      { mode: 0o755 },
    );
    mockHttp().on("api.github.com", () => new Response(null, { status: 404 }));
  });
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    tree() {
      return join(dir, "tree");
    },
    fail(message: string) {
      writeFileSync(join(dir, "error"), message);
    },
    commands() {
      const path = join(dir, "commands");
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    },
  };
}

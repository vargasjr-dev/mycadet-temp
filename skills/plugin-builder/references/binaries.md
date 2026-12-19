# Binaries

Use `bin/<name>` for a command the assistant can run through Bash. Choose a distinctive filename. The plugin directory name does not prefix the command. Use `tools/<name>.ts` for a model-visible tool with a typed input schema.

1. Create an executable under the plugin root, alongside the manifest. For example, save this POSIX script as `bin/fieldnotes` and run `chmod +x bin/fieldnotes`. Commit the executable bit.

   ```sh
   #!/bin/sh
   printf 'Note: %s\n' "$1"
   ```

2. Ensure the target environment has the interpreter or a compatible compiled executable. Document the command and its arguments in the plugin's skill so the assistant knows when to use it.
3. Install and enable the plugin. Run `assistant bash 'command -v fieldnotes'` to check which executable wins, then `assistant bash 'fieldnotes "Pack lunch"'` to verify argument handling.

Both the Bash tool and `assistant bash` append enabled plugins' top-level `bin/` directories to the existing PATH in install path order. A fresh invocation picks up installs, toggles and removals. If lookup fails, check the manifest, executable permissions, and whether `bin/` resolves inside the plugin. Installing a plugin leaves the user's own terminal PATH unchanged.

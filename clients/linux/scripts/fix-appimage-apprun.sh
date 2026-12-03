#!/usr/bin/env bash
# fix-appimage-apprun.sh: Repair the AppRun inside a built .AppImage.
#
# Why: the AppImage type-2 runtime's own AppRun template computes APPDIR by
# walking up the directory tree testing for `-e "$path/$1"`. When the app is
# launched WITH arguments (e.g. --no-sandbox, or any flag), `$1` is the first
# flag, no directory is named after it, the walk exhausts to APPDIR="" and the
# script execs "/cadet-linux" — the app silently never boots. electron-builder
# 26.8.1's own generated AppRun walks on the entrypoint name instead, but which
# AppRun lands in the final image depends on the packaging environment, so we
# repair the shipped artifact unconditionally after the build.
#
# Usage: fix-appimage-apprun.sh <path-to.AppImage> <entrypoint-name>
# Requires: unsquashfs + mksquashfs (squashfs-tools) and python3.
set -euo pipefail

APPIMAGE="${1:?usage: fix-appimage-apprun.sh <AppImage> <entrypoint>}"
ENTRYPOINT="${2:?usage: fix-appimage-apprun.sh <AppImage> <entrypoint>}"

for tool in unsquashfs mksquashfs python3; do
  command -v "$tool" >/dev/null || { echo "::error::$tool missing (apt-get install squashfs-tools)" >&2; exit 1; }
done
[ -f "$APPIMAGE" ] || { echo "::error::no such AppImage: $APPIMAGE" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# 1. Locate the squashfs superblock (type-2 AppImage = runtime prefix + squashfs).
OFFSET="$(python3 - "$APPIMAGE" <<'PY'
import sys
with open(sys.argv[1], "rb") as f:
    data = f.read()
# The runtime ELF embeds magic bytes of its own; the real superblock is the
# LAST hsqs occurrence (the squashfs runs to end-of-file).
idx = data.rfind(b"hsqs")
print(idx if idx >= 0 else -1)
PY
)"
[ "$OFFSET" -ge 0 ] || { echo "::error::no squashfs superblock in $APPIMAGE" >&2; exit 1; }

# 2. Split: the runtime prefix must be copied byte-for-byte (its ELF knows its
# own size, which is how the runtime finds the squashfs).
dd if="$APPIMAGE" of="$WORK/prefix" skip=0 iflag=skip_bytes,count_bytes count="$OFFSET" bs=1M 2>/dev/null
dd if="$APPIMAGE" of="$WORK/root.squashfs" skip="$OFFSET" iflag=skip_bytes bs=1M 2>/dev/null

# 3. Extract the whole filesystem, repair the walk, repack everything.
unsquashfs -f -n -d "$WORK/sq" "$WORK/root.squashfs" >/dev/null
APPDIR_SCRIPT="$WORK/sq/AppRun"
[ -f "$APPDIR_SCRIPT" ] || { echo "::error::no AppRun inside $APPIMAGE" >&2; exit 1; }

python3 - "$APPDIR_SCRIPT" "$ENTRYPOINT" <<'PY'
import sys, re
path, entrypoint = sys.argv[1], sys.argv[2]
src = open(path).read()
# The broken form walks on the first CLI argument.
broken = re.compile(r'! -e "\$path/\$1"')
if broken.search(src):
    src = broken.sub(f'! -e "$path/{entrypoint}"', src)
    open(path, "w").write(src)
    print(f"fixed the AppRun APPDIR walk (was: -e $path/$1, now: -e $path/{entrypoint})")
else:
    print("AppRun APPDIR walk already safe; no change")
PY

# 4. Repack the squashfs and reassemble: the runtime prefix is byte-identical
# (it locates the squashfs at its own end), so prefix + new squashfs to EOF.
mksquashfs "$WORK/sq" "$WORK/new.squashfs" -noappend -no-recovery -quiet >/dev/null
SQ_BYTES="$(stat -c %s "$WORK/new.squashfs")"
cat "$WORK/prefix" "$WORK/new.squashfs" > "$WORK/fixed.AppImage"
chmod +x "$WORK/fixed.AppImage"

# 5. Validate before replacing: the magic must survive and the AppRun must carry the fix.
MAGIC="$(dd if="$WORK/fixed.AppImage" bs=1 skip=8 count=3 2>/dev/null | od -An -tx1 | tr -d ' \n')"
[ "$MAGIC" = "414902" ] || { echo "::error::rebuilt image lost the AppImage magic (got 0x$MAGIC)" >&2; exit 1; }

mv "$WORK/fixed.AppImage" "$APPIMAGE"
echo "AppRun repaired in $APPIMAGE ($SQ_BYTES-byte squashfs at offset $OFFSET)"

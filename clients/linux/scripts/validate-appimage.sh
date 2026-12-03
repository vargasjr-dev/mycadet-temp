#!/usr/bin/env bash
# validate-appimage.sh: Assert the pack produced a structurally valid AppImage.
# Checks the newest dist/*.AppImage: exists, executable, and carries the
# AppImage type-2 magic bytes (0x41 0x49 0x02 at offset 8) so a stray ELF or a
# truncated file can't pass as a release artifact.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST_DIR="$SCRIPT_DIR/../dist"

APP="$(ls -dt "$DIST_DIR"/*.AppImage 2>/dev/null | head -n1 || true)"
if [ -z "$APP" ] || [ ! -f "$APP" ]; then
  echo "::error::No .AppImage found in $DIST_DIR" >&2
  ls -la "$DIST_DIR" 2>/dev/null || true
  exit 1
fi

[ -x "$APP" ] || { echo "::error::AppImage is not executable: $APP" >&2; exit 1; }

MAGIC="$(dd if="$APP" bs=1 skip=8 count=3 2>/dev/null | od -An -tx1 | tr -d ' \n')"
if [ "$MAGIC" != "414902" ]; then
  echo "::error::Not a valid AppImage (type-2 magic 0x414902 expected, got 0x$MAGIC): $APP" >&2
  exit 1
fi

# The AppRun inside must not walk APPDIR up on "$1" (the first CLI argument):
# that walk exhausts to APPDIR="" for any launched-with-args start and the app
# silently never boots. fix-appimage-apprun.sh repairs this pre-validation.
if command -v unsquashfs >/dev/null 2>&1; then
  VALIDATE_WORK="$(mktemp -d)"
  trap 'rm -rf "$VALIDATE_WORK"' EXIT
  unsquashfs -f -n -d "$VALIDATE_WORK/sq" "$APP" AppRun >/dev/null 2>&1
  if [ -f "$VALIDATE_WORK/sq/AppRun" ]; then
    if grep -qE '! -e "\$path/\$1"' "$VALIDATE_WORK/sq/AppRun"; then
      echo "::error::AppRun walks APPDIR up on \$1 (first CLI argument) — launched-with-args starts never boot. Run fix-appimage-apprun.sh during packaging." >&2
      exit 1
    fi
    echo "AppRun APPDIR walk is safe in $APP"
  else
    echo "::error::built AppImage has no AppRun inside: $APP" >&2
    exit 1
  fi
else
  echo "::warning::unsquashfs not installed; skipping the AppRun walk check (apt-get install squashfs-tools)"
fi

echo "Valid AppImage: $APP ($(du -h "$APP" | cut -f1))"

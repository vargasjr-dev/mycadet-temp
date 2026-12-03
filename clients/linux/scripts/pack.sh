#!/usr/bin/env bash
# pack.sh: Build and package the Electron app for the target architecture.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: pack.sh [flags]

Build and package the Electron app for the target architecture.

Flags:
  --environment, --env <name>  Set CADET_ENVIRONMENT (default: local)
  --open                       Launch the built AppImage when done
  --help, -h                   Show this help

Environment:
  ELECTRON_TARGET_ARCH         arm64 | x64 (default: x64)
EOF
}

OPEN_AFTER_BUILD=false
while [ $# -gt 0 ]; do
  case "$1" in
    --environment|--env)
      [ $# -ge 2 ] || { echo "ERROR: $1 requires a value" >&2; exit 1; }
      export CADET_ENVIRONMENT="$2"
      shift 2
      ;;
    --environment=*|--env=*)
      export CADET_ENVIRONMENT="${1#*=}"
      shift
      ;;
    --open)
      OPEN_AFTER_BUILD=true
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

export CADET_ENVIRONMENT="${CADET_ENVIRONMENT:-local}"

ARCH="${ELECTRON_TARGET_ARCH:-x64}"
case "$ARCH" in
  arm64) BUN_ARCH=aarch64 ;;
  x64)   BUN_ARCH=x64 ;;
  *)
    echo "ERROR: unsupported ELECTRON_TARGET_ARCH: $ARCH (use arm64 or x64)" >&2
    exit 1
    ;;
esac

cd "$APP_DIR"

# Local builds run the repo CLI source at runtime (see getLocalCliEntry in
# src/main/cli-installer.ts); install its deps so the checkout is runnable.
if [ "$CADET_ENVIRONMENT" = "local" ]; then
  (cd "$APP_DIR/../../cli" && bun install)
fi

# Fetch the target-arch bun that gets bundled into the AppImage. This is the
# runtime binary shipped to users, not the host's build-tool bun. Always fetch
# for the requested arch so a dev/CI host bun (possibly a different arch) is
# never mistakenly packaged.
bash scripts/fetch-bun.sh --arch "$BUN_ARCH"

echo "Generating app icon..."
bash scripts/generate-icon.sh

echo "Building web frontend..."
bun run build:web

echo "Building app shell..."
bun run build:app

echo "Generating CLI lockfile..."
bash scripts/generate-cli-lockfile.sh
bunx electron-vite build

echo "Creating Linux package with electron-builder..."
bunx electron-builder --config electron-builder.config.cjs --linux --publish never

# Repair the AppImage's AppRun unconditionally: the packaging environment may
# emit the broken APPDIR walk (it tests -e "$path/$1", so any launch WITH
# arguments exhausts the walk and the app never boots). See
# fix-appimage-apprun.sh for the failure signature and the repair.
echo "Repairing AppImage AppRun..."
NEWEST_APPIMAGE="$(ls -dt "$APP_DIR"/dist/*.AppImage 2>/dev/null | head -n 1 || true)"
if [ -n "$NEWEST_APPIMAGE" ]; then
  ENTRY_NAME="$(node -p "require('$APP_DIR/electron-builder.config.cjs').linux.executableName || 'cadet-linux'" 2>/dev/null || echo cadet-linux)"
  bash "$SCRIPT_DIR/fix-appimage-apprun.sh" "$NEWEST_APPIMAGE" "$ENTRY_NAME"
else
  echo "ERROR: no .AppImage under $APP_DIR/dist after electron-builder" >&2
  exit 1
fi

if [ "$OPEN_AFTER_BUILD" = true ]; then
  # Newest .AppImage wins. dist/ may hold stale packages from prior envs.
  PACKAGE_PATH="$(ls -dt "$APP_DIR"/dist/*.AppImage 2>/dev/null | head -n 1 || true)"
  if [ -n "$PACKAGE_PATH" ]; then
    echo "Launching $PACKAGE_PATH"
    xdg-open "$PACKAGE_PATH"
  else
    echo "ERROR: no .AppImage found under $APP_DIR/dist" >&2
    exit 1
  fi
fi

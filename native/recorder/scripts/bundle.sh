#!/usr/bin/env bash
# Wrap the `swift build` binary into build/SynapRecorder.app (no Xcode
# project). Run from native/recorder after:
#   swift build -c release --arch arm64 --arch x86_64
# BUILD_NUMBER (CFBundleVersion) defaults to the CI run number.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="$(tr -d '[:space:]' < VERSION)"
BUILD="${BUILD_NUMBER:-${GITHUB_RUN_NUMBER:-0}}"
BIN=".build/apple/Products/Release/SynapRecorder"
[ -x "$BIN" ] || BIN=".build/release/SynapRecorder"
[ -x "$BIN" ] || { echo "no SynapRecorder binary: run swift build -c release first" >&2; exit 1; }
APP="build/SynapRecorder.app"
rm -rf build && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/SynapRecorder"
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" Resources/Info.plist > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"
plutil -lint "$APP/Contents/Info.plist"
echo "bundled $APP ($VERSION build $BUILD): $(lipo -archs "$APP/Contents/MacOS/SynapRecorder")"

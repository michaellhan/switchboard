#!/bin/bash
# Build an app scheme, one build at a time across the whole Mac (Xcode builds are heavy; see ~/.claude/CLAUDE.md).
#   app/build.sh mac [Debug|Release]        the Mac app
#   app/build.sh ios [Debug|Release] [id]   the iPhone app, for a device id or (default) any iOS device
# Prints errors, Swift warnings and the BUILD line. Products land in app/build/Build/Products.
set -u
cd "$(dirname "$0")"
what=${1:-mac}; conf=${2:-Debug}; dev=${3:-}
lock=/tmp/switchboard-xcodebuild.lock
for i in $(seq 1 360); do
  if mkdir "$lock" 2>/dev/null; then break; fi
  # A lock whose owner is gone is stale.
  owner=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "$lock"; continue; fi
  [ "$i" = 1 ] && echo "waiting for another Xcode build to finish..."
  sleep 5
done
echo $$ > "$lock/pid"
trap 'rm -rf "$lock"' EXIT
xcodegen >/dev/null || exit 1
dest=generic/platform=iOS; [ -n "$dev" ] && dest="id=$dev"
case "$what" in
  mac) args=(-scheme Switchboard_macOS) ;;
  ios) args=(-scheme Switchboard_iOS -destination "$dest" -allowProvisioningUpdates) ;;
  *) echo "usage: build.sh mac|ios [Debug|Release] [device id]"; exit 2 ;;
esac
xcodebuild -project Switchboard.xcodeproj "${args[@]}" -configuration "$conf" -derivedDataPath build -jobs 4 build 2>&1 \
  | grep -E "error|warning: .*|\.swift:[0-9]+:[0-9]+: |BUILD (SUCCEEDED|FAILED)" | grep -v "appintentsmetadataprocessor" | sort -u | head -60
exit "${PIPESTATUS[0]}"

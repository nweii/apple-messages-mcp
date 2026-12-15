#!/usr/bin/env bash
# ABOUTME: Publishes a GitHub release for the server's version when that version has none yet.
# With --check it only verifies the changelog and prints the release notes.
set -euo pipefail

cd "$(dirname "$0")/.."

version=$(jq -er .version package.json)
tag="v$version"

fail() {
  echo "release: $1" >&2
  exit 1
}

if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != "--check" ]; }; then
  fail "Usage: scripts/release.sh [--check]"
fi

# The notes are the changelog section for this version, without its heading.
notes=$(awk -v heading="## $version " '
  index($0, heading) == 1 { found = 1; next }
  found && /^## / { exit }
  found { print }
' CHANGELOG.md)
[ -n "${notes//[[:space:]]/}" ] || fail "CHANGELOG.md has no section for $version"

if [ "${1:-}" = "--check" ]; then
  echo "$tag"
  echo "$notes"
  exit 0
fi

released=$(gh release list --limit 1000 --json tagName --jq '.[].tagName')
if grep -qx "$tag" <<<"$released"; then
  echo "release: $tag is already released"
  exit 0
fi

target=${GITHUB_SHA:-$(git rev-parse HEAD)}
[ "$target" = "$(git rev-parse HEAD)" ] || fail "Check out the release commit first"
[ "$target" = "$(git ls-remote origin refs/heads/main | cut -f1)" ] || fail "Publish from the current origin/main commit"
git diff --quiet HEAD -- package.json CHANGELOG.md || fail "Commit version and release notes first"
gh release create "$tag" --target "$target" --title "$tag" --notes "$notes"

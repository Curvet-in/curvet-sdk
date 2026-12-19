#!/usr/bin/env bash
#
# Release @curvet/sdk to npm from your machine (no CI, no token).
# 'npm publish' will prompt you to authorize with your passkey -- approve it.
#
# Usage:
#   ./scripts/release.sh            # publish the CURRENT package.json version
#   ./scripts/release.sh patch      # bump patch, then publish   (0.2.0 -> 0.2.1)
#   ./scripts/release.sh minor      # bump minor, then publish   (0.2.0 -> 0.3.0)
#   ./scripts/release.sh major      # bump major, then publish   (0.2.0 -> 1.0.0)
#
# Order is deliberate: validate -> bump+tag (local) -> publish -> push.
# If publish is cancelled/fails, nothing is pushed to GitHub; just fix and
# re-run 'npm publish && git push --follow-tags origin main' to finish.
set -euo pipefail

BUMP="${1:-}"
if [ -n "${BUMP}" ] && [ "${BUMP}" != "patch" ] && [ "${BUMP}" != "minor" ] && [ "${BUMP}" != "major" ]; then
  echo "Usage: ./scripts/release.sh [patch|minor|major]" >&2
  exit 1
fi

cd "$(dirname "$0")/.."

# Guardrails
branch="$(git rev-parse --abbrev-ref HEAD)"
if [ "${branch}" != "main" ]; then
  echo "Releases must be cut from 'main' (currently on '${branch}')." >&2
  exit 1
fi
if [ -n "$(git status --porcelain | grep -v '^??')" ]; then
  echo "Working tree has uncommitted changes. Commit or stash first." >&2
  exit 1
fi

# Validate before bumping so we never tag a broken version.
echo "==> Validating (install, typecheck, test, build)..."
npm ci
npm run typecheck
npm test
npm run build

# Bump (optional). The version commit and its tag are both made here.
if [ -n "${BUMP}" ]; then
  echo "==> Bumping ${BUMP}..."

  # File the "Unreleased" notes under the version they are about to become,
  # BEFORE committing, so the release commit carries a changelog that matches
  # what shipped. (Same as @curvet/cli's release script.)
  NEXT="$(BUMP="${BUMP}" node -p "
    const [a,b,c] = require('./package.json').version.split('.').map(Number);
    ({ major: [a+1,0,0], minor: [a,b+1,0], patch: [a,b,c+1] }[process.env.BUMP] || []).join('.')
  ")"
  if [ -n "${NEXT}" ] && grep -q '^## Unreleased' CHANGELOG.md; then
    # Only the FIRST occurrence.
    awk -v ver="## ${NEXT}" '
      !done && /^## Unreleased$/ { print ver; done=1; next }
      { print }
    ' CHANGELOG.md > CHANGELOG.md.tmp && mv CHANGELOG.md.tmp CHANGELOG.md
    echo "==> Filed CHANGELOG 'Unreleased' under ${NEXT}"
  fi

  # `npm version` refuses a dirty tree, and the changelog edit above makes it
  # dirty, so bump without committing and make ONE release commit here
  # (manifest, lockfile and changelog together). The tag is applied below.
  npm version "${BUMP}" --no-git-tag-version >/dev/null
  git add package.json package-lock.json CHANGELOG.md
  git commit -m "release: v$(node -p "require('./package.json').version")"
fi

VERSION="v$(node -p "require('./package.json').version")"

# Tag the current version if it isn't tagged yet (e.g. no-bump release).
if ! git rev-parse "${VERSION}" >/dev/null 2>&1; then
  git tag -a "${VERSION}" -m "release ${VERSION}"
fi

# Publish. npm will prompt for passkey/2FA authorization in your browser.
echo "==> Publishing @curvet/sdk@${VERSION#v} to npm..."
echo "    (npm will ask you to authorize with your passkey -- approve it to continue.)"
# --ignore-scripts skips prepublishOnly, which is the same typecheck/test/build
# already run above -- without it every release validates twice. Safe precisely
# because that validation ran, on this exact tree, minutes ago.
npm publish --ignore-scripts

# Only reached after a successful publish.
echo "==> Pushing ${VERSION} to GitHub..."
git push --follow-tags origin main

echo "OK: published @curvet/sdk@${VERSION#v} and pushed ${VERSION}."

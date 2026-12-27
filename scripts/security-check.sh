#!/usr/bin/env bash
# Security gate: the same checks locally.
# Fails on:
#   - secrets (Gitleaks) in the committed tree and in the commits since the base;
#   - SAST findings (Semgrep, ERROR severity);
#   - HIGH/CRITICAL dependency CVEs with a fix available (Trivy);
#   - with --image, the same CVEs in the images that actually ship.
# It scans the commit content (git archive), not the working directory.
#
# Usage:
#   scripts/security-check.sh            check HEAD
#   scripts/security-check.sh <commit>   check another commit
#   scripts/security-check.sh --image    build the images (not pushed) and scan them
#
# SECURITY_BASE picks where "new commits" start (default origin/main). Old
# history is not scanned: a secret already there must be rotated, not reported
# forever.
#
# Exceptions, each with its reason next to it: `gitleaks:allow` on the line,
# `nosemgrep` on the line, one CVE per line in .trivyignore.
set -uo pipefail

GITLEAKS_VERSION=8.30.1
SEMGREP_VERSION=1.178.0
TRIVY_VERSION=0.74.0

repo="$(git rev-parse --show-toplevel)"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/lestapenna-security"
work="$(mktemp -d "${TMPDIR:-/tmp}/lestapenna-security.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# fetch_tool <github repo> <name> <version> <asset>: prints the binary's path.
# Pinned release, checksum verified: this binary reads the whole repository.
fetch_tool() {
  local gh_repo="$1" name="$2" version="$3" asset="$4" dir="$cache/$2-$3"
  if [ ! -x "$dir/$name" ]; then
    local url="https://github.com/$gh_repo/releases/download/v$version" tmp="$work/fetch-$name"
    mkdir -p "$tmp" "$dir"
    curl -fsSL -o "$tmp/$asset" "$url/$asset" \
      && curl -fsSL -o "$tmp/sums" "$url/${name}_${version}_checksums.txt" \
      && (cd "$tmp" && grep " $asset\$" sums | shasum -a 256 -c - >/dev/null) \
      && tar -xzf "$tmp/$asset" -C "$dir" "$name" \
      || { echo "❌ Could not fetch $name $version" >&2; return 1; }
  fi
  echo "$dir/$name"
}

platform() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) gitleaks_asset=darwin_arm64 trivy_asset=macOS-ARM64 ;;
    Linux-x86_64) gitleaks_asset=linux_x64 trivy_asset=Linux-64bit ;;
    Linux-aarch64) gitleaks_asset=linux_arm64 trivy_asset=Linux-ARM64 ;;
    *) echo "❌ Unsupported platform $(uname -sm)" >&2; return 1 ;;
  esac
}

semgrep() {
  if command -v uvx >/dev/null 2>&1; then uvx --from "semgrep==$SEMGREP_VERSION" semgrep "$@"
  elif command -v pipx >/dev/null 2>&1; then pipx run --spec "semgrep==$SEMGREP_VERSION" semgrep "$@"
  else echo "❌ uvx or pipx is needed to run semgrep" >&2; return 1
  fi
}

check_commit() {
  local sha="$1" base="${SECURITY_BASE:-origin/main}" tree="$work/tree" failed=""
  platform || return 1
  local gitleaks trivy
  gitleaks="$(fetch_tool gitleaks/gitleaks gitleaks "$GITLEAKS_VERSION" "gitleaks_${GITLEAKS_VERSION}_${gitleaks_asset}.tar.gz")" || return 1
  trivy="$(fetch_tool aquasecurity/trivy trivy "$TRIVY_VERSION" "trivy_${TRIVY_VERSION}_${trivy_asset}.tar.gz")" || return 1

  mkdir -p "$tree"
  git -C "$repo" archive "$sha" | tar -x -C "$tree"
  cd "$tree" || return 1
  echo "🔒 Security check on $(git -C "$repo" rev-parse --short "$sha")"

  echo "── Gitleaks: committed tree"
  "$gitleaks" dir . --redact --verbose --no-banner --exit-code 1 || failed="$failed secrets"

  if git -C "$repo" rev-parse -q --verify "$base^{commit}" >/dev/null \
    && [ "$(git -C "$repo" rev-list --count "$base..$sha")" -gt 0 ]; then
    echo "── Gitleaks: commits $base..$sha"
    "$gitleaks" git "$repo" --log-opts="$base..$sha" --redact --verbose --no-banner --exit-code 1 \
      || failed="$failed secrets(commits)"
  fi

  echo "── Semgrep"
  semgrep scan --quiet --metrics=off --severity ERROR --config p/default --config p/owasp-top-ten \
    --config p/secrets --error || failed="$failed sast"

  echo "── Trivy: dependencies"
  "$trivy" fs . --quiet --skip-version-check --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \
    --exit-code 1 || failed="$failed dependencies"

  report "$failed"
}

# Lock files cannot see the base image, the Debian packages or the Litestream
# binary: only the built image can.
check_images() {
  local failed="" trivy
  platform || return 1
  trivy="$(fetch_tool aquasecurity/trivy trivy "$TRIVY_VERSION" "trivy_${TRIVY_VERSION}_${trivy_asset}.tar.gz")" || return 1
  cd "$repo" || return 1
  for dockerfile in Dockerfile Dockerfile.caddy Dockerfile.redis; do
    local image="lestapenna-security:$(tr '[:upper:].' '[:lower:]-' <<<"$dockerfile")"
    echo "── Trivy: $dockerfile"
    docker build -q --pull --build-arg OS_PATCH_DATE="$(date -u +%F)" -f "$dockerfile" -t "$image" . >/dev/null || { failed="$failed build($dockerfile)"; continue; }
    "$trivy" image "$image" --quiet --skip-version-check --scanners vuln --severity HIGH,CRITICAL \
      --ignore-unfixed --exit-code 1 || failed="$failed image($dockerfile)"
    docker image rm -f "$image" >/dev/null
  done
  # Any upstream images used directly by Compose: nothing to build, only to read.
  for image in $(sed -n 's/^ *image: *//p' docker-compose.prod.yml); do
    echo "── Trivy: $image"
    "$trivy" image "$image" --image-src remote --quiet --skip-version-check --scanners vuln --severity HIGH,CRITICAL \
      --ignore-unfixed --exit-code 1 || failed="$failed image($image)"
  done
  report "$failed"
}

report() {
  if [ -n "$1" ]; then
    echo "❌ Security check failed:$1"
    return 1
  fi
  echo "✅ Security check passed."
}

case "${1:-}" in
  --image) check_images ;;
  -h|--help) sed -n '2,20p' "$0" ;;
  *)
    sha="$(git -C "$repo" rev-parse --verify "${1:-HEAD}^{commit}")" || exit 2
    check_commit "$sha"
    ;;
esac

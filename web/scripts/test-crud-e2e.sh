#!/usr/bin/env bash
set -euo pipefail

run_dir=$(mktemp -d "${TMPDIR:-/tmp}/lestapenna-crud.XXXXXX")
chmod 700 "$run_dir"
trap 'rm -rf "$run_dir"' EXIT

if [ -n "${LESTAPENNA_TEST_SNAPSHOT:-}" ]; then
    cp "$LESTAPENNA_TEST_SNAPSHOT" "$run_dir/db.sqlite"
fi
export DB_PATH="$run_dir/db.sqlite"

./node_modules/.bin/playwright test --config playwright.crud.config.ts "$@"

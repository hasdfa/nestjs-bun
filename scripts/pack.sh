#!/usr/bin/env bash
# Builds the npm package with locked dependencies only.
set -euo pipefail

output=${1:?Usage: pack.sh package.tgz}
mkdir -p "$(dirname "$output")"
output=$(realpath "$(dirname "$output")")/$(basename "$output")
bun_bin=$(realpath "$(command -v "${BUN:-bun}")")
cd "${BASH_SOURCE[0]%/*}/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$bun_bin" run build --outDir "$work/dist"
cp package.json LICENSE README.md MIGRATION.md OPERATIONS.md DATA.md ROUTING.md RPC.md MIGRATING-FROM-NODE.md "$work"
cd "$work"
"$bun_bin" pm pack --filename "$output" --quiet

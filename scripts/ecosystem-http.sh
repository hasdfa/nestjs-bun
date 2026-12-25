#!/usr/bin/env bash
set -euo pipefail

version=${1:?Usage: ecosystem-http.sh <nest-version> [suite names...]}
shift
cd "${BASH_SOURCE[0]%/*}/.."
# Keep the fixture outside the checkout so missing imports cannot fall back to another Nest version.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/src" "$work/test/ecosystem"
cp -R src/http src/internal "$work/src"
cp bunfig.toml "$work"
cp test/helpers.ts test/setup.ts "$work/test"
cp -R test/ecosystem/http "$work/test/ecosystem"
cp test/ecosystem/http/tsconfig.json "$work/tsconfig.json"
cd "$work"
bun -e '
  const { nest11, ...pkg } = await Bun.file("test/ecosystem/http/package.json").json();
  const version = process.argv[1];
  Object.assign(pkg.dependencies, version.startsWith("11.") ? nest11 : {},
    { "@nestjs/common": version, "@nestjs/core": version });
  await Bun.write("package.json", JSON.stringify(pkg, null, 2));
' "$version"
rm test/ecosystem/http/{package,tsconfig}.json
bun install
# Like the root project, the suites are typechecked against Nest 12 only.
[[ $version == 11.* ]] || bun run tsc --noEmit
(( $# )) || set -- swagger passport session compression throttler pino graphql zod stacked
failed=()
# The suites have no .test suffix, so the root `bun test` never discovers them.
# Each gets its own process because nestjs-pino keeps one logger per process.
for suite; do
  bun test "./test/ecosystem/http/$suite.ts" || failed+=("$suite")
done
if (( ${#failed[@]} )); then
  printf 'Failed on Nest %s: %s\n' "$version" "${failed[*]}" >&2
  exit 1
fi

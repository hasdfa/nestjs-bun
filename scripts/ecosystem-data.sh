#!/usr/bin/env bash
set -euo pipefail

version=${1:?Usage: ecosystem-data.sh <nest-version> [suite names...]}
shift
: "${PLATFORM_BUN_TEST_POSTGRES:?Run scripts/services.sh up and load .tmp/.service-env}"
: "${PLATFORM_BUN_TEST_REDIS:?Run scripts/services.sh up and load .tmp/.service-env}"
export DO_NOT_TRACK=1 CHECKPOINT_DISABLE=1 PRISMA_DISABLE_TELEMETRY=1
cd "${BASH_SOURCE[0]%/*}/.."
# Keep the fixture outside the checkout so missing imports cannot fall back to another Nest version.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/src" "$work/test/ecosystem"
cp -R src/http src/internal src/redis src/sql "$work/src"
cp bunfig.toml "$work"
cp test/helpers.ts test/setup.ts "$work/test"
cp -R test/ecosystem/data "$work/test/ecosystem"
cp test/ecosystem/data/tsconfig.json "$work/tsconfig.json"
cd "$work"
bun -e '
  const { nest11, ...pkg } = await Bun.file("test/ecosystem/data/package.json").json();
  const version = process.argv[1];
  Object.assign(pkg.dependencies, version.startsWith("11.") ? nest11 : {},
    { "@nestjs/common": version, "@nestjs/core": version });
  await Bun.write("package.json", JSON.stringify(pkg, null, 2));
' "$version"
rm test/ecosystem/data/{package,tsconfig}.json
bun install
# Prisma 7 and 8 both name their command `prisma`, so version 7 runs by path.
bun node_modules/prisma7/build/index.js generate --schema test/ecosystem/data/prisma7/schema.prisma
(cd test/ecosystem/data/prisma8 && bun --bun prisma contract emit --no-interactive)
# Like the root project, the suites are typechecked against Nest 12 only.
[[ $version == 11.* ]] || bun run tsc --noEmit
(( $# )) || set -- terminus opentelemetry bullmq prisma7 prisma8 drizzle drizzle-features typeorm config schedule event-emitter cqrs cache-manager
failed=()
# The suites have no .test suffix, so the root `bun test` never discovers them.
# Each gets its own process because OpenTelemetry registers global state.
for suite; do
  flags=()
  [[ $suite != opentelemetry ]] || flags=(--preload ./test/ecosystem/data/telemetry.ts)
  bun test "${flags[@]}" "./test/ecosystem/data/$suite.ts" || failed+=("$suite")
done
if (( ${#failed[@]} )); then
  printf 'Failed on Nest %s: %s\n' "$version" "${failed[*]}" >&2
  exit 1
fi

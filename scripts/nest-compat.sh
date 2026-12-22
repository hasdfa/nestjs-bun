#!/usr/bin/env bash
set -euo pipefail

version=${1:?Usage: nest-compat.sh <nest-version> [test files...]}
shift
cd "${BASH_SOURCE[0]%/*}/.."
# Keep the fixture outside the checkout so missing imports cannot fall back to another Nest version.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cp -R src test bunfig.toml tsconfig.json README.md "$work"
(
  cd "$work"
  bun -e '
    const pkg = await Bun.file("test/compat/package.json").json();
    for (const name of Object.keys(pkg.devDependencies)) {
      if (name.startsWith("@nestjs/")) pkg.devDependencies[name] = process.argv[1];
    }
    await Bun.write("package.json", JSON.stringify(pkg, null, 2));
  ' "$version"
  bun install
  bun test "$@"
)

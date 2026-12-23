#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
cat > entry.ts <<'TS'
if (process.env.HTTP_BUILD !== 'excluded' && process.argv[2] === 'on') await import('./http');
TS
for package in nestjs-bun @hasdfa/nestjs-bun; do
  cat > http.ts <<TS
import { BunAdapter } from '$package';
import { inject } from '$package/testing';
console.log(new BunAdapter().getType(), typeof inject);
TS
  bun build entry.ts --target=bun --format=esm --external "$package" \
    --define 'process.env.HTTP_BUILD="excluded"' --minify-syntax --outfile=excluded.js
  if grep -q 'nestjs-bun' excluded.js; then
    echo 'Unexpected external import in HTTP-free bundle' >&2
    exit 1
  fi
  bun excluded.js on
done

#!/usr/bin/env bash
set -euo pipefail

for version; do
  printf '\nNest %s contract tests\n' "$version"
  "${BASH_SOURCE[0]%/*}/nest-compat.sh" "$version" \
    test/http/sse.test.ts test/http/raw-response.test.ts test/http/request.test.ts \
    test/microservices/redis-transport.test.ts
done

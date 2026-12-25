#!/usr/bin/env bash
set -euo pipefail

bun_bin=$(realpath "$(command -v "${BUN:-bun}")")

cd "${BASH_SOURCE[0]%/*}/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage="$work/package"
"$bun_bin" run build --outDir "$stage/dist"
cp package.json LICENSE README.md MIGRATION.md OPERATIONS.md DATA.md ROUTING.md RPC.md MIGRATING-FROM-NODE.md "$stage"
(
  cd "$stage"
  "$bun_bin" pm pack --destination "$work" --quiet
)
tarballs=("$work"/*.tgz)
tarball=${tarballs[0]}
locked_nest=$("$bun_bin" -p 'require("./package.json").devDependencies["@nestjs/core"]')
if (( $# == 0 )); then
  set -- 11.0.1 11.2.15 12.6.0 "$locked_nest" 12.7.6
fi

for version; do
  consumer="$work/nest-$version"
  cp -R test/compat/consumer "$consumer"
  (
    cd "$consumer"
    "$bun_bin" add --exact "$tarball" "@nestjs/common@$version" "@nestjs/core@$version"
    for peer in @nestjs/websockets @nestjs/microservices @nestjs/platform-socket.io @socket.io/bun-engine socket.io class-validator class-transformer; do
      if [[ -e "node_modules/$peer" ]]; then
        printf 'Unexpected optional peer: %s\n' "$peer" >&2
        exit 1
      fi
    done
    "$bun_bin" -e '
      for (const suffix of ["", "/multipart", "/sql", "/redis", "/cron", "/testing"]) {
        await import("nestjs-bun" + suffix);
      }
    '
    "$bun_bin" add --exact "@nestjs/websockets@$version" "@nestjs/microservices@$version"
    if "$bun_bin" -e "await import('nestjs-bun/socket.io');" > missing-peer.log 2>&1; then
      printf 'Socket.IO import succeeded without optional peers\n' >&2
      exit 1
    fi
    grep -Ei "(Cannot find (module|package)|ERR_MODULE_NOT_FOUND) ['\"](@nestjs/platform-socket\.io|socket\.io|@socket\.io/bun-engine)['\"]" missing-peer.log

    echo "Nest $version: CommonJS / NodeNext"
    "$bun_bin" node_modules/typescript/bin/tsc --module nodenext
    "$bun_bin" dist/main.js

    echo "Nest $version: CommonJS / node10"
    "$bun_bin" node_modules/typescript/bin/tsc --module commonjs --moduleResolution node10
    "$bun_bin" dist/main.js

    "$bun_bin" -e '
      const pkg = await Bun.file("package.json").json();
      pkg.type = "module";
      await Bun.write("package.json", JSON.stringify(pkg, null, 2));
    '
    echo "Nest $version: ESM / NodeNext and bundler"
    "$bun_bin" node_modules/typescript/bin/tsc --module nodenext
    "$bun_bin" dist/main.js
    "$bun_bin" node_modules/typescript/bin/tsc --module esnext --moduleResolution bundler --noEmit

    node node-guard.mjs

    echo "Nest $version: validation, also bundled"
    "$bun_bin" add --exact class-validator class-transformer
    cat > validation.ts <<'EOF'
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ValidationPipe } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsInt } from 'class-validator';
import { BunValidationPipe } from 'nestjs-bun/validation';
class Input { count!: number }
IsInt()(Input.prototype, 'count');
class Doubled { count!: number }
IsInt()(Doubled.prototype, 'count');
Transform(({ value }) => value * 2)(Doubled.prototype, 'count');
let original = 0;
const transform = ValidationPipe.prototype.transform;
ValidationPipe.prototype.transform = function (...args) { original++; return transform.apply(this, args); };
const pipe = new BunValidationPipe({ transform: true });
const input = await pipe.transform({ count: 1 }, { type: 'body', metatype: Input });
assert(input instanceof Input && original === 0);
await assert.rejects(pipe.transform({ count: 'x' }, { type: 'body', metatype: Input }));
assert.equal((await pipe.transform({ count: 1 }, { type: 'body', metatype: Doubled })).count, 2);
EOF
    "$bun_bin" validation.ts
    "$bun_bin" build validation.ts --target=bun --outfile=validation.bundle.js --external '@nestjs/microservices' --external '@nestjs/websockets' > /dev/null
    "$bun_bin" validation.bundle.js

    echo "Nest $version: optional Socket.IO peers"
    # Exercise separate Socket.IO copies when Nest pins a different release.
    socket_io=^4.8.0
    if [[ "$version" == 12.* ]]; then socket_io=4.8.0; fi
    "$bun_bin" add --exact "@nestjs/platform-socket.io@$version" "socket.io@$socket_io" @socket.io/bun-engine@0.1.2
    cat > src/socket-io.ts <<EOF
import type { INestApplication } from '@nestjs/common';
import { BunIoAdapter } from 'nestjs-bun/socket.io';
export function configure(app: INestApplication) {
  app.useWebSocketAdapter(new BunIoAdapter(app));
}
EOF
    "$bun_bin" node_modules/typescript/bin/tsc --module nodenext --noEmit
    "$bun_bin" -e '
      import assert from "node:assert/strict";
      const { BunIoAdapter } = await import("nestjs-bun/socket.io");
      assert.equal(typeof BunIoAdapter, "function");
    '
    node --input-type=module -e '
      import assert from "node:assert/strict";
      const { BunAdapter } = await import("nestjs-bun");
      const { BunIoAdapter } = await import("nestjs-bun/socket.io");
      const adapter = Object.create(BunAdapter.prototype);
      adapter.getHttpServer = () => ({});
      const io = new BunIoAdapter({ getHttpAdapter: () => adapter });
      assert.throws(() => io.createIOServer(0), /BunIoAdapter requires the Bun runtime/);
    '
  )
done

if [[ -n ${NPM_PACKAGE_DIR:-} ]]; then
  mkdir -p "$NPM_PACKAGE_DIR"
  cp "$tarball" "$NPM_PACKAGE_DIR/package.tgz"
fi

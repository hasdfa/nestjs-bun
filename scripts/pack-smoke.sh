#!/usr/bin/env bash
set -euo pipefail

bun_bin=$(realpath "$(command -v "${BUN:-bun}")")

cd "${BASH_SOURCE[0]%/*}/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
package=nestjs-bun
if [[ -n ${GITHUB_PACKAGE_DIR:-} ]]; then
  package=@hasdfa/nestjs-bun
fi
stage="$work/package"
"$bun_bin" run build --outDir "$stage/dist"
cp package.json LICENSE README.md MIGRATION.md OPERATIONS.md DATA.md ROUTING.md RPC.md "$stage"
(
  cd "$stage"
  "$bun_bin" -e '
    const pkg = await Bun.file("package.json").json();
    const name = process.argv[1];
    if (name === pkg.name) process.exit(0);
    pkg.name = name;
    pkg.publishConfig = { registry: "https://npm.pkg.github.com" };
    await Bun.write("package.json", JSON.stringify(pkg, null, 2));
  ' "$package"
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
    if [[ "$package" != nestjs-bun ]]; then
      sed -i "s|nestjs-bun|$package|g" src/*.ts node-guard.mjs
    fi
    "$bun_bin" add --exact "$tarball" "@nestjs/common@$version" "@nestjs/core@$version"
    for peer in @nestjs/websockets @nestjs/microservices @nestjs/platform-socket.io @socket.io/bun-engine socket.io; do
      if [[ -e "node_modules/$peer" ]]; then
        printf 'Unexpected optional peer: %s\n' "$peer" >&2
        exit 1
      fi
    done
    export PACKAGE_NAME="$package"
    "$bun_bin" -e '
      for (const suffix of ["", "/multipart", "/sql", "/redis", "/cron", "/testing"]) {
        await import(process.env.PACKAGE_NAME + suffix);
      }
    '
    "$bun_bin" add --exact "@nestjs/websockets@$version" "@nestjs/microservices@$version"
    if "$bun_bin" -e "await import('$package/socket.io');" > missing-peer.log 2>&1; then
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

    echo "Nest $version: optional Socket.IO peers"
    # Exercise separate Socket.IO copies when Nest pins a different release.
    socket_io=^4.8.0
    if [[ "$version" == 12.* ]]; then socket_io=4.8.0; fi
    "$bun_bin" add --exact "@nestjs/platform-socket.io@$version" "socket.io@$socket_io" @socket.io/bun-engine@0.1.2
    cat > src/socket-io.ts <<EOF
import type { INestApplication } from '@nestjs/common';
import { BunIoAdapter } from '$package/socket.io';
export function configure(app: INestApplication) {
  app.useWebSocketAdapter(new BunIoAdapter(app));
}
EOF
    "$bun_bin" node_modules/typescript/bin/tsc --module nodenext --noEmit
    "$bun_bin" -e '
      import assert from "node:assert/strict";
      const { BunIoAdapter } = await import(process.env.PACKAGE_NAME + "/socket.io");
      assert.equal(typeof BunIoAdapter, "function");
    '
    node --input-type=module -e '
      import assert from "node:assert/strict";
      const { BunAdapter } = await import(process.env.PACKAGE_NAME);
      const { BunIoAdapter } = await import(process.env.PACKAGE_NAME + "/socket.io");
      const adapter = Object.create(BunAdapter.prototype);
      adapter.getHttpServer = () => ({});
      const io = new BunIoAdapter({ getHttpAdapter: () => adapter });
      assert.throws(() => io.createIOServer(0), /BunIoAdapter requires the Bun runtime/);
    '
  )
done

output_dir=${GITHUB_PACKAGE_DIR:-${NPM_PACKAGE_DIR:-}}
if [[ -n "$output_dir" ]]; then
  mkdir -p "$output_dir"
  cp "$tarball" "$output_dir/package.tgz"
fi

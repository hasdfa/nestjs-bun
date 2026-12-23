#!/usr/bin/env bash
set -euo pipefail

tarball=$(realpath "${1:?Usage: http-consumer.sh package.tgz}")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "${BASH_SOURCE[0]%/*}/../test/compat/mixed-http.mjs" "$work"
cd "$work"
tar -xOf "$tarball" package/package.json > manifest.json
export PACKAGE_NAME=$(bun -p 'require("./manifest.json").name')
for version in 11.0.1 12.7.6; do
  for auto in true false; do
    mkdir "$version-$auto"
    (
      cd "$version-$auto"
      printf 'auto-install-peers=%s\nstrict-peer-dependencies=true\n' "$auto" > .npmrc
      bun -e '
        const version = process.argv[1];
        await Bun.write("package.json", JSON.stringify({ private: true, dependencies: {
          [process.env.PACKAGE_NAME]: "file:" + process.argv[2],
          "@nestjs/common": version, "@nestjs/core": version, "@types/bun": "1.4.5",
          "reflect-metadata": "0.2.2", rxjs: "7.8.2",
        }}));
      ' "$version" "$tarball"
      bunx pnpm@10.30.0 install --ignore-scripts
      bunx pnpm@10.30.0 install --ignore-scripts --frozen-lockfile
      if grep -Eq '(@nestjs/(websockets|microservices|platform-socket.io)|@socket.io/bun-engine|socket.io)@[0-9]' pnpm-lock.yaml; then
        echo "Unexpected optional peer installed with auto-install-peers=$auto" >&2
        exit 1
      fi
      bun -e '
        import assert from "node:assert/strict";
        const { BunAdapter } = await import(process.env.PACKAGE_NAME);
        const adapter = new BunAdapter();
        adapter.initHttpServer({});
        adapter.get("/", (_, res) => res.end("ok"));
        const server = adapter.listen(0, "127.0.0.1");
        try {
          assert.equal(await (await fetch(server.bun.url)).text(), "ok");
        } finally { await server.close(); }
      '
    )
  done
done

printf static > fixture.txt
echo '{"private":true}' > package.json
bun add --ignore-scripts --exact "$tarball" @nestjs/common@12.7.6 @nestjs/core@12.7.6 \
  reflect-metadata@0.2.2 rxjs@7.8.2 @hono/node-server@2.1.13 hono@4
bun mixed-http.mjs bun-first
bun mixed-http.mjs node-first

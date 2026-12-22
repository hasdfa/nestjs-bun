#!/usr/bin/env bash
set -euo pipefail

cd "${BASH_SOURCE[0]%/*}/.."
mkdir -p .tmp/nest-boundaries
bun - <<'JS'
const contracts = {
  core: {
    // legacy-route-converter.js is imported by src/http/router.ts; tar fails if a release drops it.
    files: ["router/router-response-controller.js", "router/sse-stream.js", "router/router-execution-context.js", "router/legacy-route-converter.js"],
    accesses: /\b(?:request|req|response|res|socket|destination|_destination|disconnectSource|source|closeSource|req\.socket|request\.socket|res\.raw|response\.raw)\??\.\??[A-Za-z_$]+/g,
  },
  microservices: {
    files: ["server/server.js", "client/client-proxy.js"],
    accesses: /\bthis\??\.\??[A-Za-z_$]+/g,
  },
};
const workflow = await Bun.file(".github/workflows/ci.yml").text();

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(url + " returned " + response.status);
  return response;
}

async function signature(name, contract, version, url) {
  const cache = Bun.file(".tmp/nest-boundaries/" + name + "-" + version);
  if (await cache.exists()) return cache.text();
  const tarball = await download(url);
  const tar = Bun.spawn(["tar", "-xzOf", "-", ...contract.files.map(file => "package/" + file)], {
    stdin: new Uint8Array(await tarball.arrayBuffer()),
    stdout: "pipe",
    stderr: "inherit",
  });
  const contents = await new Response(tar.stdout).text();
  if (await tar.exited) throw new Error("Cannot read " + url);
  const members = [...new Set((contents.match(contract.accesses) ?? []).map(access => access.replaceAll("?", "")))];
  if (!members.length) throw new Error("No contract accesses found in " + url);
  const result = members.sort().join("\n");
  await cache.write(result);
  return result;
}

await Promise.all(Object.entries(contracts).map(async ([name, contract]) => {
  const response = await download("https://registry.npmjs.org/@nestjs%2f" + name);
  const { versions } = await response.json();
  const releases = Object.keys(versions).filter(version => Bun.semver.satisfies(version, "^11.0.1 || ^12.6.0")).sort(Bun.semver.order);

  // Deep imports of Nest 12 resolve only through its "./*.js" export wildcard.
  if (name === "core") for (const version of releases) {
    if (versions[version].exports && !versions[version].exports["./*.js"]) {
      console.log("@nestjs/core " + version + " no longer exports ./*.js");
      process.exitCode = 1;
    }
  }

  let previous;
  let previousMajor;
  for (let index = 0; index < releases.length; index += 8) {
    const batch = releases.slice(index, index + 8);
    const signatures = await Promise.all(batch.map(version => signature(name, contract, version, versions[version].dist.tarball)));
    for (const [offset, version] of batch.entries()) {
      const current = signatures[offset];
      const major = version.split(".")[0];
      if (major === previousMajor && current !== previous) {
        const covered = new RegExp("\\b" + version.replaceAll(".", "\\.") + "\\b").test(workflow);
        console.log("@nestjs/" + name + " " + version + (covered ? "" : " is missing from CI"));
        if (!covered) process.exitCode = 1;
      }
      previous = current;
      previousMajor = major;
    }
  }
}));
JS

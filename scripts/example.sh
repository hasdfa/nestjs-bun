#!/usr/bin/env bash
# Tests examples/api from a packed copy of this checkout, against its own throwaway containers.
set -euo pipefail

cd "${BASH_SOURCE[0]%/*}/.."
project="nestjs-bun-example-$(openssl rand -hex 6)"
api="$project-api"
work=$(mktemp -d)
app="$work/app"

compose() { docker compose --project-name "$project" --file "$app/compose.yml" "$@"; }

# Every resource name starts with the random project name, except anonymous volumes, which go with their container.
leftovers() {
  docker container ls --all --quiet --filter "name=$project"
  docker network ls --quiet --filter "name=$project"
  docker volume ls --quiet --filter "name=$project"
  docker image ls --quiet "$project"
}

cleanup() {
  local status=$? attempt remaining=
  trap '' HUP INT TERM
  if [[ $status != 0 ]]; then docker logs --tail 50 "$api" 2>/dev/null || :; fi
  # Docker can finish creating something after an interrupted client has exited, so check again.
  for attempt in 1 2 3 4 5; do
    docker container ls --all --quiet --filter "name=$project" | xargs -r docker rm --force --volumes >/dev/null || :
    if [[ -f "$app/compose.yml" ]]; then compose down --volumes --timeout 0 >/dev/null 2>&1 || :; fi
    docker image rm --force "$project" >/dev/null 2>&1 || :
    sleep 0.5
    if remaining=$(leftovers) && [[ -z "$remaining" ]]; then break; fi
    remaining=${remaining:-unknown}
  done
  rm -rf "$work"
  if [[ -n "$remaining" ]]; then
    printf 'Could not remove everything named %s\n' "$project" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

echo '== Pack this checkout and install it into a copy of the example'
bun run build --outDir "$work/package/dist"
cp package.json LICENSE README.md MIGRATION.md OPERATIONS.md DATA.md ROUTING.md RPC.md MIGRATING-FROM-NODE.md "$work/package"
mkdir "$app"
(cd "$work/package" && bun pm pack --filename "$app/nestjs-bun.tgz" --quiet)
tar -C examples/api --exclude=./node_modules --exclude=./.env -cf - . | tar -C "$app" -xf -
(
  cd "$app"
  bun -e '
    const pkg = await Bun.file("package.json").json();
    pkg.dependencies["nestjs-bun"] = "./nestjs-bun.tgz";
    await Bun.write("package.json", JSON.stringify(pkg, null, 2));
  '
  bun install
  bun run typecheck
)

echo '== Build the image and start Postgres and Redis'
docker build --quiet --tag "$project" "$app"
# Port 0 makes Docker choose free ports.
export POSTGRES_PORT=0 REDIS_PORT=0
POSTGRES_PASSWORD=$(openssl rand -hex 18)
REDIS_PASSWORD=$(openssl rand -hex 18)
JWT_SECRET=$(openssl rand -hex 32)
export POSTGRES_PASSWORD REDIS_PASSWORD JWT_SECRET
compose --progress quiet up --detach --wait

export ALLOWED_ORIGINS=https://app.example.com
export DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@postgres:5432/postgres"
export REDIS_URL="redis://:$REDIS_PASSWORD@redis:6379"

echo '== Refuse to start without a secret'
if docker run --rm --name "$project-invalid" --env DATABASE_URL --env REDIS_URL --env ALLOWED_ORIGINS \
  "$project" > "$work/invalid.log" 2>&1; then
  echo 'The API started without JWT_SECRET' >&2
  exit 1
fi
grep -F 'Invalid environment: JWT_SECRET is missing' "$work/invalid.log" || { cat "$work/invalid.log"; exit 1; }

echo '== Apply the schema and start the API'
docker run --rm --name "$project-schema" --network "${project}_default" --env DATABASE_URL "$project" bun run db:apply
docker run --detach --name "$api" --network "${project}_default" --publish 127.0.0.1::3000 \
  --env DATABASE_URL --env REDIS_URL --env JWT_SECRET --env ALLOWED_ORIGINS "$project" >/dev/null
for ((attempt = 0; attempt < 120; attempt++)); do
  health=$(docker inspect --format '{{.State.Health.Status}}' "$api")
  if [[ $health == healthy ]]; then break; fi
  sleep 0.25
done
[[ $health == healthy ]] || { echo "The API container is $health" >&2; exit 1; }
[[ $(docker exec "$api" id -u) != 0 ]] || { echo 'The API runs as root' >&2; exit 1; }

echo '== Test over HTTP and WebSocket'
DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@$(compose port postgres 5432)/postgres" \
API_URL="http://$(docker port "$api" 3000/tcp)" API_CONTAINER="$api" REDIS_CONTAINER="$project-redis-1" \
  bun test --cwd "$app" --bail ./test/e2e.ts

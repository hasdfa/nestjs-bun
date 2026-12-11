#!/usr/bin/env bash
set -euo pipefail
umask 077

project=$(realpath "${BASH_SOURCE[0]%/*}/..")
state_dir=${PLATFORM_BUN_STATE_DIR:-"$project/.tmp"}
record="$state_dir/.services"
connection_env="$state_dir/.service-env"

down() {
  local id remaining failed=0
  if [[ -f "$record" ]]; then
    while IFS= read -r id; do
      if [[ ! "$id" =~ ^[0-9a-f]{64}$ ]]; then
        printf 'Invalid test container ID in %s\n' "$record" >&2
        failed=1
      elif ! docker rm -f "$id"; then
        if ! remaining=$(docker container ls -a --filter "id=$id" --format '{{.ID}}') || [[ -n "$remaining" ]]; then
          failed=1
        fi
      fi
    done < "$record"
  fi
  if [[ "$failed" == 0 ]]; then
    rm -f "$record" "$connection_env"
  fi
  return "$failed"
}

ready() {
  local attempt id="$1"
  shift
  for ((attempt=0; attempt<120; attempt++)); do
    if docker exec "$id" "$@" >/dev/null 2>&1; then return; fi
    sleep 0.25
  done
  printf 'Test service %s did not become ready\n' "$id" >&2
  return 1
}

up() {
  mkdir -p "$state_dir"
  if ! (set -o noclobber; : > "$record"); then
    printf 'Test container record already exists at %s\n' "$record" >&2
    return 1
  fi
  trap 'if [[ $? != 0 ]]; then down; fi' EXIT
  local suffix password redis_password pg redis pg_port redis_port
  suffix=$(openssl rand -hex 6)
  password=$(openssl rand -hex 18)
  redis_password=$(openssl rand -hex 18)
  pg=$(docker run -d --rm --name "platform-bun-$suffix-pg" \
    -e "POSTGRES_PASSWORD=$password" -p 127.0.0.1:0:5432 postgres:18)
  printf '%s\n' "$pg" >> "$record"
  redis=$(docker run -d --rm --name "platform-bun-$suffix-redis" \
    -e "REDISCLI_AUTH=$redis_password" -p 127.0.0.1:0:6379 redis:7-alpine redis-server --requirepass "$redis_password")
  printf '%s\n' "$redis" >> "$record"
  ready "$pg" pg_isready -h 127.0.0.1 -U postgres
  ready "$redis" redis-cli ping
  pg_port=$(docker port "$pg" 5432/tcp)
  redis_port=$(docker port "$redis" 6379/tcp)
  printf 'PLATFORM_BUN_TEST_POSTGRES=postgres://postgres:%s@%s/postgres\nPLATFORM_BUN_TEST_REDIS=redis://:%s@%s\n' \
    "$password" "$pg_port" "$redis_password" "$redis_port" > "$connection_env"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) printf 'Usage: %s up|down\n' "$0" >&2; exit 2 ;;
esac

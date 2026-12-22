#!/usr/bin/env bash
set -euo pipefail
umask 077

project=$(realpath "${BASH_SOURCE[0]%/*}/..")
state_dir=${PLATFORM_BUN_STATE_DIR:-"$project/.tmp"}
record="$state_dir/.services"
connection_env="$state_dir/.service-env"

down() {
  local id network remaining failed=0
  local -a networks=()
  if [[ -f "$record" ]]; then
    while IFS= read -r id; do
      if [[ "$id" =~ ^network:([0-9a-f]{64})$ ]]; then
        networks+=("${BASH_REMATCH[1]}")
      elif [[ ! "$id" =~ ^[0-9a-f]{64}$ ]]; then
        printf 'Invalid test container ID in %s\n' "$record" >&2
        failed=1
      elif ! docker rm -f -v "$id"; then
        if ! remaining=$(docker container ls -a --filter "id=$id" --format '{{.ID}}') || [[ -n "$remaining" ]]; then
          failed=1
        fi
      fi
    done < "$record"
    for network in "${networks[@]}"; do
      if ! docker network rm "$network"; then
        if ! remaining=$(docker network ls --filter "id=$network" --format '{{.ID}}') || [[ -n "$remaining" ]]; then
          failed=1
        fi
      fi
    done
  fi
  if [[ "$failed" == 0 ]]; then
    rm -f "$record" "$connection_env"
  fi
  return "$failed"
}

record_resource() (
  # Finish recording the ID even if the caller is interrupted during creation.
  trap '' HUP INT TERM
  local kind="$1" id
  shift
  id=$(docker "$@") || exit "$?"
  printf '%s%s\n' "$kind" "$id" >> "$record"
  printf '%s\n' "$id"
)

launch() {
  local id
  id=$(record_resource '' create --rm "$@") || return
  docker start "$id" >/dev/null || return
  printf '%s\n' "$id"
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

sentinel_fixture() {
  local suffix="$1" network master replica sentinel master_ip sentinel_ip data_password sentinel_password attempt
  data_password=$(openssl rand -hex 18)
  sentinel_password=$(openssl rand -hex 18)
  network=$(record_resource network: network create "platform-bun-$suffix")

  master=$(launch --name "platform-bun-$suffix-master" --network "$network" \
    -e "REDISCLI_AUTH=$data_password" redis:7-alpine redis-server --requirepass "$data_password" --masterauth "$data_password")
  ready "$master" redis-cli -e ping
  master_ip=$(container_ip "$master")
  replica=$(launch --name "platform-bun-$suffix-replica" --network "$network" \
    -e "REDISCLI_AUTH=$data_password" redis:7-alpine redis-server --requirepass "$data_password" \
    --masterauth "$data_password" --replicaof "$master_ip" 6379)
  ready "$replica" redis-cli -e ping

  sentinel=$(launch --name "platform-bun-$suffix-sentinel" --network "$network" \
    -e "REDISCLI_AUTH=$sentinel_password" redis:7-alpine sh -ec '
      printf "%s\n" "$@" > /data/sentinel.conf
      chown redis:redis /data/sentinel.conf
      exec docker-entrypoint.sh redis-server /data/sentinel.conf --sentinel
    ' sh "port 26379" "requirepass $sentinel_password" "sentinel monitor mymaster $master_ip 6379 1" \
    "sentinel auth-pass mymaster $data_password" "sentinel down-after-milliseconds mymaster 2000" \
    "sentinel failover-timeout mymaster 10000")
  ready "$sentinel" redis-cli -e -p 26379 ping
  sentinel_ip=$(container_ip "$sentinel")
  for ((attempt=0; attempt<120; attempt++)); do
    if docker exec "$sentinel" redis-cli --raw -p 26379 SENTINEL REPLICAS mymaster |
      awk '$0 == "master-link-status" { getline; if ($0 == "ok") ready = 1 } END { exit !ready }'; then
      printf 'PLATFORM_BUN_TEST_SENTINEL=redis://:%s@%s:26379\nPLATFORM_BUN_TEST_SENTINEL_DATA=redis://:%s@master\nPLATFORM_BUN_TEST_SENTINEL_NAME=mymaster\n' \
        "$sentinel_password" "$sentinel_ip" "$data_password" >> "$connection_env"
      return
    fi
    sleep 0.25
  done
  printf 'Test Sentinel did not discover a synchronized replica\n' >&2
  return 1
}

container_ip() {
  docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"
}

up() {
  mkdir -p "$state_dir"
  if ! (set -o noclobber; : > "$record"); then
    printf 'Test container record already exists at %s\n' "$record" >&2
    return 1
  fi
  trap 'status=$?; trap "" HUP INT TERM; if [[ $status != 0 ]]; then down || :; fi; exit "$status"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  local suffix password redis_password pg redis pg_port redis_port
  suffix=$(openssl rand -hex 6)
  password=$(openssl rand -hex 18)
  redis_password=$(openssl rand -hex 18)
  pg=$(launch --name "platform-bun-$suffix-pg" \
    -e "POSTGRES_PASSWORD=$password" -p 127.0.0.1:0:5432 postgres:18)
  redis=$(launch --name "platform-bun-$suffix-redis" \
    -e "REDISCLI_AUTH=$redis_password" -p 127.0.0.1:0:6379 redis:7-alpine redis-server --requirepass "$redis_password")
  ready "$pg" pg_isready -h 127.0.0.1 -U postgres
  ready "$redis" redis-cli ping
  pg_port=$(docker port "$pg" 5432/tcp)
  redis_port=$(docker port "$redis" 6379/tcp)
  printf 'PLATFORM_BUN_TEST_POSTGRES=postgres://postgres:%s@%s/postgres\nPLATFORM_BUN_TEST_REDIS=redis://:%s@%s\n' \
    "$password" "$pg_port" "$redis_password" "$redis_port" > "$connection_env"
  if [[ $(uname -s) == Linux ]]; then sentinel_fixture "$suffix"; fi
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) printf 'Usage: %s up|down\n' "$0" >&2; exit 2 ;;
esac

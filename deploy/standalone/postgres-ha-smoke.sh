#!/usr/bin/env bash
# Disposable CI-only physical replication and failover test. No real secrets.
set -euo pipefail
[[ "${CI:-}" == true ]] || { echo "CI-only synthetic failover test"; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
prefix="igl-pg-ha-$$"
primary="$prefix-primary"
standby="$prefix-standby"
tmp="$(mktemp -d)"
cleanup(){ docker rm -f -v "$primary" "$standby" >/dev/null 2>&1 || true; docker network rm "$prefix" >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT
docker network create "$prefix" >/dev/null
# Trust is confined to a disposable isolated CI network; published ports loopback only.
docker run -d --name "$primary" --network "$prefix" -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine -c wal_level=replica -c max_wal_senders=5 >/dev/null
wait_db(){ for _ in $(seq 1 60); do if docker exec "$1" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; then return 0; fi; sleep 1; done; docker logs "$1"; return 1; }
wait_db "$primary"
# Explicit replication-only trust rule on this throwaway Docker network.
docker exec -u postgres "$primary" sh -c 'printf "\nhost replication postgres all trust\n" >> "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"'
docker run -d --name "$standby" --network "$prefix" -p 127.0.0.1::5432 --user postgres --entrypoint sh -e PRIMARY="$primary" postgres:17-alpine -ec '
  mkdir -p "$PGDATA"; chmod 700 "$PGDATA"
  pg_basebackup -h "$PRIMARY" -U postgres -D "$PGDATA" -X stream -R
  printf "\nprimary_conninfo = '\''host=%s user=postgres application_name=igl_standby'\''\n" "$PRIMARY" >> "$PGDATA/postgresql.auto.conf"
  exec postgres -D "$PGDATA" -c listen_addresses="*"
' >/dev/null
wait_db "$standby"
docker exec "$primary" psql -U postgres -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET synchronous_standby_names='igl_standby'"
docker exec "$primary" psql -U postgres -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET synchronous_commit='remote_apply'"
docker exec "$primary" psql -U postgres -v ON_ERROR_STOP=1 -c "SELECT pg_reload_conf()"
ready=0
for _ in $(seq 1 60); do
  if [[ "$(docker exec "$primary" psql -U postgres -Atc "SELECT count(*) FROM pg_stat_replication WHERE application_name='igl_standby' AND state='streaming' AND sync_state='sync'")" == 1 ]]; then ready=1; break; fi
  sleep 1
done
[[ "$ready" == 1 ]] || { docker logs "$standby"; exit 1; }
port(){ docker port "$1" 5432/tcp | sed 's/.*://'; }
export IGL_TEST_POSTGRES_URL="postgresql://postgres@127.0.0.1:$(port "$primary")/postgres"
export IGL_TEST_POSTGRES_STANDBY_PORT="$(port "$standby")"
export IGL_TEST_FAILOVER_SCRIPT="$tmp/promote.sh"
# Stop/fence the original primary before promotion. Not an automatic HA controller.
printf '#!/bin/bash\nset -euo pipefail\ndocker stop %q\ndocker exec -u postgres %q pg_ctl -D /var/lib/postgresql/data -w promote\n' "$primary" "$standby" > "$IGL_TEST_FAILOVER_SCRIPT"
docker exec "$primary" psql -U postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE igl_commercial_test"
IGL_COMMERCIAL_TEST_POSTGRES_URL="postgresql://postgres@127.0.0.1:$(port "$primary")/igl_commercial_test" node --test gateway/commercial.test.mjs
docker exec "$primary" psql -U postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE igl_store_test"
IGL_STORE_TEST_POSTGRES_URL="postgresql://postgres@127.0.0.1:$(port "$primary")/igl_store_test" node --test gateway/storefront.test.mjs
node --test gateway/runtime.test.mjs

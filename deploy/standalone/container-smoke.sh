#!/usr/bin/env bash
# CI-only isolated production-profile Compose smoke. Never point this at an
# existing deployment; its unique project volume is destroyed on completion.
set -euo pipefail
[[ "${CI:-}" == true ]] || { echo "CI-only isolated smoke test"; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
export IGL_RUNTIME_IMAGE=igl-standalone:ci
export IGL_HOST_PORT=18801
export IGL_BOOTSTRAP_SECRET_FILE="$tmp/bootstrap-token"
export IGL_SIGNING_KEY_SECRET_FILE="$tmp/signing-key.pem"
export IGL_CONNECTOR_SECRETS_FILE="$tmp/connector-secrets.env"
export IGL_SMOKE_ORIGIN="http://127.0.0.1:$IGL_HOST_PORT"
export IGL_SMOKE_BOOTSTRAP="$(openssl rand -hex 32)"
export IGL_SMOKE_STATE="$tmp/state.json"
project="igl-smoke-$(date +%s)-$$"
compose=(docker compose -p "$project" -f "$root/deploy/standalone/compose.yml")
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans || true
  # Secret files belong to the non-root service UID, never the image.
  sudo rm -rf "$tmp"
}
trap cleanup EXIT
umask 077
printf '%s' "$IGL_SMOKE_BOOTSTRAP" > "$IGL_BOOTSTRAP_SECRET_FILE"
openssl genpkey -algorithm ED25519 -out "$IGL_SIGNING_KEY_SECRET_FILE"
touch "$IGL_CONNECTOR_SECRETS_FILE"
sudo chown 1000:1000 "$IGL_BOOTSTRAP_SECRET_FILE" "$IGL_SIGNING_KEY_SECRET_FILE"
"${compose[@]}" config --quiet
"${compose[@]}" up --no-build -d
ready(){
  for _ in $(seq 1 60); do
    if curl --fail --silent "$IGL_SMOKE_ORIGIN/v1/runtime/ready" >/dev/null; then return 0; fi
    sleep 1
  done
  "${compose[@]}" logs --tail=30
  return 1
}
ready
node "$root/deploy/standalone/container-smoke.mjs" initial
"${compose[@]}" restart igl
ready
node "$root/deploy/standalone/container-smoke.mjs" restarted
echo "Production-profile Compose start, bootstrap, tenant persistence, signer persistence and restart passed."

# Exercise actual commercial-mode overlay against the existing persistent volume.
export IGL_LICENSE_ISSUER_ID=ci-commercial-issuer
export IGL_LICENSE_ISSUER_KEY_FILE="$tmp/commercial-issuer.pem"
export IGL_DEPLOYMENT_ID=ci-private-deployment
openssl genpkey -algorithm ED25519 -out "$IGL_LICENSE_ISSUER_KEY_FILE"
sudo chown 1000:1000 "$IGL_LICENSE_ISSUER_KEY_FILE"
# Validate that the customer overlay parses and that managed mode starts.
docker compose -p "$project" -f "$root/deploy/standalone/compose.yml" -f "$root/deploy/standalone/compose.commercial-private.yml" config --quiet
compose+=(-f "$root/deploy/standalone/compose.commercial-managed.yml")
"${compose[@]}" config --quiet
"${compose[@]}" up --no-build -d --force-recreate
ready
node "$root/deploy/standalone/container-smoke.mjs" commercial

#!/usr/bin/env bash
# Smoke test for the zero-key compose stack: starts it with a plain `docker compose up -d`, waits
# for the long-running services to be healthy and for the one-shot seed to exit 0, reads the key
# from the seed logs, and checks /readyz, /v1/models and a non-stream chat to mock/mock-small.
# The key is never printed; logs dumped on failure have every gk_ token redacted.
#
# Env (all optional):
#   GK_SMOKE_PROJECT   compose project name (default gk-smoke); torn down with `down -v` at exit
#   GK_SMOKE_ENV_FILE  passed as --env-file so compose does not read the repo's .env
#   GK_SMOKE_KEEP=1    leave the stack running
#   GK_SMOKE_TIMEOUT   seconds to wait for health / seed (default 180)
#   GK_GATEWAY_PORT / GK_POSTGRES_PORT / GK_REDIS_PORT  host ports (compose defaults otherwise)
set -euo pipefail

cd "$(dirname "$0")/.."

project="${GK_SMOKE_PROJECT:-gk-smoke}"
timeout_s="${GK_SMOKE_TIMEOUT:-180}"
compose=(docker compose -p "$project")
if [[ -n "${GK_SMOKE_ENV_FILE:-}" ]]; then
  compose+=(--env-file "$GK_SMOKE_ENV_FILE")
fi

redact() { sed -E 's/gk_[A-Za-z0-9_-]+/gk_REDACTED/g'; }

cleanup() {
  status=$?
  if [[ $status -ne 0 ]]; then
    echo "::group::compose logs (redacted)"
    "${compose[@]}" logs --no-color --tail 200 2>&1 | redact || true
    echo "::endgroup::"
  fi
  if [[ "${GK_SMOKE_KEEP:-0}" != "1" ]]; then
    "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

container_of() { "${compose[@]}" ps -aq "$1"; }

wait_healthy() {
  local service="$1" deadline=$((SECONDS + timeout_s)) id state=""
  while ((SECONDS < deadline)); do
    id=$(container_of "$service")
    if [[ -n "$id" ]]; then
      state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id")
    fi
    if [[ "$state" == "healthy" ]]; then
      echo "ok   ${service}: healthy"
      return 0
    fi
    sleep 2
  done
  echo "FAIL ${service}: not healthy within ${timeout_s}s (last state: ${state:-none})" >&2
  return 1
}

wait_seed() {
  local deadline=$((SECONDS + timeout_s)) id state code
  while ((SECONDS < deadline)); do
    id=$(container_of seed)
    if [[ -n "$id" ]]; then
      state=$(docker inspect -f '{{.State.Status}}' "$id")
      if [[ "$state" == "exited" ]]; then
        code=$(docker inspect -f '{{.State.ExitCode}}' "$id")
        if [[ "$code" != "0" ]]; then
          echo "FAIL seed: exited with ${code}" >&2
          return 1
        fi
        echo "ok   seed: exited 0"
        return 0
      fi
    fi
    sleep 2
  done
  echo "FAIL seed: did not exit within ${timeout_s}s" >&2
  return 1
}

"${compose[@]}" build
"${compose[@]}" up -d
for service in postgres redis mock-provider gateway; do
  wait_healthy "$service"
done
wait_seed

addr=$("${compose[@]}" port gateway 8080 | head -n 1)
if [[ "$addr" != 127.0.0.1:* ]]; then
  echo "FAIL gateway is published on '${addr}', expected 127.0.0.1:<port>" >&2
  exit 1
fi
base="http://${addr}"

key=$("${compose[@]}" logs --no-log-prefix --no-color seed | grep -oE 'gk_[A-Za-z0-9_-]+' | head -n 1 || true)
if [[ -z "$key" ]]; then
  echo "no API key found in the seed logs" >&2
  exit 1
fi
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  echo "::add-mask::${key}"
fi

expect_200() {
  local name="$1"
  shift
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$@")
  if [[ "$code" != "200" ]]; then
    echo "FAIL ${name}: HTTP ${code}" >&2
    exit 1
  fi
  echo "ok   ${name}: 200"
}

expect_200 "GET /readyz" "${base}/readyz"
expect_200 "GET /v1/models" -H "Authorization: Bearer ${key}" "${base}/v1/models"
expect_200 "POST /v1/chat/completions" \
  -H "Authorization: Bearer ${key}" -H 'Content-Type: application/json' \
  -d '{"model":"mock/mock-small","messages":[{"role":"user","content":"ping"}]}' \
  "${base}/v1/chat/completions"
echo "compose smoke test passed"

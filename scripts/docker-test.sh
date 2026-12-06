#!/usr/bin/env bash
# Docker イメージをビルドして起動し、health・spec・diff・check の API と安全境界を確かめる。
# 使い方: scripts/docker-test.sh [イメージ名]   （SIGIL_REV 等の build-arg は環境変数 DOCKER_BUILD_ARGS で渡せる）
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="${1:-sigil-atelier-desk:test}"
NAME="atelier-docker-test-$$"
TMP="$(mktemp -d)"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() { echo "NG: $*" >&2; docker logs "$NAME" >&2 || true; exit 1; }
ok() { echo "OK: $*"; }

# shellcheck disable=SC2086
docker build ${DOCKER_BUILD_ARGS:-} -t "$IMAGE" .

# 試験用ワークスペース（v1 / v2 のスナップショットと、型エラーのモジュール）
mkdir -p "$TMP/ws/v1" "$TMP/ws/v2"
write_mod() { # <dir> <module 名> <戻り値の式>
  cat > "$1/$2.sigil" <<SIG
module $2
  targets server
  trust none

fn f(a: Int) -> Int
  intent "試験用"
  requires a >= 0
  ensures none
  effects none
{
  return $3;
}
SIG
}
write_mod "$TMP/ws/v1" demo 'a + 1'
write_mod "$TMP/ws/v2" demo 'a + 2'
# モジュール名はルートからのパスで決まる。ルート直下の demo / bad は仕様表示と検査用、v1 / v2 は仕様差分用（各スナップショットがルート）
write_mod "$TMP/ws" demo 'a + 1'
write_mod "$TMP/ws" bad 'true'
echo secret > "$TMP/secret.txt"
chmod -R a+rX "$TMP"

docker run -d --name "$NAME" -p 127.0.0.1:0:8080 -v "$TMP/ws:/workspace:ro" "$IMAGE" >/dev/null
PORT="$(docker port "$NAME" 8080/tcp | head -1 | sed 's/.*://')"
BASE="http://127.0.0.1:$PORT"

for _ in $(seq 1 50); do
  curl -fsS "$BASE/api/health" >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fsS "$BASE/api/health" | grep -q '"status":"ok"' || fail "health が応答しない"
ok "health"

[ "$(docker exec "$NAME" id -u)" != "0" ] || fail "root で動いている"
ok "非 root で動作"

curl -fsS "$BASE/api/spec?workspace=ws-0&path=demo.sigil" | grep -q '"items"' || fail "spec"
ok "spec API（実機 sigil）"

curl -fsS "$BASE/api/spec-diff?workspace=ws-0&a=v1&b=v2" | grep -q '"modified_modules"' || fail "spec-diff"
ok "spec-diff API"

OKJSON="$(curl -fsS "$BASE/api/check-run?workspace=ws-0&path=demo.sigil")"
echo "$OKJSON" | grep -q '"kind":"TypeCheck","status":"Passed"' || fail "check 成功: $OKJSON"
echo "$OKJSON" | grep -q '"kind":"ContractVerification","status":"Unverified"' || fail "契約は未検証のはず: $OKJSON"
ok "check API 成功（型検査成功・契約は未検証）"

BADJSON="$(curl -fsS "$BASE/api/check-run?workspace=ws-0&path=bad.sigil")"
echo "$BADJSON" | grep -q '"kind":"TypeCheck","status":"Failed"' || fail "check 失敗: $BADJSON"
ok "check API 失敗"

code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
[ "$(code -X POST "$BASE/api/check-run?workspace=ws-0&path=demo.sigil")" = 405 ] || fail "POST が拒否されない"
[ "$(code "$BASE/api/check-run?workspace=ws-0&path=..%2Fsecret.txt")" = 403 ] || fail "範囲外パスが拒否されない"
[ "$(code "$BASE/api/spec?workspace=ws-0&path=%2Fetc%2Fpasswd")" = 403 ] || fail "絶対パスが拒否されない"
ok "安全境界（POST 405・範囲外 403）"

# 読み取り専用マウント: コンテナ内から許可ワークスペースへ書けない
if docker exec "$NAME" sh -c 'touch /workspace/x' 2>/dev/null; then fail "ワークスペースへ書き込めてしまう"; fi
ok "ワークスペースは読み取り専用"
echo "docker-test: all checks passed"

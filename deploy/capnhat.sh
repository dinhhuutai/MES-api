#!/usr/bin/env bash
# Lấy code mới của 2 repo + build lại + khởi động lại MES. Chạy:  cd /opt/mes/backend/deploy && ./capnhat.sh
# Lần đầu (chưa có code mới) chỉ build:  ./capnhat.sh --khong-pull
set -euo pipefail
cd "$(dirname "$0")"
GOC=/opt/mes

if [ "${1:-}" != "--khong-pull" ]; then
  echo "== Lấy code mới =="
  git -C "$GOC/backend" pull --ff-only
  git -C "$GOC/frontend" pull --ff-only
fi

export GIT_COMMIT
GIT_COMMIT=$(git -C "$GOC/backend" rev-parse --short=7 HEAD)
echo "== Build (backend $GIT_COMMIT · frontend $(git -C "$GOC/frontend" rev-parse --short=7 HEAD)) =="
docker compose build api web

echo "== Khởi động lại =="
docker compose up -d db api web
# nginx chỉ tra địa chỉ container `api` lúc khởi động; api vừa thay container có thể đổi địa chỉ ⇒ nạp lại, không thì 502.
sleep 2; docker compose exec -T web nginx -s reload 2>/dev/null || true
# Cloudflare Tunnel chỉ chạy khi đã điền TUNNEL_TOKEN.
if grep -qE '^TUNNEL_TOKEN=.+' .env 2>/dev/null; then docker compose --profile tunnel up -d cloudflared; fi

echo "== Chờ backend lên =="
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1/api/health >/dev/null 2>&1; then
    curl -fsS http://127.0.0.1/api/health; echo
    echo "OK — commit phải là $GIT_COMMIT"
    # Dọn image cũ + bộ nhớ đệm build quá 7 ngày (ổ máy ảo chỉ 60 GB).
    docker image prune -f >/dev/null
    docker builder prune -f --filter until=168h >/dev/null
    exit 0
  fi
  sleep 2
done
echo "!! Backend chưa lên sau 60 giây — xem log:  docker compose logs --tail=100 api"
exit 1

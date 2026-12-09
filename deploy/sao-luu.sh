#!/usr/bin/env bash
# SAO LƯU DB `THLA` hằng ngày ra deploy/sao-luu/THLA_<ngày giờ>.dump, giữ 14 bản mới nhất.
# Có gắn thư mục chia sẻ của SV-BACKUP ở /mnt/sv-backup (HUONG-DAN-DOCKER.md mục 7.3) ⇒ chép thêm 1 bản ra đó, giữ 60 bản
#   (máy ảo hỏng vẫn còn bản sao lưu ngoài).
# Hẹn giờ (crontab -e):   0 2 * * *  /opt/mes/backend/deploy/sao-luu.sh >> /opt/mes/backend/deploy/sao-luu/sao-luu.log 2>&1
set -euo pipefail
cd "$(dirname "$0")"
TEN="THLA_$(date +%Y%m%d_%H%M).dump"
docker compose exec -T db pg_dump -U postgres -d THLA -Fc -f "/sao-luu/$TEN"
echo "$(date '+%F %T') đã sao lưu $TEN ($(du -h "sao-luu/$TEN" | cut -f1))"
ls -1t sao-luu/THLA_*.dump | tail -n +15 | xargs -r rm -f

NGOAI=/mnt/sv-backup
if mountpoint -q "$NGOAI"; then
  cp "sao-luu/$TEN" "$NGOAI/" && echo "$(date '+%F %T') đã chép ra $NGOAI"
  ls -1t "$NGOAI"/THLA_*.dump | tail -n +61 | xargs -r rm -f
else
  echo "$(date '+%F %T') !! CHƯA gắn $NGOAI — bản sao lưu chỉ nằm trong máy ảo"
fi

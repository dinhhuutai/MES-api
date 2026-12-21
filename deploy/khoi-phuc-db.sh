#!/usr/bin/env bash
# NẠP FILE DUMP VÀO DB `THLA` TRONG CONTAINER db (XÓA SẠCH DB `THLA` HIỆN CÓ TRÊN MÁY ẢO rồi nạp lại).
#   ./khoi-phuc-db.sh thu  sao-luu/THLA_vps.dump   — giai đoạn thử: nạp xong TẮT HẾT công tắc API ERP
#   ./khoi-phuc-db.sh that sao-luu/THLA_vps.dump   — ngày chuyển: giữ nguyên công tắc như VPS
# Chỉ đụng DB trong máy ảo này, KHÔNG đụng VPS.
set -euo pipefail
cd "$(dirname "$0")"

CHE_DO="${1:-}"; FILE="${2:-}"
if [[ "$CHE_DO" != "thu" && "$CHE_DO" != "that" ]] || [ ! -f "$FILE" ]; then
  echo "Cách dùng: $0 thu|that sao-luu/<file>.dump"; exit 1
fi
TEN=$(basename "$FILE")
# File rỗng / hỏng (vd pg_dump sai mật khẩu) ⇒ dừng TRƯỚC khi xóa DB.
docker compose exec -T db pg_restore -l "/sao-luu/$TEN" </dev/null >/dev/null 2>&1 || { echo "File $TEN rỗng hoặc hỏng — dừng, chưa đụng DB."; exit 1; }

read -r -p "Sẽ XÓA DB THLA trên máy ảo này và nạp lại từ $TEN (chế độ $CHE_DO). Gõ CO để tiếp tục: " XN
[ "$XN" = "CO" ] || { echo "Đã hủy."; exit 1; }
read -r -s -p "Mật khẩu cho user mes_app (backend dùng — ghi lại vào backend.env): " MK; echo
[ -n "$MK" ] || { echo "Mật khẩu trống."; exit 1; }

PSQL=(docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1)

echo "== Dừng backend =="
docker compose stop api || true

echo "== Tạo lại DB THLA =="
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS \"THLA\" WITH (FORCE);"
"${PSQL[@]}" -d postgres -c "CREATE DATABASE \"THLA\";"

echo "== Nạp dữ liệu (vài phút) =="
# --no-owner --no-acl: KHÔNG mang user / quyền của VPS sang (VPS có user lạ — xem hướng dẫn mục 0).
docker compose exec -T db pg_restore -U postgres -d THLA --no-owner --no-acl -j 4 "/sao-luu/$TEN" || \
  echo "(pg_restore báo vài cảnh báo — xem kỹ dòng ERROR phía trên nếu có)"

echo "== User mes_app cho backend =="
"${PSQL[@]}" -d THLA <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mes_app') THEN CREATE ROLE mes_app LOGIN; END IF;
END \$\$;
ALTER ROLE mes_app WITH LOGIN PASSWORD '${MK//\'/\'\'}';
GRANT CONNECT, TEMP ON DATABASE "THLA" TO mes_app;
GRANT USAGE ON SCHEMA public TO mes_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mes_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO mes_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO mes_app;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mes_app;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO mes_app;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO mes_app;
-- Migration cũ có câu GRANT cho claude_agent_mes ⇒ phải có user này (NOLOGIN: chưa ai đăng nhập được bằng nó).
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'claude_agent_mes') THEN CREATE ROLE claude_agent_mes NOLOGIN; END IF;
END \$\$;
GRANT CONNECT ON DATABASE "THLA" TO claude_agent_mes;
GRANT USAGE ON SCHEMA public TO claude_agent_mes;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO claude_agent_mes;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO claude_agent_mes;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO claude_agent_mes;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO claude_agent_mes;
SQL

if [ "$CHE_DO" = "thu" ]; then
  echo "== Chế độ THỬ: tắt hết công tắc API ERP =="
  "${PSQL[@]}" -d THLA -c "UPDATE cai_dat_api SET bat = false, ghi_chu = 'Tắt khi chạy thử trên máy ảo';"
fi

echo "== Cập nhật thống kê (pg_restore không làm, thiếu thì câu truy vấn chạy chậm) =="
"${PSQL[@]}" -d THLA -c "VACUUM ANALYZE;"

echo "== Kiểm nhanh =="
"${PSQL[@]}" -d THLA -c "SELECT (SELECT count(*) FROM phan_in) phan_in, (SELECT count(*) FROM tem) tem, (SELECT max(created_date) FROM tem) tem_moi_nhat, pg_size_pretty(pg_database_size('THLA')) kich_thuoc;"

echo "== Khởi động backend =="
docker compose up -d --no-build api 2>/dev/null || echo "(Chưa build backend — chạy ./capnhat.sh --khong-pull)"
echo "Xong. Nhớ: PGPASSWORD trong backend.env = mật khẩu vừa nhập."

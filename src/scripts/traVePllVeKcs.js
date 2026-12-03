'use strict';

// ═════════════════════════════════════════════════════════════════════════════
// ĐƯA TEM "OQC TRẢ VỀ" ĐANG Ở PHÂN LOẠI LỖI (cờ 'OQC_PLL', 02–03/12/2026) VỀ LẠI MÀN KCS — luật ở
//   `modules/quality/traVePllVeKcs.js`.
// Chạy TRÊN MÁY CHỦ (thư mục backend — ERP nằm mạng nội bộ, máy dev không gửi được Sh6), SAU khi đã deploy BE bản OQC trả về ⇒ KCS:
//   node src/scripts/traVePllVeKcs.js            ⇒ ĐẾM THỬ (chỉ đọc, không gửi ERP)
//   node src/scripts/traVePllVeKcs.js --chay     ⇒ chạy thật + gửi lại Sh6 từng lượt KCS còn sống (cùng IDMES)
//   --nguoi=<tên đăng nhập> = người ghi vết (mặc định admin). Chạy lại an toàn: tem đã chuyển hết cờ 'OQC_PLL' ⇒ không còn là ứng viên.
// ⚠ Chạy NGAY sau deploy: từ bản này 'OQC_PLL' còn được sinh khi KCS kiểm lại ra hư — chạy muộn thì các cờ mới đó (không có vết
//   `OQC_TRA_VE_PLL` / `CHUYEN_TRA_VE_KCS_PLL`) bị bỏ qua `KHONG_RO_SO_TRA_VE` (đúng — chúng KHÔNG được chuyển), chỉ ồn bảng kết quả.
// Hoàn tác: vết `audit_log` `tem` · `CHUYEN_TRA_VE_PLL_KCS` (`gia_tri_cu` = số cũ của tem + từng lượt + id cờ 'OQC_PLL').
// ═════════════════════════════════════════════════════════════════════════════

require('dotenv').config();
const { query, pool } = require('../config/db');
const { chayHet } = require('../modules/quality/traVePllVeKcs');

const args = process.argv.slice(2);
const CHAY = args.includes('--chay');
const NGUOI = (args.find((a) => a.startsWith('--nguoi=')) || '--nguoi=admin').slice('--nguoi='.length);

(async () => {
  const { rows: [{ db }] } = await query('SELECT current_database() AS db');
  const { rows: [nd] } = await query('SELECT id FROM nguoi_dung WHERE ten_dang_nhap = $1', [NGUOI]);
  if (!nd) throw new Error(`Không có tài khoản ${NGUOI}`);
  console.log(`DB ${db} · ${CHAY ? 'CHẠY THẬT' : 'ĐẾM THỬ (thêm --chay để chạy thật)'} · người ${NGUOI}`);
  const kq = await chayHet({ chayThat: CHAY, actorId: nd.id });
  console.table(kq.map((r) => ({ ma_tem: r.ma_tem, so: r.so, so_luot: r.so_luot, bo_qua: r.bo_qua || '', erp: r.erp.join(' · ') })));
  const lam = kq.filter((r) => !r.bo_qua);
  console.log(`${CHAY ? 'Đã đưa' : 'Sẽ đưa'} ${lam.length}/${kq.length} tem · ${lam.reduce((s, r) => s + r.so, 0)} pcs từ Phân loại lỗi về lại KCS`);
  await pool.end().catch(() => {});
  process.exit(0);
})().catch(async (e) => {
  console.error(e);
  await pool.end().catch(() => {});
  process.exit(1);
});

'use strict';

// ═════════════════════════════════════════════════════════════════════════════
// CHUYỂN TEM "OQC TRẢ VỀ KCS" (LUỒNG CŨ, trước bản 557eaad 02/12/2026) SANG PHÂN LOẠI LỖI — luật ở
//   `modules/quality/chuyenTraVeKcsPll.js`.
// Chạy TRÊN MÁY CHỦ (thư mục backend — ERP nằm mạng nội bộ, máy dev không gửi được Sh6):
//   node src/scripts/chuyenTraVeKcsSangPll.js            ⇒ ĐẾM THỬ (chỉ đọc, không gửi ERP)
//   node src/scripts/chuyenTraVeKcsSangPll.js --chay     ⇒ chạy thật + gửi lại Sh6 từng lượt KCS (cùng IDMES)
//   --nguoi=<tên đăng nhập> = người ghi vết (mặc định admin). Chạy lại an toàn: tem đã chuyển hết cờ 'OQC' ⇒ không còn là ứng viên.
// Hoàn tác: vết `audit_log` `tem` · `CHUYEN_TRA_VE_KCS_PLL` (`gia_tri_cu` = số cũ của tem + từng lượt + id cờ 'OQC').
// ═════════════════════════════════════════════════════════════════════════════

// ⛔ NGỪNG DÙNG từ 03/12/2026: người dùng đổi lại — OQC trả về ⇒ về KCS kiểm lại. Chạy lại sẽ đẩy tem vừa bị trả về KCS (cờ 'OQC'
//   mới) sang Phân loại lỗi — SAI luồng. Muốn làm điều ngược lại: `src/scripts/traVePllVeKcs.js`.
if (!process.argv.includes('--toi-biet-da-ngung')) {
  console.error('Script này đã NGỪNG DÙNG (03/12/2026) — OQC trả về nay về KCS. Xem src/scripts/traVePllVeKcs.js.');
  process.exit(1);
}

require('dotenv').config();
const { query, pool } = require('../config/db');
const { chayHet } = require('../modules/quality/chuyenTraVeKcsPll');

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
  console.log(`${CHAY ? 'Đã chuyển' : 'Sẽ chuyển'} ${lam.length}/${kq.length} tem · ${lam.reduce((s, r) => s + r.so, 0)} pcs sang Phân loại lỗi`);
  await pool.end().catch(() => {});
  process.exit(0);
})().catch(async (e) => {
  console.error(e);
  await pool.end().catch(() => {});
  process.exit(1);
});

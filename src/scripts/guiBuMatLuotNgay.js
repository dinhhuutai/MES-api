'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI BÙ CÁC LƯỢT "MẤT LƯỢT" TRONG 1 NGÀY — 11/12/2026.
//   Ca thật 11/12 13:26–13:28 (ERP chậm + khởi động lại BE lúc deploy): 4 lượt NHẬN SỬA (tem 152608091330 · 478 · 499 · 502)
//   và 2 lượt OQC (tem 172608075820 · 821) KHÔNG có dòng Lịch sử API nào (cả thành công lẫn lỗi) — lượt gửi ngầm chết / lỗi
//   trước khi ghi lịch sử ⇒ hàng đợi tự gửi lại không thấy, nút "Gửi lại ERP" không có dòng để bấm.
//   Script quét các lượt TRONG NGÀY chưa có dòng Lịch sử API nào rồi gửi lại ĐÚNG đường gửi thường của từng kênh (cấp IDMES
//   mới, ghi dòng Lịch sử API — từ đó hàng đợi / nút Gửi lại lo tiếp nếu ERP còn lỗi):
//     · NHẬN SỬA (JH0) `nhanSuaErp.guiNhanSua` · OQC (QO6) `oqcErp.guiOqc` · KCS (Sh6) `kiemPhamErp.guiLaiTheoLuot`
//     · SỬA ĐẠT (SK6) `suaDatErp.guiSuaDat` — mỗi hàm tự chặn lượt hủy / không qua giao / API tắt / đã gửi.
//   SF0 (in tem) mất lượt KHÔNG gửi ở đây (phải giữ IDMES đã cấp lúc in) ⇒ chỉ liệt kê, dùng `guiBuSf0MatLuot.js`.
//
// CÁCH CHẠY (thư mục backend, trên MÁY CHỦ):
//     node src/scripts/guiBuMatLuotNgay.js                  ⇒ CHẠY THỬ hôm nay: chỉ đọc DB, liệt kê — không gọi ERP.
//     node src/scripts/guiBuMatLuotNgay.js --ngay=2026-12-11
//     … thêm --chay  ⇒ gửi thật (tuần tự).
//     … thêm --kenh=NHAN_SUA,OQC  ⇒ chỉ các kênh đó (NHAN_SUA · OQC · KCS · SUA).
// ⚠ In PGHOST / PGDATABASE ở đầu — `.env` backend có thể trỏ PRODUCTION.
// ⚠ Gửi với IDMES MỚI: chỉ chạy khi ERP CHƯA có các lượt này (kiểm bên ERP trước) — nếu ERP đã nhận mà MES mất dòng lịch sử
//   thì gửi lại sẽ thành 2 phiếu.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const { query, pool } = require('../config/db');
const nhanSuaErp = require('../modules/quality/nhanSuaErp');
const oqcErp = require('../modules/quality/oqcErp');
const kiemPhamErp = require('../modules/quality/kiemPhamErp');
const suaDatErp = require('../modules/quality/suaDatErp');

const args = process.argv.slice(2);
const CHAY = args.includes('--chay');
const arg = (k) => (args.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const homNayVn = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const NGAY = arg('ngay') || homNayVn();
const KENH_CHON = arg('kenh') ? arg('kenh').toUpperCase().split(',').map((s) => s.trim()) : null;

// Khung ngày theo giờ VN.
const KHUNG = "created_date >= ($1::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AND created_date < (($1::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')";
const chuaCoLog = (bang, maApi, cot = 'x.id') => `NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = '${bang}' AND a.id_ban_ghi = ${cot}::text AND a.hanh_dong LIKE '${maApi}%')`;

const KENH = [
  {
    k: 'NHAN_SUA', ten: 'Nhận sửa (JH0)',
    sql: `SELECT x.id, t.ma_tem, x.so_luong AS sl, x.created_date FROM nhan_sua x JOIN tem t ON t.id = x.tem_id
      WHERE ${KHUNG.replace(/created_date/g, 'x.created_date')} AND x.loai = 'NHAN' AND NOT x.da_huy AND x.so_luong > 0
        AND ${chuaCoLog('nhan_sua', 'ERP_GUI_NHAN_SUA')} ORDER BY x.created_date`,
    gui: (r) => nhanSuaErp.guiNhanSua(r.id, null),
  },
  {
    k: 'OQC', ten: 'OQC (QO6)',
    sql: `SELECT x.id, t.ma_tem, x.sl_qua_giao AS sl, x.created_date FROM oqc x JOIN tem t ON t.id = x.tem_id
      WHERE ${KHUNG.replace(/created_date/g, 'x.created_date')} AND COALESCE(x.sl_qua_giao, 0) > 0
        AND ${chuaCoLog('oqc', 'ERP_GUI_OQC')} ORDER BY x.created_date`,
    gui: (r) => oqcErp.guiOqc(r.id, null),
  },
  {
    k: 'KCS', ten: 'KCS (Sh6)',
    sql: `SELECT x.id, t.ma_tem, x.so_luong_kiem AS sl, x.created_date FROM kcs x JOIN tem t ON t.id = x.tem_id
      WHERE ${KHUNG.replace(/created_date/g, 'x.created_date')} AND ${chuaCoLog('kcs', 'ERP_')} ORDER BY x.created_date`,
    gui: (r) => kiemPhamErp.guiLaiTheoLuot(r.id, null),
  },
  {
    k: 'SUA', ten: 'Sửa đạt (SK6)',
    sql: `SELECT x.id, t.ma_tem, NULL::int AS sl, x.created_date FROM sua x JOIN tem t ON t.id = x.tem_id
      WHERE ${KHUNG.replace(/created_date/g, 'x.created_date')} AND ${chuaCoLog('sua', 'ERP_')} ORDER BY x.created_date`,
    gui: (r) => suaDatErp.guiSuaDat(r.id, null),
  },
];

const gioVn = (d) => new Date(new Date(d).getTime() + 7 * 3600e3).toISOString().slice(11, 19);

(async () => {
  console.log(`DB: ${process.env.PGHOST} / ${process.env.PGDATABASE} · ngày ${NGAY} · ${CHAY ? 'GỬI THẬT' : 'CHẠY THỬ'}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(NGAY)) { console.log('Sai --ngay (YYYY-MM-DD)'); await pool.end(); return; }
  let tong = 0;
  for (const kenh of KENH.filter((x) => !KENH_CHON || KENH_CHON.includes(x.k))) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await query(kenh.sql.replace(/\s+/g, ' '), [NGAY]);
    console.log(`\n■ ${kenh.ten}: ${rows.length} lượt chưa có dòng Lịch sử API`);
    for (const r of rows) {
      tong += 1;
      const nhan = `  • ${gioVn(r.created_date)} tem ${r.ma_tem}${r.sl != null ? ` SL ${r.sl}` : ''} (lượt ${r.id})`;
      if (!CHAY) { console.log(nhan); continue; }
      try {
        const kq = await kenh.gui(r); // eslint-disable-line no-await-in-loop
        const kqChu = kq && kq.ok && !kq.bo_qua ? `✓ đã gửi${kq.id_mes ? ` IDMES ${kq.id_mes}` : ''}`
          : kq && kq.bo_qua ? `– bỏ qua (${kq.ly_do})` : `✗ lỗi: ${(kq && kq.error) || 'không rõ'} — đã ghi dòng lỗi nếu ERP được gọi, hàng đợi sẽ tự gửi lại`;
        console.log(`${nhan} ⇒ ${kqChu}`);
      } catch (e) {
        console.log(`${nhan} ⇒ ✗ ${e.message}`);
      }
    }
  }
  // SF0 mất lượt: chỉ báo (cần IDMES đã cấp lúc in).
  const { rows: sf0 } = await query(`SELECT t.ma_tem, t.created_date FROM tem t WHERE ${KHUNG.replace(/created_date/g, 't.created_date')}
    AND t.trang_thai <> 'HUY' AND t.ma_tem LIKE '15%' AND ${chuaCoLog('tem', 'ERP_GHI_IN_TEM', 't.id')} ORDER BY t.created_date`.replace(/\s+/g, ' '), [NGAY]);
  console.log(`\n■ In tem (SF0): ${sf0.length} tem 15 chưa có dòng Lịch sử API${sf0.length ? ' — KHÔNG gửi ở đây, dùng guiBuSf0MatLuot.js (cần IDMES lúc in):' : ''}`);
  sf0.forEach((t) => console.log(`  • ${gioVn(t.created_date)} tem ${t.ma_tem}`));
  console.log(`\nTổng ${tong} lượt${CHAY ? '' : ' — chạy thử, thêm --chay để gửi'}`);
  await pool.end();
})();

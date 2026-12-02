'use strict';

// ═════════════════════════════════════════════════════════════════════════════
// GỬI BÙ SK6 CHO LƯỢT SỬA "CHỈ CÓ HỦY" (đạt 0) CHƯA TỪNG GỬI — 02/12/2026
//   Người dùng: "những tem đạt 0 hủy hết vẫn chưa gửi sk6 á, dù có đạt 0 vẫn gửi". Luật gửi SK6 cho lượt chỉ hủy (nhãn 16,
//   Soluong 0, Soluongloi = SL hủy — `quality/suaDatErp.js guiSuaDat`) có trong code từ 30/11 nhưng máy chủ lúc đó còn chạy bản
//   cũ ⇒ các lượt ghi trước khi bản mới thật sự chạy KHÔNG có lần gửi nào (cả dòng lỗi cũng không) ⇒ hàng đợi tự gửi lại không
//   nhặt được (nó chỉ gửi lại lượt LỖI). Đo prod 02/12: 36 lượt (16/11 → 30/11).
//
// Gửi QUA API (`suaDatErp.guiSuaDat` — cùng đường lượt mới) ⇒ có dòng Lịch sử API, sau này hủy xác nhận Sửa vẫn báo ERP hủy được.
//   Ngày CT / ngày ca / giờ = MỐC xác nhận lượt sửa (không phải hôm nay). Người gửi ghi ở Lịch sử = người đã xác nhận lượt sửa.
// Chọn lượt: `sua` chưa hủy xác nhận · đạt 0 · hủy > 0 · không phải lượt script hệ thống ('[HỆ THỐNG…') · chưa có dòng SK6
//   THÀNH CÔNG (lượt từng lỗi thì hàng đợi tự gửi lại đã lo — vẫn gửi ở đây nếu chưa thành công).
//
// CÁCH CHẠY (thư mục backend, TRÊN MÁY CHỦ — ERP ở mạng nội bộ):
//   node src/scripts/guiBuSk6SuaHuy.js                         ⇒ ĐẾM THỬ (chỉ đọc, không gửi)
//   node src/scripts/guiBuSk6SuaHuy.js --chay                  ⇒ gửi thật, tuần tự từng lượt
//   --tem=62608087295,152608086582   ⇒ chỉ các tem này (nhãn 16 · tem 15 · 11 số thiếu số 1 đầu đều được)
//   Chạy lại an toàn: lượt đã gửi thành công bị bỏ qua.
// ═════════════════════════════════════════════════════════════════════════════

require('dotenv').config();
const { query, pool } = require('../config/db');
const suaDatErp = require('../modules/quality/suaDatErp');

const args = process.argv.slice(2);
const CHAY = args.includes('--chay');
const temArg = (args.find((a) => a.startsWith('--tem=')) || '').slice('--tem='.length);
// Quy mọi dạng mã về 10 số cuối (bỏ tiền tố công đoạn 15/16/17): 12 số ⇒ bỏ 2 số đầu · 11 số (mất số 1 đầu) ⇒ bỏ 1 số đầu.
const duoi = (x) => {
  const s = String(x || '').replace(/\D/g, '');
  if (s.length === 12) return s.slice(2);
  if (s.length === 11) return s.slice(1);
  return s.length === 10 ? s : null;
};
const DS_DUOI = temArg ? temArg.split(',').map(duoi).filter(Boolean) : [];

(async () => {
  const { rows: [{ db }] } = await query('SELECT current_database() AS db');
  console.log(`DB ${db} · ${CHAY ? 'GỬI THẬT' : 'ĐẾM THỬ (thêm --chay để gửi)'}${DS_DUOI.length ? ` · ${DS_DUOI.length} tem chỉ định` : ' · mọi tem'}`);
  const { rows } = await query(
    `SELECT s.id, s.tem_id, t.ma_tem, s.so_luong_sua_huy AS huy, s.created_by,
            to_char(s.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM HH24:MI') AS luc,
            EXISTS (SELECT 1 FROM audit_log l WHERE l.ten_bang = 'sua' AND l.id_ban_ghi = s.id::text
                      AND l.hanh_dong = 'ERP_GUI_SUA_DAT_LOI') AS tung_loi
       FROM sua s JOIN tem t ON t.id = s.tem_id
      WHERE COALESCE(s.so_luong_sua_dat, 0) = 0 AND COALESCE(s.so_luong_sua_huy, 0) > 0
        AND COALESCE(s.ghi_chu, '') NOT LIKE '[HỆ THỐNG%'
        AND NOT EXISTS (SELECT 1 FROM audit_log h WHERE h.ten_bang = 'sua' AND h.id_ban_ghi = s.id::text AND h.hanh_dong = 'HUY_XAC_NHAN')
        AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'sua' AND a.id_ban_ghi = s.id::text AND a.hanh_dong = 'ERP_GUI_SUA_DAT')
        AND ($1::text[] = '{}' OR right(t.ma_tem, 10) = ANY($1::text[]))
      ORDER BY s.created_date`.replace(/\s+/g, ' '), [DS_DUOI]);
  const { rows: [ad] } = await query("SELECT id FROM nguoi_dung WHERE ten_dang_nhap = 'admin'");
  const kq = [];
  for (const r of rows) {
    const dong = { ma_tem: r.ma_tem, nhan_16: `16${String(r.ma_tem).slice(2)}`, huy: r.huy, luc_sua: r.luc, tung_loi: r.tung_loi, ket_qua: '' };
    if (CHAY) {
      // eslint-disable-next-line no-await-in-loop
      const x = await suaDatErp.guiSuaDat(r.id, r.created_by || (ad && ad.id)).catch((e) => ({ ok: false, error: e.message }));
      dong.ket_qua = x.ok ? `OK ${x.id_mes || ''}${x.bo_qua ? ` (${x.ly_do})` : ''}` : `${x.bo_qua ? 'BỎ QUA' : 'LỖI'} ${x.ly_do || x.error || ''}`;
    }
    kq.push(dong);
  }
  console.table(kq);
  if (DS_DUOI.length) {
    const thay = new Set(rows.map((r) => String(r.ma_tem).slice(2)));
    const thieu = DS_DUOI.filter((d) => !thay.has(d));
    if (thieu.length) console.log(`Không có lượt chỉ-hủy chưa gửi cho ${thieu.length} mã: ${thieu.join(', ')} (đã gửi rồi / không phải lượt chỉ hủy / tem không có trong MES)`);
  }
  console.log(`${CHAY ? 'Đã xử lý' : 'Sẽ gửi'} ${kq.length} lượt${CHAY ? ` · thành công ${kq.filter((d) => d.ket_qua.startsWith('OK')).length}` : ''}`);
  await pool.end().catch(() => {});
  process.exit(0);
})().catch(async (e) => {
  console.error(e);
  await pool.end().catch(() => {});
  process.exit(1);
});

'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// SINH SCRIPT SQL SERVER GHI SK6 (proc `MES_spr_MES2SK6`) cho LƯỢT SỬA CHỈ CÓ HỦY (đạt 0) — 30/11/2026.
//   Người dùng chốt: lượt sửa hủy hết vẫn gửi SK6 — mã = NHÃN 16 (cả @pBarcodeSua16 lẫn @pBarcodeSua17, không có tem 17),
//   @pSoluong = 0, @pSoluongloi = SL sửa hủy của lượt. Từ bản này MES tự gửi (`quality/suaDatErp.js dungThanSk6`); script
//   này ghi bù các lượt xảy ra TRƯỚC khi deploy (MES chưa từng gửi).
//   Thân = ĐÚNG thân MES sẽ gửi qua API: ngày CT / ngày ca / từ giờ / đến giờ = MỐC xác nhận lượt sửa · ca trưởng / chuyền
//   trưởng / thợ in = phiếu IN TEM SF0 của tem.
//
// IDMES: lượt đã có dòng SK6 thành công ở Lịch sử API ⇒ dùng lại. Chưa ⇒ `YMMDD` NGÀY SỬA + (8000 + thứ tự lượt trong mọi lượt
//   sửa cùng ngày) — dãy 8xxx bộ đếm MES (`erp_idmes_counter`, tối đa từng có ~1.230/ngày) không cấp tới, khác dãy 9xxx của
//   script JH0; chạy lại file ra CÙNG số. Script chặn khi bộ đếm của ngày đó ≥ 8000.
// ⚠ Ghi thẳng bên ERP ⇒ MES KHÔNG có dòng Lịch sử API cho các lượt này: hủy xác nhận lượt sửa ở MES sau này sẽ KHÔNG tự báo
//   ERP hủy. Sau khi deploy bản mới, lượt sửa hủy MỚI tự gửi qua API (có Lịch sử) — không cần script.
// ⚠ CHỈ ĐỌC DB MES (SELECT) — không ghi gì, không gọi ERP. In `current_database()` ra đầu tiên.
//
// CÁCH CHẠY (thư mục backend):
//     node src/scripts/taoSqlServerSk6SuaHuy.js                       ← 3 tem người dùng gửi 30/11/2026
//     node src/scripts/taoSqlServerSk6SuaHuy.js --tem=62608086503,152608087118   ← tem 15 / nhãn 16 / 10 số cuối đều được
//   ⇒ file ở `database/scripts/sqlserver/` — mở bằng SSMS trên DB ERP, đọc đầu file, đặt @chay_that = 1 rồi F5.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { query, pool } = require('../config/db');
const { tChuoi, tSo, tNgay, khoiExec, cuoiFile } = require('./taoSqlServerGuiLai');
const { dungThanGui } = require('../utils/erpGhiInTem');
const suaDatErp = require('../modules/quality/suaDatErp');

const MAC_DINH = ['62608086503', '62608087118', '62608087120'];
const thamTem = (process.argv.find((a) => a.startsWith('--tem=')) || '').slice(6);
const DS = (thamTem ? thamTem.split(/[,;\s]+/) : MAC_DINH).map((s) => s.trim()).filter(Boolean);
const RA = path.resolve(__dirname, '../../../database/scripts/sqlserver');
const rong = (v) => (v == null || String(v) === '' ? null : v);

// Tham số SK6 — y hệt router `docs/erp-router/gui-erp-sua-dat.js` (chuỗi rỗng ⇒ NULL như `|| null`).
const thamSoSk6 = (b) => [
  ['pIDMES', tSo(b.IDMES)], ['pNgayct', tNgay(b.Ngayct)], ['pNgayca', tChuoi(rong(b.Ngayca))],
  ['pTugio', tNgay(b.Tugio)], ['pDengio', tNgay(b.Dengio)],
  ['pChuyentruong', tChuoi(rong(b.Chuyentruong))], ['pCatruong', tChuoi(rong(b.Catruong))],
  ['pdsthoin', tChuoi(rong(b.dsthoin))], ['pToin', tChuoi(rong(b.Toin))], ['pbanin', tChuoi(rong(b.banin))],
  ['pIDDotNhanvai', tChuoi(rong(b.IDDotNhanvai))], ['pDDHID', tChuoi(rong(b.DDHID))], ['pDDHsubID', tSo(b.DDHsubID)],
  ['pBarcodeSua16', tChuoi(rong(b.BarcodeSua16))], ['pBarcodeSua17', tChuoi(rong(b.BarcodeSua17))],
  ['pinbosung', tSo(b.inbosung)], ['pLenhbosung', tChuoi(rong(b.Lenhbosung))],
  ['pSoluong', tSo(b.Soluong)], ['pSoluongloi', tSo(b.Soluongloi)], ['pSOLUONGTHIEU', tSo(b.SOLUONGTHIEU)],
  ['pGCMauvai', tChuoi(rong(b.GCMauvai))],
];

async function main() {
  const { rows: db } = await query('SELECT current_database() AS d, inet_server_addr()::text AS h');
  console.log(`[sql-server] Đọc DB ${db[0].d} @ ${db[0].h || 'local'} (chỉ SELECT) · ${DS.length} mã tem`);
  const duoi = [...new Set(DS.map((m) => m.replace(/\D/g, '').slice(-10)).filter((m) => m.length === 10))];
  // Lượt sửa của tem gốc khớp 10 số cuối · thứ tự trong ngày sửa (mọi lượt sửa cùng ngày) · đã hủy xác nhận? · IDMES SK6 đã gửi.
  const { rows } = await query(`
    WITH ngay AS (
      SELECT s.id, s.tem_id, s.so_luong_sua_dat, s.so_luong_sua_huy, s.created_date,
             (s.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS ngay,
             row_number() OVER (PARTITION BY (s.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                                ORDER BY s.created_date, s.id) AS stt
        FROM sua s)
    SELECT x.id, x.tem_id, x.so_luong_sua_dat AS dat, x.so_luong_sua_huy AS huy, t.ma_tem, x.stt,
           to_char(x.ngay, 'YMMDD') AS ymd,
           to_char(x.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY/MM/DD HH24:MI:SS') AS moc,
           (SELECT c.so_thu_tu FROM erp_idmes_counter c WHERE c.ngay = x.ngay) AS dem_ngay,
           EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'sua' AND a.hanh_dong = 'HUY_XAC_NHAN'
                    AND a.id_ban_ghi = x.id::text) AS da_huy,
           (SELECT a.gia_tri_moi->>'id_mes' FROM audit_log a WHERE a.ten_bang = 'sua' AND a.id_ban_ghi = x.id::text
               AND a.hanh_dong = 'ERP_GUI_SUA_DAT' ORDER BY a.thoi_gian DESC LIMIT 1) AS id_mes_api
      FROM ngay x JOIN tem t ON t.id = x.tem_id
     WHERE t.tem_goc_id IS NULL AND right(t.ma_tem, 10) = ANY($1::text[])
     ORDER BY t.ma_tem, x.created_date`.replace(/\s+/g, ' '), [duoi]);

  const boQua = []; const khoi = [];
  const thay = new Set(rows.map((r) => r.ma_tem.slice(-10)));
  duoi.filter((d) => !thay.has(d)).forEach((d) => boQua.push(`…${d} — không có lượt sửa nào`));
  for (const r of rows) {
    if (r.da_huy) { boQua.push(`${r.ma_tem} — lượt sửa lúc ${r.moc} đã HỦY xác nhận`); continue; }
    if (Number(r.dat) > 0) { boQua.push(`${r.ma_tem} — lượt sửa lúc ${r.moc} có sửa đạt ${r.dat} (đi SK6 thường theo tem 17)`); continue; }
    if (!(Number(r.huy) > 0)) { boQua.push(`${r.ma_tem} — lượt sửa lúc ${r.moc} không có SL hủy`); continue; }
    const stt = 8000 + Number(r.stt);
    if (Number(r.dem_ngay) >= 8000 || stt > 8999) throw new Error(`Ngày ${r.ymd}: bộ đếm IDMES ${r.dem_ngay} / thứ tự ${stt} chạm dãy 8xxx — dừng`);
    const idMes = r.id_mes_api ? Number(r.id_mes_api) : Number(`${r.ymd}${stt}`);
    // eslint-disable-next-line no-await-in-loop
    const t = await suaDatErp.dungThanSk6({ temConId: r.tem_id, moc: r.moc, dat: 0, huy: Number(r.huy), idMes, temGocChiHuy: true });
    if (!t.payload) { boQua.push(`${r.ma_tem} — ${t.chua_co_ma ? 'tem chưa có mã ERP' : 'không đọc được dữ liệu tem'}`); continue; }
    // eslint-disable-next-line no-await-in-loop
    const b = await dungThanGui(t.payload, suaDatErp.MA_API);
    khoi.push(`-- ${b.BarcodeSua16} (tem ${r.ma_tem}) · lượt sửa ${r.moc} · đạt ${b.Soluong} · hủy ${b.Soluongloi} · ngày ca ${b.Ngayca}`
      + ` · chuyền ${b.banin || '—'} · CT ${b.Catruong || '—'} · CTr ${b.Chuyentruong || '—'} · thợ ${b.dsthoin || '—'}`
      + `${r.id_mes_api ? ' · IDMES đã gửi qua API' : ''}\n`
      + khoiExec('MES_spr_MES2SK6', `${b.BarcodeSua16} (IDMES ${b.IDMES})`, thamSoSk6(b)));
  }
  const tong = khoi.length;
  const bq = boQua.length ? boQua.map((x) => `--   · ${x}`).join('\n') : '--   (không có)';
  const noiDung = `-- =============================================================================
-- GHI SK6 CHO LƯỢT SỬA CHỈ CÓ HỦY (MES_spr_MES2SK6) — ${tong} lượt của ${thay.size} tem
-- Sinh lúc ${new Date().toISOString()} từ DB MES bằng backend/src/scripts/taoSqlServerSk6SuaHuy.js — CHẠY TRÊN DB ERP (SQL Server).
-- -----------------------------------------------------------------------------
-- Mỗi khối = 1 EXEC dbo.MES_spr_MES2SK6 với đúng thân MES gửi qua API: @pBarcodeSua16 = @pBarcodeSua17 = NHÃN 16 (lượt chỉ hủy,
--   không có tem 17) · @pSoluong = 0 · @pSoluongloi = SL sửa hủy · ngày CT / ngày ca / từ giờ / đến giờ = lúc xác nhận sửa ·
--   chuyền (@pbanin) · tổ (@pToin) · ca trưởng · chuyền trưởng · thợ in (mã số nhân viên) = theo phiếu IN TEM SF0 của tem.
-- IDMES = YMMDD ngày sửa + 8xxx (dãy MES không cấp) — chạy lại file ra CÙNG IDMES; proc SK6 xóa phiếu cùng Soctcu rồi tạo
--   lại ⇒ chạy 2 lần không đẻ phiếu mới.
-- Ghi thẳng bên ERP ⇒ MES không có dòng Lịch sử API cho các lượt này (hủy xác nhận lượt sửa ở MES sẽ không tự báo ERP hủy).
--
-- CÁCH CHẠY (SSMS, đúng DB ERP):
--   1. Để nguyên @chay_that = 0 → F5: chỉ ĐẾM (bảng kết quả cuối: se_chay = ${tong}).
--   2. Đổi @chay_that = 1 → F5: chạy thật. Tab Messages liệt kê dòng lỗi / cảnh báo; bảng cuối: ok · canh_bao · loi.
--   Dòng lỗi không làm dừng file (mỗi EXEC bọc TRY/CATCH). Gửi tab Messages cho bên MES nếu loi > 0.
--
-- BỎ QUA:
${bq}
-- =============================================================================
SET NOCOUNT ON;
DECLARE @chay_that bit = 0;   -- ← ĐỔI THÀNH 1 ĐỂ CHẠY THẬT
DECLARE @rv int, @ok int = 0, @canh_bao int = 0, @loi int = 0, @dem int = 0;
`;
  fs.mkdirSync(RA, { recursive: true });
  const f = path.join(RA, `sk6_sua_huy_${new Date(Date.now() + 7 * 3600e3).toISOString().slice(5, 10).replace('-', '')}.sql`);
  fs.writeFileSync(f, `﻿${noiDung}${khoi.join('\n')}${cuoiFile(tong)}`, 'utf8'); // BOM ⇒ SSMS đọc đúng tiếng Việt
  console.log(`[sql-server] ✓ ${tong} EXEC · bỏ qua ${boQua.length} ⇒ ${f}`);
}

main()
  .catch((e) => { console.error(`[sql-server] ✗ ${e.message}`); process.exitCode = 1; })
  .finally(() => pool.end().catch(() => {}));

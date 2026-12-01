'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// SINH SCRIPT SQL SERVER GHI BÙ PHIẾU OQC QO6 (proc `MES_spr_MES2QO6`) cho các lượt OQC GỬI ERP BỊ LỖI — 01/12/2026.
//   Ca thật 01/12/2026: proc QO6 bên ERP lỗi "Invalid object name 'SX_PhieukiemhangCTNV' / 'SX_PhieukiemhangCTBo'" từ 07:05
//   tới ~14:21 (ERP sửa xong, 14:25 gửi lại được) — phần lớn lượt đã hết 5 lần tự gửi lại nên không tự lên nữa.
//   Phạm vi: lượt OQC có lần gửi QO6 LỖI trong khoảng ngày (mặc định HÔM NAY), lần gửi CUỐI vẫn lỗi, CHƯA từng gửi thành công.
//   Thân = ĐÚNG thân nút "Gửi lại ERP" của MES (`oqcErp.dungThanQo6` + `dungThanGui` trong `erpGiuNgayGio.chay`): GIỮ IDMES +
//   mọi trường ngày giờ của lần gửi trước, số lượng / người / mã dựng lại từ dữ liệu hiện tại. Tham số = router
//   `docs/erp-router/gui-erp-oqc.js` (chuỗi thiếu ⇒ N'', số thiếu ⇒ 0, ngày giờ VN).
//   Lượt đã hủy xác nhận / không qua giao / tem chưa có mã ERP ⇒ BỎ QUA, liệt kê ở đầu file.
//
// ⚠ CHỈ ĐỌC DB MES (SELECT) — không ghi gì, không gọi ERP. In `current_database()` ra đầu tiên.
// ⚠ Ghi thẳng bên ERP ⇒ MES KHÔNG có dòng Lịch sử API thành công cho các lượt này (Lịch sử vẫn hiện lần lỗi cũ).
//
// CÁCH CHẠY (thư mục backend):
//     node src/scripts/taoSqlServerQo6.js                                   ← lỗi HÔM NAY
//     node src/scripts/taoSqlServerQo6.js --tu=2026-10-01 --den=2026-12-01  ← khoảng ngày khác (ngày của lần gửi lỗi)
//   ⇒ file `database/scripts/sqlserver/qo6_gui_bu_MMDD.sql` — mở bằng SSMS trên DB ERP, đọc đầu file, đặt @chay_that = 1 rồi F5.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { query, pool } = require('../config/db');
const { tChuoi, tSo, khoiExec, cuoiFile } = require('./taoSqlServerGuiLai');
const { dungThanGui } = require('../utils/erpGhiInTem');
const { chay } = require('../utils/erpGiuNgayGio');
const { ngayCtDaGui } = require('../utils/erpNgayGio');
const { idMesCu } = require('../modules/caidatapi/guiLai');
const oqcErp = require('../modules/quality/oqcErp');

const thamSo = (ten) => (process.argv.find((a) => a.startsWith(`--${ten}=`)) || '').split('=')[1] || '';
const homNay = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const TU = thamSo('tu') || homNay;
const DEN = thamSo('den') || (thamSo('tu') ? homNay : TU);
const RA = path.resolve(__dirname, '../../../database/scripts/sqlserver');

// Router QO6: chuỗi `X || ''` · số `Number(X) || 0` · ngày giờ `ngayGioVN` ('YYYY/MM/DD[ HH:mm[:ss]]', giờ VN).
const sChuoi = (v) => tChuoi(v == null ? '' : String(v));
const sSo = (v) => (Number.isFinite(Number(v)) && v !== '' && v != null ? tSo(v) : '0');
const sNgay = (v) => {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(String(v || '').trim());
  if (!m) return 'NULL';
  const p = (x) => String(x || 0).padStart(2, '0');
  return `'${m[1]}-${p(m[2])}-${p(m[3])}T${p(m[4])}:${p(m[5])}:${p(m[6])}'`;
};
const thamSoQo6 = (b) => [
  ['pIDMES', sSo(b.IDMES)], ['pNgayct', sNgay(b.Ngayct)], ['pNgayca', sChuoi(b.Ngayca)],
  ['pTugio', sNgay(b.Tugio)], ['pDengio', sNgay(b.Dengio)],
  ['pChuyentruong', sChuoi(b.Chuyentruong)], ['pCatruong', sChuoi(b.Catruong)], ['pdsthoin', sChuoi(b.dsthoin)],
  ['pToin', sChuoi(b.Toin)], ['pbanin', sChuoi(b.banin)],
  ['pIDDotNhanvai', sChuoi(b.IDDotNhanvai)], ['pDDHID', sChuoi(b.DDHID)], ['pDDHsubID', sSo(b.DDHsubID)],
  ['pBarcodeSua', sChuoi(b.BarcodeSua || b.BarcodeIn)], ['pinbosung', sSo(b.inbosung)], ['pLenhbosung', sChuoi(b.Lenhbosung)],
  ['pSoluong', sSo(b.Soluong)], ['pSoluongloi', sSo(b.Soluongloi)], ['pSOLUONGTHIEU', sSo(b.SOLUONGTHIEU)],
  ['pGCMauvai', sChuoi(b.GCMauvai)],
];

// Lượt OQC có lần gửi QO6 lỗi trong khoảng ngày (giờ VN) · lần gửi cuối vẫn lỗi · chưa từng thành công. `g` = dòng lỗi cuối.
const SQL_LUOT = `WITH c AS (SELECT a.id_ban_ghi, a.hanh_dong, a.gia_tri_moi, a.thoi_gian,
    row_number() OVER (PARTITION BY a.id_ban_ghi ORDER BY a.thoi_gian DESC) rn
  FROM audit_log a WHERE a.ten_bang = 'oqc' AND a.hanh_dong IN ('ERP_GUI_OQC', 'ERP_GUI_OQC_LOI'))
SELECT c.id_ban_ghi AS oqc_id, c.gia_tri_moi AS g, to_char(c.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM HH24:MI') AS lan_cuoi
  FROM c WHERE c.rn = 1 AND c.hanh_dong = 'ERP_GUI_OQC_LOI'
   AND NOT EXISTS (SELECT 1 FROM c s WHERE s.id_ban_ghi = c.id_ban_ghi AND s.hanh_dong = 'ERP_GUI_OQC')
   AND EXISTS (SELECT 1 FROM c d WHERE d.id_ban_ghi = c.id_ban_ghi AND d.hanh_dong = 'ERP_GUI_OQC_LOI'
               AND (d.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh')::date BETWEEN $1::date AND $2::date)
 ORDER BY c.thoi_gian`;

const LY_DO = { DA_HUY: 'lượt OQC đã HỦY xác nhận', KHONG_QUA_GIAO: 'lượt không có hàng qua giao', NOT_FOUND: 'không còn lượt OQC',
  KHONG_DU_LIEU: 'không đọc được dữ liệu tem' };

async function main() {
  const { rows: db } = await query('SELECT current_database() AS d, inet_server_addr()::text AS h');
  console.log(`[sql-server] Đọc DB ${db[0].d} @ ${db[0].h || 'local'} (chỉ SELECT) · lượt QO6 lỗi ${TU} → ${DEN}`);
  const { rows } = await query(SQL_LUOT.replace(/\s+/g, ' '), [TU, DEN]);

  const boQua = []; const khoi = []; let tongQuaGiao = 0;
  for (const r of rows) {
    const g = r.g || {};
    const gui = g.gui || {};
    const idMes = idMesCu(g);
    const nhan = gui.BarcodeIn || g.ma_tem || r.oqc_id;
    if (idMes == null) { boQua.push(`${nhan} — dòng lỗi không có IDMES`); continue; }
    // eslint-disable-next-line no-await-in-loop
    const t = await chay(oqcErp.MA_API, gui, async () => {
      const x = await oqcErp.dungThanQo6(r.oqc_id, { guiLai: true, idMes, ngayCt: ngayCtDaGui(gui.Ngayct), ngayCa: gui.Ngayca || null });
      return x.payload ? { ...x, b: await dungThanGui(x.payload, oqcErp.MA_API) } : x;
    });
    if (!t.b) {
      boQua.push(`${nhan} (IDMES ${idMes}) — ${t.chua_co_ma ? 'tem chưa có mã ERP' : (LY_DO[t.ly_do] || t.ly_do || t.loi || 'không dựng được thân')}`);
      continue;
    }
    const b = t.b;
    tongQuaGiao += Number(b.Soluong) || 0;
    khoi.push(`-- ${b.BarcodeSua || b.BarcodeIn} · IDMES ${b.IDMES} · qua giao ${b.Soluong} · lỗi mẫu ${b.Soluongloi} · ngày CT ${b.Ngayct}`
      + ` · ca ${b.Ngayca || '—'} · lỗi cuối ${r.lan_cuoi}\n`
      + khoiExec('MES_spr_MES2QO6', `${b.BarcodeSua || b.BarcodeIn} (IDMES ${b.IDMES})`, thamSoQo6(b)));
  }

  const tong = khoi.length;
  const bq = boQua.length ? boQua.map((x) => `--   · ${x}`).join('\n') : '--   (không có)';
  const noiDung = `-- =============================================================================
-- GHI BÙ PHIẾU OQC QO6 (MES_spr_MES2QO6) — ${tong} lượt OQC gửi ERP bị lỗi (lần lỗi ${TU}${DEN !== TU ? ` → ${DEN}` : ''})
-- Sinh lúc ${new Date().toISOString()} từ DB MES bằng backend/src/scripts/taoSqlServerQo6.js — CHẠY TRÊN DB ERP (SQL Server).
-- -----------------------------------------------------------------------------
-- Mỗi khối = 1 EXEC dbo.MES_spr_MES2QO6 với ĐÚNG thân MES gửi khi bấm "Gửi lại": GIỮ IDMES + ngày CT / ngày ca / từ giờ /
--   đến giờ của lần gửi trước · @pBarcodeSua = mã tem như nhãn · @pSoluong = SL qua giao · @pSoluongloi = SL lỗi trong mẫu.
--   Tổng SL qua giao: ${tongQuaGiao}.
-- ⚠ Proc QO6 PHẢI ĐÃ SỬA lỗi "Invalid object name 'SX_PhieukiemhangCT…'" (MES gửi lại thành công từ 01/12 14:25 ⇒ đã sửa).
--   Chưa sửa thì mọi dòng báo lỗi đó ở tab Messages — không ghi gì.
-- Chạy cùng IDMES như MES ⇒ MES gửi lại sau này (nút Gửi lại / hàng đợi) vẫn cùng IDMES. Ghi thẳng bên ERP ⇒ Lịch sử API MES
--   vẫn hiện lần lỗi cũ.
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
IF OBJECT_ID(N'dbo.MES_spr_MES2QO6', N'P') IS NULL
BEGIN
  RAISERROR(N'Không thấy dbo.MES_spr_MES2QO6 trong database đang chọn — chọn đúng database ERP rồi chạy lại.', 16, 1);
  RETURN;
END;
DECLARE @chay_that bit = 0;   -- ← ĐỔI THÀNH 1 ĐỂ CHẠY THẬT
DECLARE @rv int, @ok int = 0, @canh_bao int = 0, @loi int = 0, @dem int = 0;
`;
  fs.mkdirSync(RA, { recursive: true });
  const f = path.join(RA, `qo6_gui_bu_${DEN.slice(5).replace('-', '')}.sql`);
  fs.writeFileSync(f, `﻿${noiDung}${khoi.join('\n')}${cuoiFile(tong)}`, 'utf8'); // BOM ⇒ SSMS đọc đúng tiếng Việt
  console.log(`[sql-server] ✓ ${tong} EXEC · bỏ qua ${boQua.length} · Σ qua giao ${tongQuaGiao} ⇒ ${f}`);
}

main()
  .catch((e) => { console.error(`[sql-server] ✗ ${e.message}`); process.exitCode = 1; })
  .finally(() => pool.end().catch(() => {}));

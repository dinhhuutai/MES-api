'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// DỌN PHIẾU PHÂN LOẠI LỖI (ERP SU6) BỊ x2 (16/12/2026).
//   Proc `MES_spr_MES2SU6` CHÈN THÊM khi nhận lại cùng IDMes (không ghi đè như luật cũ tưởng) ⇒ tem lưu lại phân loại lỗi /
//   bấm Gửi lại / lượt timeout rồi thử lại cùng số đều có thể ra 2 phiếu trên ERP. Code mới (`quality/su6Erp`) chặn từ nay;
//   script này sửa phần ĐÃ x2: mỗi tem gọi đúng nút "Gửi lại ERP" (`caidatapi/guiLai`, giữ Ngày CT + người gửi) = báo hủy
//   MỌI IDMES SU6 chưa hủy của tem rồi gửi 1 phiếu mới với IDMES mới theo phiếu phân loại HIỆN TẠI.
//
// NHÓM (IDMES SU6 của tem chưa có lần báo hủy thành công sau lần gửi cuối của số đó):
//   chac  — 1 IDMES gửi THÀNH CÔNG ≥ 2 lần ⇒ chắc chắn x2 trên ERP.
//   nhieu — tem còn ≥ 2 IDMES chưa hủy ⇒ ERP có thể có 2 phiếu khác số.
//   nghi  — 1 IDMES có lượt lỗi/timeout (hoặc thử lại trong lượt) rồi mới thành công ⇒ x2 NẾU lượt lỗi đã vào ERP
//           (chỉ ERP biết: đếm SU6 theo IDMes). Gửi lại vẫn đúng (hủy rồi gửi 1 phiếu) nhưng nhiều tem ⇒ hỏi ERP trước.
//   Tem HỦY / không còn phiếu phân loại có mã lỗi / chưa có mã ERP ⇒ chỉ liệt kê.
//
// CÁCH CHẠY (máy chủ production, thư mục backend, SAU KHI deploy BE có `quality/su6Erp.js`):
//     node src/scripts/donSu6X2.js                         ← XEM THỬ nhóm chac + nhieu
//     node src/scripts/donSu6X2.js --nhom=chac,nhieu,nghi  ← xem cả nhóm nghi
//     node src/scripts/donSu6X2.js --tem=162608090743      ← chỉ 1 tem (mã 15/16 đều được)
//     node src/scripts/donSu6X2.js --chay                  ← GỬI THẬT, tuần tự từng tem
// Chạy lại lần 2 vô hại: tem đã dọn chỉ còn 1 IDMES gửi thành công 1 lần ⇒ không vào nhóm nào.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const { query } = require('../config/db');
const { guiLai } = require('../modules/caidatapi/guiLai');

const args = process.argv.slice(2);
const lay = (k, md) => { const a = args.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : md; };
const CHAY = args.includes('--chay');
const NHOM = new Set(lay('nhom', 'chac,nhieu').split(',').map((s) => s.trim()).filter(Boolean));
const TEM = lay('tem', '').replace(/^1[56]/, '');

const SQL = `
  WITH r AS (
    SELECT a.id, a.id_ban_ghi AS tid, a.gia_tri_moi->>'id_mes' AS idm, a.hanh_dong AS hd, a.thoi_gian AS tg, a.nguoi_thuc_hien_id AS ng,
           COALESCE((a.gia_tri_moi->>'so_lan_thu')::int, 1) AS slt
      FROM audit_log a
     WHERE a.ten_bang = 'tem' AND a.hanh_dong IN ('ERP_GUI_PHAN_LOAI_LOI', 'ERP_GUI_PHAN_LOAI_LOI_LOI')
       AND a.gia_tri_moi->>'id_mes' ~ '^[0-9]{6,10}$'),
  g AS (
    SELECT tid, idm, count(*) FILTER (WHERE hd = 'ERP_GUI_PHAN_LOAI_LOI') AS ok,
           count(*) FILTER (WHERE hd <> 'ERP_GUI_PHAN_LOAI_LOI' OR slt > 1) AS loi, max(tg) AS tg
      FROM r GROUP BY 1, 2),
  c AS (
    SELECT g.* FROM g WHERE NOT EXISTS (
      SELECT 1 FROM audit_log h WHERE h.ten_bang = 'erp_api' AND h.id_ban_ghi = g.tid AND h.hanh_dong = 'ERP_GUI_HUY_IDMES'
         AND h.gia_tri_moi->'gui'->>'IDMES' = g.idm AND h.thoi_gian >= g.tg)),
  t AS (
    SELECT tid, count(*)::int AS so_idm, bool_or(ok >= 2) AS chac, bool_or(ok >= 1 AND loi >= 1) AS nghi,
           string_agg(idm || '(' || ok || ' ok/' || loi || ' lỗi)', ' ' ORDER BY tg) AS ds
      FROM c GROUP BY 1)
  SELECT t.*, tm.ma_tem, tm.trang_thai,
         (SELECT r.id::text FROM r WHERE r.tid = t.tid ORDER BY r.tg DESC, r.id DESC LIMIT 1) AS audit_id,
         (SELECT r.ng FROM r WHERE r.tid = t.tid AND r.ng IS NOT NULL ORDER BY r.tg LIMIT 1) AS nguoi_dau
    FROM t JOIN tem tm ON tm.id = t.tid::uuid
   WHERE (t.chac OR t.nghi OR t.so_idm >= 2) AND ($1 = '' OR tm.ma_tem LIKE '%' || $1)
   ORDER BY tm.ma_tem`;

const nhomCua = (r) => (r.chac ? 'chac' : r.so_idm >= 2 ? 'nhieu' : 'nghi');

async function main() {
  console.log(`[don-su6-x2] nhóm ${[...NHOM].join(', ')}${TEM ? ` · tem …${TEM}` : ''} · ${CHAY ? 'GỬI THẬT' : 'XEM THỬ (thêm --chay để gửi)'}`);
  const { rows } = await query(SQL.replace(/\s+/g, ' '), [TEM]);
  const dem = {};
  rows.forEach((r) => { dem[nhomCua(r)] = (dem[nhomCua(r)] || 0) + 1; });
  console.log(`Tổng tem nghi x2: ${rows.length} — ${Object.entries(dem).map(([k, v]) => `${k} ${v}`).join(' · ') || '0'}`);
  const ds = rows.filter((r) => NHOM.has(nhomCua(r)) || TEM);
  let ok = 0; let hong = 0; let bo = 0;
  for (const r of ds) {
    const nhan = `[${nhomCua(r)}] ${r.ma_tem} · ${r.ds}`;
    if (r.trang_thai === 'HUY') { bo += 1; console.log(`  – ${nhan} — tem HỦY, bỏ qua`); continue; }
    if (!CHAY) { console.log(`  · ${nhan}`); continue; }
    try {
      // eslint-disable-next-line no-await-in-loop
      await guiLai('ERP_GUI_PHAN_LOAI_LOI', r.audit_id, r.nguoi_dau, { giuNgayGio: true });
      ok += 1; console.log(`  ✓ ${nhan}`);
    } catch (e) {
      hong += 1; console.log(`  ✗ ${nhan} — ${e.errorCode || ''} ${e.message}`);
    }
  }
  console.log(CHAY ? `Xong: ${ok} gửi lại · ${hong} lỗi · ${bo} bỏ qua` : `Sẽ gửi lại ${ds.length - bo} tem · ${bo} bỏ qua`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 200));

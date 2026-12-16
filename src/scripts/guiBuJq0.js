'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI BÙ JQ0 (GN TÍCH TEM GIAO — `MES_spr_MES2JQ0`) cho các tem ĐÃ TÍCH mà CHƯA gửi được sang ERP — 16/12/2026.
//   Tem tích trước khi bật API / trước khi deploy ⇒ không có lượt gửi nào. Script quét tem ĐANG TÍCH (chưa hủy) có giờ tích
//   trong khoảng, mỗi NGUỒN (KCS 15 · Sửa 17) chưa có dòng Lịch sử API THÀNH CÔNG sau giờ tích ⇒ gửi ĐÚNG đường gửi thường
//   (`tichGiaoErp.guiMotNguon`: IDMES mới, Ngayct = giờ tích, nhanvien = người tích, ghi Lịch sử API — lỗi thì hàng đợi tự gửi lại).
//   soluong = SL LÚC TÍCH dựng lại = còn giao hiện tại + SL đã giao (phiếu DA_GIAO) SAU giờ tích của nguồn đó
//   (nhiều tem đã giao hết sau khi tích ⇒ còn giao hiện tại = 0, không dùng được).
//
// CÁCH CHẠY (thư mục backend, trên MÁY CHỦ):
//     node src/scripts/guiBuJq0.js                         ⇒ CHẠY THỬ hôm nay: chỉ đọc DB, liệt kê — không gọi ERP.
//     node src/scripts/guiBuJq0.js --ngay=2026-12-16       ⇒ 1 ngày khác
//     node src/scripts/guiBuJq0.js --tu=2026-12-15 --den=2026-12-16
//     … thêm --chay  ⇒ gửi thật (tuần tự từng tem) · --gioi-han=1 ⇒ chỉ gửi 1 lượt đầu để thử ERP.
// ⚠ API "GN tích tem giao" (ERP_GUI_TICH_GIAO) phải BẬT ở Cài đặt API — tắt thì script dừng, không tiêu số IDMES.
// ⚠ In PGHOST / PGDATABASE ở đầu — `.env` backend có thể trỏ PRODUCTION.
// ⚠ Gửi IDMES MỚI: nếu ERP đã nhận mà MES mất dòng Lịch sử API thì sẽ thành 2 chứng từ — kiểm bên ERP trước khi --chay.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const env = require('../config/env');
const { query, pool } = require('../config/db');
const { apiBat } = require('../utils/caiDatApi');
const { maTemNhan } = require('../utils/temPrefix');
const { laTemSuaSql } = require('../utils/temCon');
const tichGiaoErp = require('../modules/delivery/tichGiaoErp');

const args = process.argv.slice(2);
const CHAY = args.includes('--chay');
const arg = (k) => (args.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const homNayVn = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const TU = arg('tu') || arg('ngay') || homNayVn();
const DEN = arg('den') || arg('ngay') || TU;
const MA_API = tichGiaoErp.MA_API;
const GIOI_HAN = parseInt(arg('gioi-han'), 10) || 0; // --gioi-han=N ⇒ chỉ gửi N lượt đầu (thử ERP trước)
const gioVn = (d) => new Date(new Date(d).getTime() + 7 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);

// Tem đang tích trong khoảng + SL lúc tích theo nguồn (còn giao + giao sau giờ tích).
const SQL_TEM = `SELECT t.id, t.ma_tem, t.tg_tich_giao, ${laTemSuaSql('t')} AS la_tem_sua,
    GREATEST(0, (COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_oqc_dat_sua,0)) - (COALESCE(t.sl_da_giao,0)-COALESCE(t.sl_da_giao_sua,0)))
      + COALESCE((SELECT SUM(gt.so_luong_giao) FROM giao_hang_tem gt JOIN giao_hang gh ON gh.id = gt.giao_hang_id AND gh.trang_thai = 'DA_GIAO'
          WHERE gt.tem_id = t.id AND COALESCE(gt.nguon,'KCS') <> 'SUA' AND gt.created_date >= t.tg_tich_giao), 0) AS sl_kcs,
    GREATEST(0, COALESCE(t.sl_oqc_dat_sua,0) - COALESCE(t.sl_da_giao_sua,0))
      + COALESCE((SELECT SUM(gt.so_luong_giao) FROM giao_hang_tem gt JOIN giao_hang gh ON gh.id = gt.giao_hang_id AND gh.trang_thai = 'DA_GIAO'
          WHERE gt.tem_id = t.id AND gt.nguon = 'SUA' AND gt.created_date >= t.tg_tich_giao), 0) AS sl_sua
  FROM tem t
  WHERE t.da_tich_giao AND t.trang_thai <> 'HUY' AND t.tg_tich_giao IS NOT NULL
    AND t.tg_tich_giao >= ($1::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
    AND t.tg_tich_giao < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
  ORDER BY t.tg_tich_giao, t.ma_tem`.replace(/\s+/g, ' ');

// Maquet đã gửi THÀNH CÔNG sau giờ tích (lượt tích hiện tại).
const SQL_DA_GUI = `SELECT DISTINCT a.id_ban_ghi, a.gia_tri_moi->'gui'->>'Maquet' AS maquet FROM audit_log a JOIN tem t ON t.id::text = a.id_ban_ghi
  WHERE a.ten_bang = 'tem' AND a.hanh_dong = $1 AND a.id_ban_ghi = ANY($2::text[]) AND a.thoi_gian >= t.tg_tich_giao`.replace(/\s+/g, ' ');

(async () => {
  console.log(`DB: ${process.env.PGHOST} / ${process.env.PGDATABASE} · tích từ ${TU} đến ${DEN} · ${CHAY ? 'GỬI THẬT' : 'CHẠY THỬ'}`);
  console.log(`ERP: ${env.erp.guiTichGiaoUrl}`);
  if (![TU, DEN].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) { console.log('Sai ngày (YYYY-MM-DD)'); await pool.end(); return; }
  const bat = await apiBat(MA_API);
  console.log(`API ${MA_API}: ${bat ? 'BẬT' : 'TẮT'}`);

  const { rows: tems } = await query(SQL_TEM, [TU, DEN]);
  const { rows: daGui } = tems.length ? await query(SQL_DA_GUI, [MA_API, tems.map((t) => String(t.id))]) : { rows: [] };
  const daCo = new Set(daGui.map((r) => `${r.id_ban_ghi}|${r.maquet}`));

  const viec = [];
  for (const t of tems) {
    for (const nguon of ['KCS', 'SUA']) {
      const sl = Number(nguon === 'SUA' ? t.sl_sua : t.sl_kcs) || 0;
      if (!(sl > 0)) continue;
      const maquet = maTemNhan(t.ma_tem, nguon === 'SUA' ? 17 : 15, null, t.la_tem_sua);
      if (daCo.has(`${t.id}|${maquet}`)) continue;
      viec.push({ t, nguon, sl, maquet });
    }
  }
  const daGuiSo = tems.reduce((s, t) => s + ['KCS', 'SUA'].filter((n) => daCo.has(`${t.id}|${maTemNhan(t.ma_tem, n === 'SUA' ? 17 : 15, null, t.la_tem_sua)}`)).length, 0);
  console.log(`\n${tems.length} tem đang tích · ${daGuiSo} lượt đã gửi thành công · ${viec.length} lượt CHƯA gửi (Σ SL ${viec.reduce((s, v) => s + v.sl, 0)})\n`);

  if (CHAY && !bat) {
    console.log('⛔ API đang TẮT — bật "GN tích tem giao" ở Cài đặt API rồi chạy lại. Không gửi gì.');
    await pool.end();
    return;
  }

  const dem = { ok: 0, bo_qua: 0, loi: 0 };
  for (const v of (GIOI_HAN ? viec.slice(0, GIOI_HAN) : viec)) {
    const nhan = `  • ${gioVn(v.t.tg_tich_giao)} ${v.maquet} (${v.nguon}) SL ${v.sl}`;
    if (!CHAY) { console.log(nhan); continue; }
    try {
      // eslint-disable-next-line no-await-in-loop
      const kq = await tichGiaoErp.guiMotNguon(v.t.id, v.nguon, null, { slTich: v.sl });
      if (kq && kq.ok && !kq.bo_qua) { dem.ok += 1; console.log(`${nhan} ⇒ ✓ IDMES ${kq.id_mes}`); }
      else if (kq && kq.bo_qua) { dem.bo_qua += 1; console.log(`${nhan} ⇒ – bỏ qua (${kq.ly_do})`); }
      else { dem.loi += 1; console.log(`${nhan} ⇒ ✗ ${(kq && kq.error) || 'không rõ'} (đã ghi dòng lỗi, hàng đợi tự gửi lại)`); }
    } catch (e) {
      dem.loi += 1;
      console.log(`${nhan} ⇒ ✗ ${e.message}`);
    }
  }
  console.log(CHAY ? `\nXong: ${dem.ok} gửi được · ${dem.bo_qua} bỏ qua · ${dem.loi} lỗi` : `\nChạy thử — thêm --chay để gửi thật`);
  await pool.end();
})().catch(async (e) => { console.error(e); try { await pool.end(); } catch { /* */ } process.exit(1); });

'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI LẠI SANG ERP CÁC PHIẾU GIAO CŨ GỬI THIẾU `NGC` (nhà gia công — `@pNGC` có từ 23/12/2026).
//   Quét phiếu `DA_GIAO` đã gửi ERP mà chưa lần gửi THÀNH CÔNG nào mang NGC ⇒ gửi lại bằng CHÍNH `caidatapi/guiLai` (= nút "Gửi
//   lại ERP": dựng lại từ dữ liệu MES, GIỮ IDMES + ngày + người gửi cũ ⇒ proc xóa phiếu cùng IDMES rồi ghi lại), TUẦN TỰ.
//   BỎ QUA (chỉ liệt kê): phiếu `HT-GH` · chưa từng có IDMES (gửi là cấp số mới ⇒ ERP ra phiếu 2) · MES cũng không có NGC ·
//   danh sách tem hiện tại KHÁC lần gửi cũ · phiếu chưa từng gửi thành công (thêm `--ca-loi` mới gửi).
//   DỪNG NGAY ở lỗi đầu tiên (proc xóa rồi ghi lại — lỗi giữa chừng là có thể mất phiếu bên ERP, phải xem trước khi đi tiếp).
//
// CÁCH CHẠY (trên MÁY CHỦ, trong container api):
//     node src/scripts/guiLaiPhieuGiaoNgc.js --tu=2026-12-01            ⇒ CHẠY THỬ: chỉ đọc DB, không gọi ERP.
//     … --den=2026-12-22 · --phieu=SQ026LA-013700,… · --gioi-han=20 · --ca-loi
//     … --chay                                                            ⇒ gửi thật. Chạy lại chỉ gửi phiếu còn thiếu.
// ─────────────────────────────────────────────────────────────────────────────

const path = require('path');
const SRC = process.env.MES_SRC || path.join(__dirname, '..');
const nap = (p) => require(path.join(SRC, p)); // eslint-disable-line
const { query, pool } = nap('config/db');
const erp = nap('utils/erpApiChung');
const { chuoiNgc } = nap('utils/nhaGiaCong');
const repo = nap('modules/delivery/delivery.repository');

const args = process.argv.slice(2);
const arg = (k) => (args.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const CHAY = args.includes('--chay');
const CA_LOI = args.includes('--ca-loi');
const TU = arg('tu') || '2026-12-01';
const DEN = arg('den') || '2999-12-31';
const PHIEU = arg('phieu') ? arg('phieu').split(',').map((s) => s.trim()).filter(Boolean) : null;
const GIOI_HAN = Number(arg('gioi-han')) || Infinity;
const NGHI_MS = Number(arg('nghi')) || 700;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const chuan = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean).sort().join(',');

const SQL = `
  SELECT gh.id::text AS id, gh.ma_phieu_giao AS ma, to_char(gh.ngay_giao, 'YYYY-MM-DD') AS ngay, l.audit_id, l.gui, l.nguoi, l.ok
    FROM giao_hang gh
    JOIN LATERAL (SELECT a.id::text AS audit_id, a.gia_tri_moi->'gui' AS gui, a.nguoi_thuc_hien_id AS nguoi, a.hanh_dong = 'ERP_GUI_PHIEU_GIAO' AS ok
                    FROM audit_log a WHERE a.ten_bang = 'giao_hang' AND a.id_ban_ghi = gh.id::text
                     AND a.hanh_dong IN ('ERP_GUI_PHIEU_GIAO', 'ERP_GUI_PHIEU_GIAO_LOI')
                   ORDER BY (a.hanh_dong = 'ERP_GUI_PHIEU_GIAO') DESC, a.thoi_gian DESC LIMIT 1) l ON true
   WHERE gh.trang_thai = 'DA_GIAO' AND gh.ma_phieu_giao NOT LIKE 'HT-%' AND gh.ngay_giao BETWEEN $1::date AND $2::date
     AND ($3::text[] IS NULL OR gh.ma_phieu_giao = ANY($3::text[]))
     AND NOT (l.ok AND l.gui ? 'NGC')
   ORDER BY gh.ngay_giao, gh.ma_phieu_giao`;

async function main() {
  const { rows: [d] } = await query('SELECT current_database() AS db, inet_server_addr()::text AS may');
  console.log(`DB ${d.db} @ ${d.may || 'local'} · ngày giao ${TU} → ${DEN} · ${CHAY ? 'GỬI THẬT' : 'CHẠY THỬ (không gọi ERP)'}`);
  const { rows } = await query(SQL.replace(/\s+/g, ' '), [TU, DEN, PHIEU]);
  const gui = []; const bo = { KHONG_IDMES: [], KHONG_CO_NGC: [], TEM_KHAC: [], CHUA_TUNG_THANH_CONG: [] };
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    const [tems, ds] = await Promise.all([repo.getGiaoHangTems(r.id), repo.dsNgcCuaPhieu(r.id)]);
    r.ngc = chuoiNgc(ds);
    if (!(r.gui || {}).IDMES) bo.KHONG_IDMES.push(r.ma);
    else if (!r.ok && !CA_LOI) bo.CHUA_TUNG_THANH_CONG.push(r.ma);
    else if (!r.ngc) bo.KHONG_CO_NGC.push(r.ma);
    else if (chuan(erp.dsTemGiao(tems)) !== chuan(r.gui.DsTemGiao)) bo.TEM_KHAC.push(r.ma);
    else gui.push(r);
  }
  console.log(`Thiếu NGC: ${rows.length} phiếu · sẽ gửi: ${gui.length}`);
  Object.entries(bo).filter(([, v]) => v.length).forEach(([k, v]) => console.log(`  bỏ qua ${k}: ${v.length} — ${v.join(' ')}`));
  if (!CHAY) { gui.slice(0, 5).forEach((r) => console.log(`  vd ${r.ma} ${r.ngay} IDMES ${r.gui.IDMES} NGC ${r.ngc}`)); return; }

  const { guiLai } = nap('modules/caidatapi/guiLai');
  const lam = gui.slice(0, GIOI_HAN);
  let n = 0;
  for (const r of lam) {
    const bd = Date.now();
    try {
      // eslint-disable-next-line no-await-in-loop
      await guiLai('ERP_GUI_PHIEU_GIAO', r.audit_id, r.nguoi, { giuNgayGio: true });
      n += 1;
      console.log(`OK ${n}/${lam.length} ${r.ma} ${r.ngay} IDMES ${r.gui.IDMES} NGC ${r.ngc} (${Date.now() - bd} ms)`);
    } catch (e) {
      console.error(`DỪNG ở ${r.ma} IDMES ${r.gui.IDMES} (${Date.now() - bd} ms): ${e.message}`);
      process.exitCode = 2;
      break;
    }
    await sleep(NGHI_MS); // eslint-disable-line no-await-in-loop
  }
  console.log(`XONG: gửi thành công ${n}/${lam.length} · còn lại ${gui.length - n}`);
}

main().catch((e) => { console.error(e.stack || e.message); process.exitCode = 1; }).finally(() => pool.end());

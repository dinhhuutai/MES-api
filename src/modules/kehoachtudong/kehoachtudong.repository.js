'use strict';

const { query, withTransaction } = require('../../config/db');
const planningRepo = require('../planning/planning.repository');
const { coCotDinhMuc } = require('../../utils/dinhMucKeHoach');
const { coCotThoInKh } = require('../../utils/thoInKeHoach');
const { HAU_TO_MAU_SQL, DINH_MUC_THEO_FILE_SQL, khoaPhim } = require('../../utils/dinhMucMay');
const { GD_IN, GD_EP, gdSql, daRelSql, haiCongDoanSql, dotThuocGdSql, dotInKiengSql, lenhInKiengSql, khtGdSql, paCongDoanSql } = require('../../utils/luongSanXuat');
const { sucChuaSql } = require('../../utils/btpKhacKh');
const { qcDotGdSql } = require('../../utils/giuReadyCongDoan');
const { maQcGdSql } = require('../../utils/readyCongDoan');
const { vaiHuyCoCotTem } = require('../production/production.repository');
const { timPhanIn } = require('../lichsuphanin/lichsuphanin.repository');

const gon = (s) => s.replace(/\s+/g, ' ').trim();
const GIO = (cot) => `to_char(${cot} AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI')`;

// Giờ hiện tại của DB theo giờ VN (không dùng giờ máy chủ Node).
async function bayGio() {
  const { rows } = await query(`SELECT ${GIO('now()')} AS t`);
  return rows[0].t;
}

// Máy đang dùng (loại chuyền MAY, có số mâm).
async function listMay() {
  const { rows } = await query(gon(`
    SELECT cs.id::text AS id, upper(cs.ma_chuyen) AS ma, cs.ten_chuyen AS ten, cs.so_pass::int AS mam
      FROM chuyen_san_xuat cs JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'MAY'
     WHERE cs.dang_hoat_dong AND COALESCE(cs.so_pass, 0) > 0`));
  return rows.sort((a, b) => a.ma.localeCompare(b.ma, 'vi', { numeric: true }));
}

const PHAN_IN_COLS = `pin.id::text AS phan_in_id, pin.luong_sx, dh.ma_don_hang, pin.ma_phan, pin.mau_vai, pin.mau_in, pin.kich_vai, pin.kich_phim,
  mh.ma_hang, kh.ten_khach_hang, hs.id::text AS hskt_id, hs.barcode_hskt, hs.inset::int AS hskt_inset`;
const PHAN_IN_JOIN = `JOIN ma_hang mh ON mh.id = pin.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id
  JOIN khach_hang kh ON kh.id = dh.khach_hang_id
  LEFT JOIN LATERAL (SELECT h.id, h.barcode_hskt, h.inset FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id AND h.dang_hoat_dong
                      WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong LIMIT 1) hs ON TRUE`;

// ⚠ Lệnh chạy xong vẫn mang `trang_thai` SAN_XUAT (chỉ PHIẾU thành HOAN_TAT) ⇒ lệnh không còn phiếu đang chạy + có phiếu hoàn tất trả về là
//   HOAN_TAT: người ta đã chốt, phần in thiếu không phải hàng rớt ca. `da_in` = SL tem sống, không tính tem BTP trước (như Tự chạy hoàn tất);
//   `vai_mat` = vải hư + thiếu; `in_ca` = SL đã in theo ca của tem { 'ngày ca|mã ca': SL } — kế hoạch tự động suy phần rớt ca.
// Lệnh đã lên máy từ `tuNgay` (ngày kế hoạch) + lệnh cũ hơn mà còn ra tem trong 48 giờ. Máy = chuyền đang chạy thật
//   (phiếu) ⇒ chuyền kế hoạch. Giờ trả về là GIỜ LƯU (service đổi sang giờ thật).
async function listLenh(tuNgay) {
  const [dm, tho, coTem] = await Promise.all([coCotDinhMuc(), coCotThoInKh(), vaiHuyCoCotTem()]);
  const { rows } = await query(gon(`
    WITH ls AS (
      SELECT l.* FROM lenh_san_xuat l
       WHERE l.trang_thai = 'SAN_XUAT' OR (l.trang_thai IN ('RELEASE_1','RELEASE_2','HOAN_TAT') AND l.ngay_ke_hoach >= $1::date))
    SELECT ls.id::text AS id, ls.ma_lenh_san_xuat AS ma_lenh,
           CASE WHEN ls.trang_thai = 'SAN_XUAT' AND px.co_xong AND NOT px.dang_chay THEN 'HOAN_TAT' ELSE ls.trang_thai END AS trang_thai, ls.giai_doan, ${lenhInKiengSql('ls')} AS in_kieng, cs.id::text AS chuyen_id,
           ls.so_luong_release::int AS sl, ls.ngay_ke_hoach::text AS ngay, ${GIO('ls.tg_bd_kh')} AS bd, ${GIO('ls.tg_kt_kh')} AS kt,
           ${dm ? 'ls.dinh_muc_gio' : 'NULL::int'} AS dinh_muc, ${tho ? 'ls.tho_in_kh' : 'NULL::text'} AS tho_in,
           t.da_in, t.in_ca, vh.vai_mat, ${GIO('t.tem_dau')} AS tem_dau, ${GIO('t.tem_cuoi')} AS tem_cuoi, dv.han_giao::text AS han_giao, dv.dot_ids, ${PHAN_IN_COLS}
      FROM ls
      LEFT JOIN LATERAL (SELECT p.chuyen_id FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id ORDER BY p.created_date DESC LIMIT 1) ps ON TRUE
      JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id)
      JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'MAY'
      LEFT JOIN LATERAL (SELECT COALESCE(bool_or(p.trang_thai = 'HOAN_TAT'), false) AS co_xong, COALESCE(bool_or(p.trang_thai = 'DANG_CHAY'), false) AS dang_chay
                           FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id) px ON TRUE
      LEFT JOIN LATERAL (SELECT COALESCE(sum(c.sl), 0)::int AS da_in, min(c.dau) AS tem_dau, max(c.cuoi) AS tem_cuoi,
                                jsonb_object_agg(c.ca, c.sl) FILTER (WHERE c.ca IS NOT NULL AND c.sl > 0) AS in_ca
                           FROM (SELECT t.ngay_ca::text || '|' || right(t.ma_ngay_ca, 2) AS ca, COALESCE(sum(t.so_luong) FILTER (WHERE NOT COALESCE(t.btp_truoc, false)), 0)::int AS sl,
                                        min(t.created_date) AS dau, max(t.created_date) AS cuoi
                                   FROM phieu_san_xuat p JOIN tem t ON t.phieu_san_xuat_id = p.id
                                  WHERE p.lenh_san_xuat_id = ls.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL GROUP BY 1) c) t ON TRUE
      LEFT JOIN LATERAL (SELECT COALESCE(sum(v.so_luong), 0)::int AS vai_mat FROM vai_huy v ${coTem ? 'LEFT JOIN tem tv ON tv.id = v.tem_id' : ''}
                          WHERE v.lenh_san_xuat_id = ls.id ${coTem ? "AND tv.trang_thai IS DISTINCT FROM 'HUY'" : ''}) vh ON TRUE
      LEFT JOIN LATERAL (SELECT min(d.phan_in_id::text) AS phan_in_id, min(d.han_giao_hang) AS han_giao, array_agg(d.id::text) AS dot_ids
                           FROM lenh_sx_dot_vai j JOIN dot_vai_ve d ON d.id = j.dot_vai_ve_id WHERE j.lenh_san_xuat_id = ls.id) dv ON TRUE
      JOIN phan_in pin ON pin.id = dv.phan_in_id::uuid
      ${PHAN_IN_JOIN}
     WHERE ls.ngay_ke_hoach >= $1::date OR t.tem_cuoi > now() - interval '48 hours'`), [tuNgay]);
  return rows;
}

// Kế hoạch tạm (đợt chưa Ready đã được giữ máy).
async function listKeHoachTam(tuNgay) {
  const [dm, tho] = await Promise.all([coCotDinhMuc(), coCotThoInKh()]);
  const { rows } = await query(gon(`
    SELECT k.id::text AS id, dv.id::text AS dot_vai_id, 'KE_HOACH_TAM' AS trang_thai, ${khtGdSql('k')} AS giai_doan, ${dotInKiengSql('dv', 'pin.luong_sx')} AS in_kieng, cs.id::text AS chuyen_id, k.so_luong::int AS sl, k.ngay_ke_hoach::text AS ngay,
           ${GIO('k.tg_bd_kh')} AS bd, ${GIO('k.tg_kt_kh')} AS kt, ${dm ? 'k.dinh_muc_gio' : 'NULL::int'} AS dinh_muc,
           ${tho ? 'k.tho_in_kh' : 'NULL::text'} AS tho_in, 0 AS da_in, dv.han_giao_hang::text AS han_giao, ${PHAN_IN_COLS}
      FROM ke_hoach_tam k JOIN dot_vai_ve dv ON dv.id = k.dot_vai_ve_id JOIN phan_in pin ON pin.id = dv.phan_in_id
      JOIN chuyen_san_xuat cs ON cs.id = k.chuyen_id JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'MAY'
      ${PHAN_IN_JOIN}
     WHERE k.trang_thai = 'CHO' AND k.ngay_ke_hoach >= $1::date`), [tuNgay]);
  if (!rows.length) return rows;
  // Phần của đợt CHƯA nằm trong kế hoạch tạm (release ít hơn SL vải): Release 1 ẩn cả đợt tới khi kế hoạch tạm thành lệnh.
  const con = Object.fromEntries((await planningRepo.getDotVaiRemaining(rows.map((r) => r.dot_vai_id))).map((r) => [r.id, r.con_release]));
  return rows.map((r) => ({ ...r, con_du: Math.max(0, (con[r.dot_vai_id] || 0) - (r.sl || 0)) }));
}

// Thông số in đã lưu của các HSKT → { [hsktId]: { barcode, nguon, luc, dong } }.
async function thongSoHskt(hsktIds) {
  const ids = [...new Set(hsktIds.filter(Boolean).map(String))];
  if (!ids.length) return {};
  const { rows } = await query(
    "SELECT id::text AS id, thong_so_json->'dinh_muc_may' AS ts FROM ho_so_ky_thuat WHERE id = ANY($1::uuid[]) AND thong_so_json ? 'dinh_muc_may'", [ids]);
  return Object.fromEntries(rows.map((r) => [r.id, r.ts]));
}

// Định mức người lập kế hoạch đã nhập gần nhất theo PHIM (code phần bỏ đuôi màu) × máy, 180 ngày → [{ phim, may, dinh_muc }].
async function dinhMucLichSu(maPhans) {
  const phim = [...new Set(maPhans.map(khoaPhim).filter(Boolean))];
  if (!phim.length || !(await coCotDinhMuc())) return [];
  const { rows } = await query(gon(`
    SELECT DISTINCT ON (1, 2) ${HAU_TO_MAU_SQL('pin.ma_phan')} AS phim, upper(cs.ma_chuyen) AS may, ls.dinh_muc_gio::int AS dinh_muc
      FROM lenh_san_xuat ls
      JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'MAY'
      JOIN lenh_sx_dot_vai j ON j.lenh_san_xuat_id = ls.id JOIN dot_vai_ve dv ON dv.id = j.dot_vai_ve_id JOIN phan_in pin ON pin.id = dv.phan_in_id
     WHERE ls.dinh_muc_gio > 0 AND ls.trang_thai <> 'HUY' AND ls.giai_doan = '${GD_IN}' AND ls.created_date > now() - interval '180 days'
       AND ${HAU_TO_MAU_SQL('pin.ma_phan')} = ANY($1::text[])
     ORDER BY 1, 2, ls.created_date DESC`), [phim]);
  return rows;
}

// Tốc độ in THẬT so định mức của từng máy, 21 ngày: tổng SL tem ÷ tổng (giờ in × định mức). Tem qua nửa đêm cộng 24 giờ.
async function tocDoThat() {
  if (!(await coCotDinhMuc())) return [];
  const { rows } = await query(gon(`
    WITH t AS (
      SELECT upper(cs.ma_chuyen) AS may, ${DINH_MUC_THEO_FILE_SQL('upper(cs.ma_chuyen)', 'ls.dinh_muc_gio')} AS dm, t.so_luong AS sl,
             (extract(epoch FROM (t.gio_sx_kt - t.gio_sx_bd)) / 3600 + CASE WHEN t.gio_sx_kt < t.gio_sx_bd THEN 24 ELSE 0 END) AS gio
        FROM tem t JOIN phieu_san_xuat p ON p.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = p.lenh_san_xuat_id
        JOIN chuyen_san_xuat cs ON cs.id = COALESCE(t.chuyen_id, p.chuyen_id) JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'MAY'
       WHERE t.created_date > now() - interval '21 days' AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL
         AND t.gio_sx_bd IS NOT NULL AND t.gio_sx_kt IS NOT NULL AND ls.dinh_muc_gio > 0)
    SELECT may, count(*)::int AS so_tem, round((sum(sl) / sum(gio * dm))::numeric, 2)::float AS ty_le
      FROM t WHERE gio > 0.05 AND gio < 12 GROUP BY may`));
  return rows;
}

// ----- CÀI ĐẶT CỦA TRANG — `audit_log` làm kho (dòng mới nhất thắng), không cần bảng riêng -----
const TEN_BANG = 'ke_hoach_tu_dong';
const ID_CAI_DAT = 'CAI_DAT';
async function docCaiDat() {
  const { rows } = await query(gon(`
    SELECT gia_tri_moi FROM audit_log WHERE ten_bang = '${TEN_BANG}' AND id_ban_ghi = '${ID_CAI_DAT}' AND hanh_dong = 'LUU_CAI_DAT'
     ORDER BY thoi_gian DESC, created_date DESC LIMIT 1`));
  return (rows[0] && rows[0].gia_tri_moi) || {};
}
// `gop(cu)` → cài đặt mới. Khóa advisory ⇒ 2 người sửa 2 mục khác nhau cùng lúc không đè nhau.
async function luuCaiDat(gop, actorId) {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('${TEN_BANG}|${ID_CAI_DAT}'))`);
    const { rows } = await client.query(gon(`
      SELECT gia_tri_moi FROM audit_log WHERE ten_bang = '${TEN_BANG}' AND id_ban_ghi = '${ID_CAI_DAT}' AND hanh_dong = 'LUU_CAI_DAT'
       ORDER BY thoi_gian DESC, created_date DESC LIMIT 1`));
    const cu = (rows[0] && rows[0].gia_tri_moi) || {};
    const moi = gop(cu);
    await client.query(gon(`
      INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
      VALUES ('${TEN_BANG}', '${ID_CAI_DAT}', 'LUU_CAI_DAT', $1::jsonb, $2::jsonb, $3, clock_timestamp(), $3)`),
    [JSON.stringify(cu), JSON.stringify(moi), actorId || null]);
    return moi;
  });
}

// ----- SL RELEASE MỖI NGÀY của phần in × công đoạn — cũng lưu ở `audit_log` (dòng mới nhất thắng, `so_luong` null = đã bỏ) -----
//   `id_ban_ghi` = khóa của `kehoachtudong.service khoaNgay`.
const TEN_BANG_SL = 'sl_release_ngay';
async function listSlNgay() {
  const { rows } = await query(gon(`
    SELECT DISTINCT ON (id_ban_ghi) id_ban_ghi AS khoa, (gia_tri_moi->>'so_luong')::int AS sl FROM audit_log
     WHERE ten_bang = '${TEN_BANG_SL}' ORDER BY id_ban_ghi, thoi_gian DESC, created_date DESC`));
  return Object.fromEntries(rows.filter((r) => r.sl > 0).map((r) => [r.khoa, r.sl]));
}
async function ghiSlNgay(dsKhoa, soLuong, actorId) {
  const cu = await listSlNgay();
  const doi = dsKhoa.filter((k) => (cu[k] || null) !== soLuong);
  if (!doi.length) return 0;
  await query(gon(`
    INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    SELECT '${TEN_BANG_SL}', x.khoa, 'DAT_SL_NGAY', jsonb_build_object('so_luong', x.cu), jsonb_build_object('so_luong', $3::int), $4::uuid, clock_timestamp(), $4::uuid
      FROM unnest($1::text[], $2::int[]) AS x(khoa, cu)`), [doi, doi.map((k) => cu[k] || null), soLuong, actorId || null]);
  return doi.length;
}

// ----- TRA 1 PHẦN IN (quét QR) -----
const HS_PA = `LEFT JOIN LATERAL (SELECT h.phuong_an_in, h.barcode_hskt FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id AND h.dang_hoat_dong
  WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong LIMIT 1) hs ON TRUE`;
async function thongTinPhanIn(ids) {
  const { rows } = await query(gon(`
    SELECT pin.id::text AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.mau_in, pin.kich_vai, pin.kich_phim, pin.luong_sx, COALESCE(pin.ep_truoc, false) AS ep_truoc,
           pin.so_luong_don_hang, mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang, hs.barcode_hskt, hs.phuong_an_in::int AS phuong_an_in
      FROM phan_in pin JOIN ma_hang mh ON mh.id = pin.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      ${HS_PA} WHERE pin.id = ANY($1::uuid[]) AND pin.dang_hoat_dong`), [ids]);
  return rows;
}
// Mã quét → id phần in: mã tem · LSX · code phần · mã TDTHĐH · mã đợt · barcode HSKT (mọi phần in của hồ sơ); không khớp hẳn mã nào ⇒ gần đúng.
async function idTheoMa(ma) {
  const ds = await timPhanIn(ma);
  if (!ds.some((r) => r.chinh_xac)) {
    const { rows } = await query(gon(`
      SELECT hp.phan_in_id::text AS id FROM ho_so_ky_thuat h JOIN hskt_phan_in hp ON hp.hskt_id = h.id AND hp.dang_hoat_dong
       WHERE h.barcode_hskt = $1 AND h.dang_hoat_dong LIMIT 20`), [ma]);
    if (rows.length) return rows.map((r) => r.id);
  }
  return ds.filter((r) => r.dang_hoat_dong !== false).slice(0, ds.some((r) => r.chinh_xac) ? 20 : 10).map((r) => String(r.id));
}
// Mỗi đợt vải × công đoạn của nó: SL vải, sức chứa (BTP khác KH = nhiều đầu), đã ra lệnh, đã Ready.
async function dotTheoCongDoan(ids) {
  const { rows } = await query(gon(`
    SELECT dv.phan_in_id::text AS phan_in_id, g.gd AS giai_doan, ${dotInKiengSql('dv', 'pin.luong_sx')} AS in_kieng, COALESCE(dv.so_luong_vai_ve, 0)::int AS sl_vai,
           ${sucChuaSql('dv')}::int AS suc_chua, ${daRelSql('dv', 'g.gd')}::int AS da_release, (dv.tg_chuyen_ready IS NOT NULL) AS da_vao,
           ${qcDotGdSql('dv', 'pin.id', 'g.gd', maQcGdSql('pin', 'g.gd'), true)} AS qc_done, ${paCongDoanSql('hs.phuong_an_in', 'g.gd', 'pin.id')}::int AS phuong_an_in
      FROM dot_vai_ve dv JOIN phan_in pin ON pin.id = dv.phan_in_id ${HS_PA} CROSS JOIN (VALUES ('${GD_IN}'), ('${GD_EP}')) g(gd)
     WHERE dv.phan_in_id = ANY($1::uuid[]) AND dv.trang_thai NOT IN ('DA_HUY', 'DA_GOP') AND (g.gd = '${GD_IN}' OR ${haiCongDoanSql('pin')})
       AND ${dotThuocGdSql('dv', 'g.gd', 'pin.luong_sx')}`), [ids]);
  return rows;
}
// Mọi kế hoạch còn hiệu lực của phần in (lệnh chưa hủy + kế hoạch tạm đang chờ), mọi khu. SL = phần của chính phần in đó.
async function keHoachCuaPhanIn(ids) {
  const tho = await coCotThoInKh();
  const COT = (a) => `cs.ma_chuyen AS chuyen, cs.ten_chuyen AS ten_chuyen, lc.ma_loai AS ma_loai_chuyen, ${a}.ngay_ke_hoach::text AS ngay, ${GIO(`${a}.tg_bd_kh`)} AS bd,
           ${GIO(`${a}.tg_kt_kh`)} AS kt, ${tho ? `${a}.tho_in_kh` : 'NULL::text'} AS tho_in`;
  const [lenh, tam] = [await query(gon(`
    WITH lx AS (SELECT j.lenh_san_xuat_id AS id, d.phan_in_id, sum(j.so_luong)::int AS sl FROM lenh_sx_dot_vai j JOIN dot_vai_ve d ON d.id = j.dot_vai_ve_id
                 WHERE d.phan_in_id = ANY($1::uuid[]) GROUP BY 1, 2)
    SELECT ls.id::text AS id, 'LENH' AS loai, lx.phan_in_id::text AS phan_in_id, ls.ma_lenh_san_xuat AS ma_lenh, ls.trang_thai, ${gdSql('ls')} AS giai_doan,
           ${lenhInKiengSql('ls')} AS in_kieng, lx.sl, t.da_in, ${COT('ls')}
      FROM lx JOIN lenh_san_xuat ls ON ls.id = lx.id AND ls.trang_thai <> 'HUY'
      LEFT JOIN LATERAL (SELECT p.chuyen_id FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ls.id ORDER BY p.created_date DESC LIMIT 1) ps ON TRUE
      LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id) LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      LEFT JOIN LATERAL (SELECT COALESCE(sum(t.so_luong), 0)::int AS da_in FROM phieu_san_xuat p JOIN tem t ON t.phieu_san_xuat_id = p.id
                          WHERE p.lenh_san_xuat_id = ls.id AND t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL) t ON TRUE
     ORDER BY ls.ngay_ke_hoach, ls.tg_bd_kh LIMIT 300`), [ids]), await query(gon(`
    SELECT k.id::text AS id, 'TAM' AS loai, dv.phan_in_id::text AS phan_in_id, NULL::text AS ma_lenh, 'KE_HOACH_TAM' AS trang_thai, ${khtGdSql('k')} AS giai_doan,
           ${dotInKiengSql('dv')} AS in_kieng, k.so_luong::int AS sl, 0 AS da_in, ${COT('k')}
      FROM ke_hoach_tam k JOIN dot_vai_ve dv ON dv.id = k.dot_vai_ve_id LEFT JOIN chuyen_san_xuat cs ON cs.id = k.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     WHERE k.trang_thai = 'CHO' AND dv.phan_in_id = ANY($1::uuid[]) ORDER BY k.ngay_ke_hoach, k.tg_bd_kh`), [ids])];
  return [...lenh.rows, ...tam.rows];
}

// ----- THÔNG SỐ IN CỦA HSKT -----
async function getHskt(hsktId) {
  const { rows } = await query(
    'SELECT id::text AS id, barcode_hskt, phien_ban, dang_hoat_dong FROM ho_so_ky_thuat WHERE id = $1', [hsktId]);
  return rows[0] || null;
}
// Ghi `thong_so_json.dinh_muc_may`. ⚠ Không đụng `updated_date`: bản cập nhật hồ sơ kỹ thuật là chuyện khác (phương án in).
//   `chiKhiKhongTay` = lượt lấy từ ERP không đè số người dùng đã nhập tay (cùng barcode).
async function ghiThongSo(hsktId, ts, { chiKhiKhongTay = false } = {}) {
  const { rowCount } = await query(gon(`
    UPDATE ho_so_ky_thuat SET thong_so_json = jsonb_set(COALESCE(thong_so_json, '{}'::jsonb), '{dinh_muc_may}', $2::jsonb)
     WHERE id = $1${chiKhiKhongTay ? " AND NOT (COALESCE(thong_so_json->'dinh_muc_may'->>'nguon', '') = 'TAY' AND thong_so_json->'dinh_muc_may'->>'barcode' = barcode_hskt)" : ''}`),
  [hsktId, JSON.stringify(ts)]);
  return rowCount;
}
async function ghiLichSuHskt(hsktId, phienBan, chiTiet, actorId) {
  await query("INSERT INTO lich_su_hskt (hskt_id, hanh_dong, chi_tiet, phien_ban, nguoi_id) VALUES ($1, 'NHAP_DINH_MUC_MAY', $2, $3, $4)",
    [hsktId, chiTiet, phienBan || 1, actorId || null]);
}

// Phần in (+ HSKT) của các đợt vải — gợi ý giờ Release 1 (22/12/2026, `goiYGioRelease1.js`).
async function phanInCuaDot(dotIds) {
  const ids = [...new Set((dotIds || []).filter(Boolean).map(String))];
  if (!ids.length) return [];
  const { rows } = await query(gon(`SELECT DISTINCT ON (pin.id) ${PHAN_IN_COLS}
      FROM dot_vai_ve dv JOIN phan_in pin ON pin.id = dv.phan_in_id ${PHAN_IN_JOIN} WHERE dv.id = ANY($1::uuid[])`), [ids]);
  return rows;
}

module.exports = {
  phanInCuaDot,
  bayGio, listMay, listLenh, listKeHoachTam, listSlNgay, ghiSlNgay, idTheoMa, thongTinPhanIn, dotTheoCongDoan, keHoachCuaPhanIn, thongSoHskt, dinhMucLichSu, tocDoThat,
  docCaiDat, luuCaiDat, getHskt, ghiThongSo, ghiLichSuHskt,
};

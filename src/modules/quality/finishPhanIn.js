'use strict';

// ─── DANH SÁCH FINISH THEO 7 ĐIỀU KIỆN (18/11/2026, người dùng chốt) ─────────────────────────────────────────────────
// Luật từng điều kiện + nút "Chuyển finish" + admin "Mở điều kiện": `utils/dieuKienFinish.js`. Ở đây: đọc số theo PHẦN IN
// (code phần) cho 1 TẬP ỨNG VIÊN rồi chấm điểm bằng `danhGiaFinish`; ghi trạng thái tay vào `audit_log` `phan_in_finish`.
//   · Chế độ FINISH (mặc định): ứng viên = phần in có tem TÍCH GIAO trong [tuNgay, denNgay] (giờ VN) + phần in được Chuyển
//     finish trong khoảng ⇒ giữ dòng ĐÃ finish có ngày finish trong khoảng.
//   · Chế độ CHUA (toggle "Chưa finish"): ứng viên = phần in có phiếu CHẠY HOÀN TẤT trong khoảng + phần in admin đang mở
//     điều kiện ⇒ giữ dòng CHƯA finish (kèm điều kiện còn thiếu, nút Chuyển finish).
//   · IDS: đúng các phần in truyền vào (kiểm lại trước khi ghi, trang admin tìm theo mã).
// Tem quy về phần in như mọi màn theo tem (`PIN_CUA_TEM`: lệnh gom set cũ ⇒ phần in đầu; tem 13 ⇒ đợt của tem).
// Gửi 1 dòng (IPS), không `--` trong chuỗi SQL. Danh sách cache theo phiên bản dữ liệu (`utils/cacheDoc`).

const { query, withTransaction } = require('../../config/db');
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { nhoDoc } = require('../../utils/cacheDoc');
// `coOqcPllSql` (02/12/2026): tem OQC trả về Phân loại lỗi chưa phân loại lại ⇒ cũng là "chưa phân loại".
const { vaoSuaDuocSql, coOqcPllSql } = require('../../utils/choSua');
const { sqlKhopMa } = require('../../utils/maPhanIn');
const { AUDIT_FINISH, danhGiaFinish, ghiChuThieu, finishTuDongSql } = require('../../utils/dieuKienFinish');
const { soNgay } = require('../../utils/danhSachFinish');
const { conKcsSql, CON_OQC, notCancelledQc } = require('./quality.repository');
const { docMucTieu, PIN_CUA_TEM, LENH_DOT, PIN_INFO, JOIN_PIN, SLNV, coPhanLoaiLoi } = require('./danhSachFinish');
// Màn Finish / DONE ẩn phần in có OQC trước mốc OQC 100% (01/12/2026 — `utils/oqc100.js`).
const { boTruocOqc, pinTruocOqcSql, pinThangCu } = require('../../utils/oqc100');

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const T0 = `(($1::date)::timestamp ${VN})`;
const T1 = `(($2::date + 1)::timestamp ${VN})`;
const NGAY = (x) => `to_char((${x} ${VN})::date, 'YYYY-MM-DD')`;

// Dòng audit MỚI NHẤT của 1 cặp hành động cho mỗi phần in ứng viên (`ung`).
const moiNhat = (hanhDong) => `SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.hanh_dong, a.thoi_gian,
    a.gia_tri_moi->>'ly_do' AS ly_do, a.gia_tri_moi->>'loai_ngoai_le' AS loai_ngoai_le, a.gia_tri_moi->>'sl_dat' AS sl_dat_luc,
    a.gia_tri_moi->>'sldh' AS sldh_luc, a.gia_tri_moi->>'ghi_chu' AS ghi_chu, a.gia_tri_moi->>'tu' AS tu,
    a.gia_tri_moi->>'nguoi_tu' AS nguoi_tu, nd.ho_ten
  FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
  WHERE a.ten_bang = '${AUDIT_FINISH}' AND a.hanh_dong IN (${hanhDong.map((h) => `'${h}'`).join(',')})
    AND a.id_ban_ghi IN (SELECT phan_in_id::text FROM ung)
  ORDER BY a.id_ban_ghi, a.thoi_gian DESC`;

// + phần in admin ĐANG mở điều kiện (dòng audit mới nhất là MO_DIEU_KIEN).
const MO_DANG_MO = `UNION SELECT x.id_ban_ghi::uuid FROM (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.hanh_dong FROM audit_log a
       WHERE a.ten_bang = '${AUDIT_FINISH}' AND a.hanh_dong IN ('MO_DIEU_KIEN', 'DONG_DIEU_KIEN')
       ORDER BY a.id_ban_ghi, a.thoi_gian DESC) x WHERE x.hanh_dong = 'MO_DIEU_KIEN'`;

// Tập ứng viên theo chế độ — mỗi chế độ chỉ dùng tham số của nó (Postgres báo lỗi tham số thừa không xác định kiểu).
//   CHUA = phần in VÀO Chưa finish ngay khi XÁC NHẬN CHẠY: lệnh sống có phiếu (≠ HUY) bắt đầu trong khoảng, hoặc phiếu chạy
//   hoàn tất trong khoảng (+ admin đang mở). Chưa đủ 7 điều kiện ⇒ vẫn nằm đó, cột điều kiện báo còn thiếu gì.
const UNG = {
  FINISH: `SELECT ${PIN_CUA_TEM} AS phan_in_id FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE t.da_tich_giao AND t.trang_thai <> 'HUY' AND t.tg_tich_giao >= ${T0} AND t.tg_tich_giao < ${T1}
       AND ($3::boolean OR t.ma_tem NOT LIKE 'HT-%')
    UNION SELECT a.id_ban_ghi::uuid FROM audit_log a WHERE a.ten_bang = '${AUDIT_FINISH}' AND a.hanh_dong = 'CHUYEN_FINISH'
       AND a.thoi_gian >= ${T0} AND a.thoi_gian < ${T1}`,
  CHUA: `SELECT dv.phan_in_id FROM phieu_san_xuat ps
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
      JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ps.lenh_san_xuat_id JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id
     WHERE (ps.trang_thai = 'HOAN_TAT' AND ps.tg_kt >= ${T0} AND ps.tg_kt < ${T1})
        OR (ps.trang_thai <> 'HUY' AND ps.tg_bd >= ${T0} AND ps.tg_bd < ${T1})
    ${MO_DANG_MO}`,
  // CHUA_TAT_CA (17/12/2026, Danh sách chưa finish bấm "Xóa" ngày): MỌI phần in đã xác nhận chạy (lệnh sống, phiếu ≠ HUY) — mọi ngày.
  CHUA_TAT_CA: `SELECT dv.phan_in_id FROM phieu_san_xuat ps
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
      JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ps.lenh_san_xuat_id JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id
     WHERE ps.trang_thai <> 'HUY'
    ${MO_DANG_MO}`,
  // Trang admin Mở điều kiện finish: GIỮ tập cũ (chỉ phiếu chạy hoàn tất trong khoảng — chỉ phần in đã chạy hoàn tất mới mở được).
  CHUA_HT: `SELECT dv.phan_in_id FROM phieu_san_xuat ps JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ps.lenh_san_xuat_id
      JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id
     WHERE ps.trang_thai = 'HOAN_TAT' AND ps.tg_kt >= ${T0} AND ps.tg_kt < ${T1}
    ${MO_DANG_MO}`,
  // Báo cáo tổng finish (`modules/finish/baoCaoTongFinish.js`): đợt sống HẠN GIAO ≤ ngày cuối (tồn chưa finish chuyển tiếp)
  //   + phần in có thể finish trong khoảng (tem tích giao / Chuyển finish trong khoảng). Lọc đã / chưa ở nơi gọi.
  BAO_CAO: `SELECT v.phan_in_id FROM dot_vai_ve v WHERE v.trang_thai NOT IN ('DA_GOP','DA_HUY') AND v.han_giao_hang <= $2::date
    UNION SELECT ${PIN_CUA_TEM} FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     WHERE t.da_tich_giao AND t.trang_thai <> 'HUY' AND t.tg_tich_giao >= ${T0} AND t.tg_tich_giao < ${T1}
    UNION SELECT a.id_ban_ghi::uuid FROM audit_log a WHERE a.ten_bang = '${AUDIT_FINISH}' AND a.hanh_dong = 'CHUYEN_FINISH'
       AND a.thoi_gian >= ${T0} AND a.thoi_gian < ${T1}`,
  IDS: 'SELECT unnest($1::uuid[])',
};

// Lệnh "chạy xong" (dùng trong LATERAL gom phiếu của 1 lệnh): lệnh SAN_XUAT/HOAN_TAT, có phiếu HOÀN TẤT, không phiếu ĐANG CHẠY.
//   `l` = alias lệnh (có cột trang_thai), `p` = alias phiếu sản xuất đang gom. Dùng chung với Báo cáo tiến độ giao.
const lenhXongSql = (l, p) => `(${l}.trang_thai IN ('SAN_XUAT', 'HOAN_TAT') AND bool_or(${p}.trang_thai = 'HOAN_TAT') IS TRUE
  AND NOT COALESCE(bool_or(${p}.trang_thai = 'DANG_CHAY'), false))`;

async function sqlFinish(ung) {
  const chuyenTem = await chuyenTemSql();
  const pll = (await coPhanLoaiLoi())
    ? 'UNION ALL SELECT p.tem_id, COALESCE(p.updated_date, p.created_date) FROM phan_loai_loi p WHERE COALESCE(p.sl_huy_luc_luu, 0) > 0'
    : '';
  // Vải hư / thiếu gắn tem đã HỦY không tính (như `soPhanSlBs` / `getRun.printed_huy`). Nạp lười tránh vòng require.
  const coVaiTem = await require('../production/production.repository').vaiHuyCoCotTem();
  return `WITH ung AS MATERIALIZED (SELECT DISTINCT u.phan_in_id FROM (${ung}) u(phan_in_id) WHERE u.phan_in_id IS NOT NULL),
    lenh AS MATERIALIZED (
      SELECT DISTINCT dv.phan_in_id, ls.id, ls.trang_thai FROM ung JOIN dot_vai_ve dv ON dv.phan_in_id = ung.phan_in_id
        JOIN lenh_sx_dot_vai l ON l.dot_vai_ve_id = dv.id JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'),
    lx AS (
      SELECT lenh.phan_in_id, count(*)::int AS so_lenh, count(*) FILTER (WHERE NOT ph.xong)::int AS so_lenh_chua_xong,
             max(ph.tg_kt) AS tg_hoan_tat, max(ph.tg_bd) AS tg_chay, min(ph.tg_bd_dau) AS tg_chay_dau
        FROM lenh CROSS JOIN LATERAL (
          SELECT ${lenhXongSql('lenh', 'p')} AS xong,
                 max(p.tg_kt) FILTER (WHERE p.trang_thai = 'HOAN_TAT') AS tg_kt,
                 max(p.tg_bd) FILTER (WHERE p.trang_thai <> 'HUY') AS tg_bd,
                 min(p.tg_bd) FILTER (WHERE p.trang_thai <> 'HUY') AS tg_bd_dau
            FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = lenh.id) ph
       GROUP BY lenh.phan_in_id),
    ta AS MATERIALIZED (
      SELECT z.* FROM (SELECT t.id, t.so_luong, t.sl_chenh_lech, t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat,
            t.sl_sua_huy, t.sl_oqc_dat, t.sl_sua_tach, t.tem_goc_id, t.cong_doan_dau, t.da_tich_giao, t.tg_tich_giao, t.created_date,
            ${chuyenTem} AS chuyen_id, ${PIN_CUA_TEM} AS phan_in_id
          FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
         WHERE t.trang_thai <> 'HUY' AND ${LENH_DOT} IN (SELECT id FROM lenh) OFFSET 0) z
       WHERE z.phan_in_id IN (SELECT phan_in_id FROM ung)),
    ag AS (
      SELECT t.phan_in_id, count(*)::int AS so_tem, sum(COALESCE(t.so_luong, 0))::int AS slin,
        sum(GREATEST(${conKcsSql('t.')}, 0))::int AS con_kcs,
        count(*) FILTER (WHERE t.tem_goc_id IS NULL AND (t.sl_kcs_sua + t.sl_kcs_huy) > 0 AND (NOT ${vaoSuaDuocSql('t')} OR ${coOqcPllSql('t')}))::int AS chua_phan_loai,
        sum(GREATEST(t.sl_kcs_sua - t.sl_sua_dat - t.sl_sua_huy, 0))::int AS con_sua,
        sum(GREATEST(${CON_OQC}, 0))::int AS con_oqc,
        count(*) FILTER (WHERE COALESCE(t.sl_oqc_dat, 0) > 0 AND NOT t.da_tich_giao)::int AS chua_tich,
        COALESCE(sum(t.sl_oqc_dat) FILTER (WHERE t.da_tich_giao), 0)::int AS sl_dat,
        max(t.tg_tich_giao) FILTER (WHERE t.da_tich_giao) AS tg_tich,
        sum(CASE WHEN t.tem_goc_id IS NULL THEN t.sl_kcs_sua + t.sl_kcs_huy ELSE 0 END)::int AS ton_cuoi,
        sum(t.sl_sua_dat)::int AS sua_dat,
        sum(t.sl_sua_huy + CASE WHEN t.tem_goc_id IS NULL THEN t.sl_kcs_huy ELSE 0 END)::int AS sua_huy
        FROM ta t GROUP BY t.phan_in_id),
    ch AS (
      SELECT DISTINCT ON (t.phan_in_id) t.phan_in_id, jsonb_build_array(jsonb_build_object('ma_chuyen', cs.ma_chuyen,
               'ten_chuyen', cs.ten_chuyen, 'ma_loai_chuyen', lc.ma_loai)) AS chuyen, cs.ma_chuyen
        FROM ta t JOIN chuyen_san_xuat cs ON cs.id = t.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
       ORDER BY t.phan_in_id, (t.tem_goc_id IS NULL) DESC, t.created_date DESC NULLS LAST, t.id DESC),
    kq AS (
      SELECT ta.phan_in_id, max(e.tg) AS tg FROM ta JOIN (
          SELECT s.tem_id, s.created_date AS tg FROM sua s WHERE ${notCancelledQc('s', 'sua')} ${pll}
        ) e ON e.tem_id = ta.id GROUP BY ta.phan_in_id),
    vv AS (
      SELECT COALESCE(v.lenh_san_xuat_id, vps.lenh_san_xuat_id) AS lenh_id, v.phan_in_id,
             COALESCE(sum(v.so_luong) FILTER (WHERE COALESCE(v.loai, 'HUY') = 'HUY'), 0)::int AS hu,
             COALESCE(sum(v.so_luong) FILTER (WHERE v.loai = 'THIEU'), 0)::int AS thieu
        FROM vai_huy v LEFT JOIN phieu_san_xuat vps ON vps.id = v.phieu_san_xuat_id
        ${coVaiTem ? "LEFT JOIN tem vt ON vt.id = v.tem_id WHERE vt.trang_thai IS DISTINCT FROM 'HUY'" : ''} GROUP BY 1, 2),
    vh AS (
      SELECT lenh.phan_in_id, sum(vv.hu)::int AS vai_hu, sum(vv.thieu)::int AS vai_thieu
        FROM vv JOIN lenh ON lenh.id = vv.lenh_id AND (vv.phan_in_id IS NULL OR vv.phan_in_id = lenh.phan_in_id)
       GROUP BY lenh.phan_in_id),
    tc AS (${moiNhat(['CHUYEN_FINISH', 'HUY_CHUYEN_FINISH'])}),
    md AS (${moiNhat(['MO_DIEU_KIEN', 'DONG_DIEU_KIEN'])}),
    cb AS (${moiNhat(['CHO_BO_SUNG', 'BO_CHO_BO_SUNG', 'CHUYEN_FINISH'])})
    SELECT ung.phan_in_id, ${PIN_INFO}, pin.luong_sx, ${SLNV('pin.id')} AS slnv,
      COALESCE(lx.so_lenh, 0) AS so_lenh, COALESCE(lx.so_lenh_chua_xong, 0) AS so_lenh_chua_xong,
      lx.tg_hoan_tat, lx.tg_chay_dau, ${NGAY('lx.tg_hoan_tat')} AS ngay_hoan_tat, ${NGAY('lx.tg_chay')} AS ngay_chay,
      COALESCE(ag.so_tem, 0) AS so_tem, COALESCE(ag.slin, 0) AS slin,
      COALESCE(vh.vai_thieu, 0) AS vai_thieu, COALESCE(vh.vai_hu, 0) AS vai_hu, COALESCE(ag.con_kcs, 0) AS con_kcs,
      COALESCE(ag.chua_phan_loai, 0) AS chua_phan_loai, COALESCE(ag.con_sua, 0) AS con_sua, COALESCE(ag.con_oqc, 0) AS con_oqc,
      COALESCE(ag.chua_tich, 0) AS chua_tich, COALESCE(ag.sl_dat, 0) AS sl_dat, ag.tg_tich, ${NGAY('ag.tg_tich')} AS ngay_tich,
      COALESCE(ag.ton_cuoi, 0) AS ton_cuoi, COALESCE(ag.sua_dat, 0) AS sua_dat, COALESCE(ag.sua_huy, 0) AS sua_huy,
      COALESCE(ch.chuyen, '[]') AS chuyen, ch.ma_chuyen,
      to_char((SELECT min(hv.han_giao_hang) FROM dot_vai_ve hv WHERE hv.phan_in_id = ung.phan_in_id
        AND hv.trang_thai NOT IN ('DA_GOP', 'DA_HUY')), 'YYYY-MM-DD') AS han_giao_hang,
      (SELECT string_agg(DISTINCT nv.nha_gia_cong, ', ') FROM dot_vai_ve nv WHERE nv.phan_in_id = ung.phan_in_id
        AND nv.trang_thai NOT IN ('DA_GOP', 'DA_HUY') AND nv.nha_gia_cong IS NOT NULL) AS nha_gia_cong,
      ${NGAY('kq.tg')} AS ngay_cap_nhat_ket_qua,
      CASE WHEN tc.hanh_dong = 'CHUYEN_FINISH' THEN jsonb_build_object('tg', tc.thoi_gian, 'ngay', ${NGAY('tc.thoi_gian')},
        'ly_do', tc.ly_do, 'nguoi', tc.ho_ten, 'loai_ngoai_le', tc.loai_ngoai_le, 'sl_dat', tc.sl_dat_luc, 'sldh', tc.sldh_luc) END AS chuyen_finish,
      CASE WHEN md.hanh_dong = 'MO_DIEU_KIEN' THEN jsonb_build_object('tg', md.thoi_gian, 'ly_do', md.ly_do,
        'nguoi', md.ho_ten) END AS mo_dieu_kien,
      CASE WHEN cb.hanh_dong = 'CHO_BO_SUNG' THEN jsonb_build_object('tg', COALESCE(cb.tu::timestamptz, cb.thoi_gian),
        'nguoi', COALESCE(cb.nguoi_tu, cb.ho_ten), 'ghi_chu', cb.ghi_chu) END AS cho_bo_sung
    FROM ung JOIN phan_in pin ON pin.id = ung.phan_in_id ${JOIN_PIN}
    LEFT JOIN lx ON lx.phan_in_id = ung.phan_in_id LEFT JOIN ag ON ag.phan_in_id = ung.phan_in_id
    LEFT JOIN ch ON ch.phan_in_id = ung.phan_in_id LEFT JOIN kq ON kq.phan_in_id = ung.phan_in_id
    LEFT JOIN vh ON vh.phan_in_id = ung.phan_in_id
    LEFT JOIN tc ON tc.id_ban_ghi = ung.phan_in_id::text LEFT JOIN md ON md.id_ban_ghi = ung.phan_in_id::text
    LEFT JOIN cb ON cb.id_ban_ghi = ung.phan_in_id::text
    WHERE pin.dang_hoat_dong`;
}

// Đọc + chấm điểm. `db` = client trong transaction (kiểm lại trước khi ghi) hoặc mặc định pool.
async function docFinish({ cheDo, tuNgay, denNgay, gomHeThong = false, ids = [] }, db = { query }) {
  const ma = UNG[cheDo] ? cheDo : 'FINISH';
  if (ma === 'IDS' && !ids.length) return [];
  // FINISH: $1 $2 $3 · CHUA / CHUA_HT: $1 $2 · IDS: $1 · CHUA_TAT_CA: không tham số.
  const thamSo = ma === 'IDS' ? [ids] : ma === 'FINISH' ? [tuNgay, denNgay, !!gomHeThong]
    : ma === 'CHUA_TAT_CA' ? [] : [tuNgay, denNgay];
  const sql = await sqlFinish(UNG[ma]);
  const { rows } = await db.query(sql.replace(/\s+/g, ' '), thamSo);
  // `mo_dieu_kien` SQL = {tg, ly_do, nguoi} | null ⇒ giữ ở `mo_dieu_kien_info`; `danhGiaFinish` đặt lại thành true/false.
  // `cho_bo_sung` = {tg, nguoi, ghi_chu} | null — đã finish thì hết chờ.
  return rows.map((r) => {
    const kq = danhGiaFinish(r);
    return { ...r, mo_dieu_kien_info: r.mo_dieu_kien || null, ...kq, cho_bo_sung: kq.finish ? null : (r.cho_bo_sung || null) };
  });
}

// Dòng hiển thị (giữ đủ cột của tờ "DANH SÁCH FINISH" như bản cũ): `ngay` = ngày finish (chế độ FINISH) hoặc ngày chạy hoàn
//   tất gần nhất (chế độ CHUA) · Sgiao = SL đạt đã tích giao · SL còn lại = chờ sửa.
//   Chưa finish (CHUA): đã chạy hoàn tất ⇒ ngày hoàn tất gần nhất · còn lệnh đang chạy ⇒ ngày xác nhận chạy gần nhất.
function dongHienThi(r, cheDo) {
  const ngay = cheDo === 'CHUA' || cheDo === 'CHUA_TAT_CA' ? ((r.dk && r.dk.CHAY) || !r.ngay_chay ? r.ngay_hoan_tat : r.ngay_chay)
    : cheDo === 'CHUA_HT' ? r.ngay_hoan_tat : r.ngay_finish;
  const tay = r.chuyen_finish;
  return {
    ...r,
    ngay,
    sgiao: r.sl_dat,
    sl_con_lai: r.con_sua,
    chenh_lech: (Number(r.sl_dat) || 0) - (Number(r.so_luong_don_hang) || 0),
    so_ngay_ton_dong: soNgay(ngay, r.han_giao_hang),
    ghi_chu: r.finish
      ? (tay ? `Chuyển finish${tay.nguoi ? ` (${tay.nguoi})` : ''}: ${tay.ly_do || ''}` : '')
      : ghiChuThieu(r, r),
  };
}

const sapXep = (a, b) => {
  const k = (r) => [r.ngay || '', r.ten_khach_hang || '', r.ma_don_hang || '', r.ma_hang || '', r.ma_phan || ''];
  const x = k(a); const y = k(b);
  for (let i = 0; i < x.length; i += 1) { const c = x[i].localeCompare(y[i], 'vi'); if (c) return c; }
  return 0;
};

// Danh sách cho modal (chế độ FINISH | CHUA) + khối MỤC TIÊU của ngày tiêu đề (giữ như bản cũ).
//   `tatCa` (chỉ CHUA): bỏ khoảng ngày — mọi phần in đã xác nhận chạy mà chưa finish; mục tiêu theo `denNgay` (hôm nay).
function danhSachFinishPhanIn(tuNgay, denNgay, gomHeThong = false, cheDo = 'FINISH', tatCa = false) {
  const cd = cheDo === 'CHUA' ? (tatCa ? 'CHUA_TAT_CA' : 'CHUA') : 'FINISH';
  return nhoDoc('danh-sach-finish-7dk', { tuNgay: cd === 'CHUA_TAT_CA' ? '' : tuNgay, denNgay, he: gomHeThong ? 1 : 0, cd }, async () => {
    const [rows, mucTieu] = await Promise.all([docFinish({ cheDo: cd, tuNgay, denNgay, gomHeThong }).then(boTruocOqc),
      docMucTieu(denNgay).then(boTruocOqc)]);
    const giu = cd !== 'FINISH'
      ? rows.filter((r) => !r.finish)
      : rows.filter((r) => r.finish && r.ngay_finish && r.ngay_finish >= tuNgay && r.ngay_finish <= denNgay);
    // Chốt Finish (Lead time V.1 — finish → DONE ≤ 8 giờ HC): chỉ danh sách ĐÃ finish. require muộn: doneDelivery cần module này.
    if (cd === 'FINISH') await require('../delivery/doneDelivery').ganChotFinish(giu);
    return {
      meta: { tu_ngay: cd === 'CHUA_TAT_CA' ? null : tuNgay, den_ngay: denNgay, ngay_tieu_de: denNgay, gom_he_thong: !!gomHeThong,
        che_do: cd === 'CHUA_TAT_CA' ? 'CHUA' : cd, tat_ca: cd === 'CHUA_TAT_CA' },
      nguon: 'SX',
      items: giu.map((r) => dongHienThi(r, cd)).sort(sapXep),
      muc_tieu: mucTieu.map((r) => ({ ...r, so_luong_don_hang: Number(r.so_luong_don_hang) || 0, slnv: Number(r.slnv) || 0 })),
    };
  }, 15000);
}

// CHƯA FINISH — TẤT CẢ THEO LƯỢT (22/12/2026, người dùng: "nhiều quá thì tải dữ liệu lên từ từ"): cùng tập + cùng dòng với
//   `danhSachFinishPhanIn(…, 'CHUA', tatCa=true)` nhưng chia lượt (`finish/baoCaoTongFinish.theoLo`): tập mã phần in chụp 1 lần
//   (`stamp`), mỗi lượt chấm 7 điều kiện (`docFinish` IDS) cho phần in của lượt rồi giữ dòng chưa finish. Lượt 0 kèm khối MỤC TIÊU.
//   FE ghép các lượt rồi xếp lại như `sapXep`. Cache theo phiên bản dữ liệu (chuyển finish xong tải lại thấy ngay).
async function danhSachChuaFinishLo(denNgay, { lo, stamp } = {}) {
  const { theoLo } = require('../finish/baoCaoTongFinish'); // muộn: baoCaoTongFinish cần module này
  const kq = await theoLo({
    nhom: 'ds-chua-finish-tat-ca', tu: '', den: denNgay, lo, coLo: 3000, stamp, ttl: 15000, boQuaPhienBan: false,
    docIds: async () => boTruocOqc((await query(SAP_IDS(UNG.CHUA_TAT_CA))).rows.map((r) => String(r.id))),
    dung: async (ids) => (ids.length ? (await docFinish({ cheDo: 'IDS', ids })).filter((r) => !r.finish)
      .map((r) => dongHienThi(r, 'CHUA_TAT_CA')) : []),
  });
  const mucTieu = kq.lo === 0 ? await boTruocOqc(await docMucTieu(denNgay)) : [];
  return {
    meta: { tu_ngay: null, den_ngay: denNgay, ngay_tieu_de: denNgay, gom_he_thong: false, che_do: 'CHUA', tat_ca: true },
    nguon: 'SX', items: kq.items, lo: kq.lo, so_lo: kq.so_lo, stamp: kq.stamp, so_ung_vien: kq.so_ung_vien,
    muc_tieu: mucTieu.map((r) => ({ ...r, so_luong_don_hang: Number(r.so_luong_don_hang) || 0, slnv: Number(r.slnv) || 0 })),
  };
}

// MỤC TIÊU FINISH CỦA 1 NGÀY — đủ cột như danh sách (21/12/2026, sheet "Mục tiêu finish" trong Excel Danh sách đã / chưa finish):
//   tập = khối MỤC TIÊU của màn (`docMucTieu`: phần in có đợt sống hạn giao đúng `ngay`), mỗi phần in chấm 7 điều kiện như danh
//   sách (`docFinish` IDS) ⇒ dòng hiển thị (finish ⇒ ngày finish, chưa ⇒ điều kiện thiếu ở Ghi chú). Sắp như danh sách.
function mucTieuFinish(ngay) {
  return nhoDoc('muc-tieu-finish', { ngay }, async () => {
    const ids = (await boTruocOqc(await docMucTieu(ngay))).map((r) => String(r.phan_in_id));
    if (!ids.length) return [];
    const rows = await docFinish({ cheDo: 'IDS', ids });
    return rows.map((r) => dongHienThi(r, r.finish ? 'FINISH' : 'CHUA')).sort(sapXep);
  }, 15000);
}

// SỬA TRỄ HẠN (21/12/2026 — nút "Sửa trễ hạn (N)" của Danh sách chưa finish, để hối sửa cho kịp finish):
//   tem đang ở trạm Sửa (đúng danh sách màn Sửa — `quality.service.listSuaCandidates`, cùng mốc vào + SLA giờ hành chánh)
//   mà ĐÃ QUÁ SLA (`utils/sla.slaStatus` = NGHEN — dòng đỏ ở màn Sửa), thuộc phần in CHƯA finish (chấm 7 điều kiện `docFinish`).
//   Phần in của tem = `PIN_CUA_TEM` (như mọi số của danh sách finish). Trễ nhất trước.
function suaTreHan() {
  return nhoDoc('sua-tre-han', {}, async () => {
    const { slaStatus } = require('../../utils/sla');
    const now = Date.now();
    const tre = (await require('./quality.service').listSuaCandidates({}))
      .map((r) => ({ ...r, phut_o: r.tg_vao ? Math.floor((now - new Date(r.tg_vao).getTime()) / 60000) : 0 }))
      .filter((r) => slaStatus(r.phut_o, r.sla_phut, r.canh_bao_truoc_phut) === 'NGHEN');
    if (!tre.length) return [];
    const { rows: pins } = await query(`SELECT t.id AS tem_id, ${PIN_CUA_TEM} AS phan_in_id FROM tem t
      JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
      WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' '), [tre.map((r) => r.tem_id)]);
    const pinCuaTem = new Map(pins.map((x) => [String(x.tem_id), x.phan_in_id && String(x.phan_in_id)]));
    const ids = await boTruocOqc([...new Set(pins.map((x) => x.phan_in_id && String(x.phan_in_id)).filter(Boolean))]);
    if (!ids.length) return [];
    const chua = new Map((await docFinish({ cheDo: 'IDS', ids })).filter((f) => !f.finish).map((f) => [String(f.phan_in_id), f]));
    return tre.map((r) => {
      const f = chua.get(pinCuaTem.get(String(r.tem_id)));
      if (!f) return null;
      return {
        tem_id: r.tem_id, ma_tem: r.ma_tem, dang_sua: Number(r.con_sua) || 0, con_sua_tong: Number(r.con_sua_tong ?? r.con_sua) || 0,
        tg_vao: r.tg_vao, sla_phut: Number(r.sla_phut) || 0, phut_o: r.phut_o, phut_tre: r.phut_o - (Number(r.sla_phut) || 0),
        nha_gia_cong: r.nha_gia_cong || null, ca: r.ca || null,
        phan_in_id: f.phan_in_id, ten_khach_hang: f.ten_khach_hang, ma_don_hang: f.ma_don_hang, ma_hang: f.ma_hang,
        ma_phan: f.ma_phan, mau_vai: f.mau_vai, so_luong_don_hang: f.so_luong_don_hang, han_giao_hang: f.han_giao_hang,
      };
    }).filter(Boolean).sort((a, b) => b.phut_tre - a.phut_tre);
  }, 15000);
}

// ─── NGUỒN SĨ SỐ TRẠM FINISH (17/12/2026 — dải "Theo dõi" của Danh sách chưa / đã finish, `utils/siSoTram.js MAN.FINISH`):
//   1 dòng / phần in đã xác nhận chạy (tập `CHUA_TAT_CA`): VÀO = phiếu xác nhận chạy ĐẦU TIÊN (lệnh sống, phiếu ≠ HUY) · RA = lúc
//   finish — Chuyển finish tay ⇒ giờ bấm; tự động (gương SQL `finishTuDongSql`) ⇒ giờ tích tem giao muộn nhất; chưa finish ⇒ NULL.
//   Finish tính theo HIỆN TẠI (như danh sách) ⇒ phần in từng finish rồi có đợt mới (lệnh mới chưa chạy) coi như chưa finish.
//   Mốc ra sớm hơn mốc vào (dữ liệu lệch) ⇒ kẹp bằng mốc vào. Cột phụ theo khuôn `siSoTram.gomTheo`.
async function nguonSiSoFinish() {
  const f = await sqlFinish(UNG.CHUA_TAT_CA);
  const thangCu = [...await pinThangCu()]; // mã uuid từ DB ⇒ chèn thẳng an toàn
  return `SELECT f.phan_in_id, f.tg_chay_dau AS tg_vao,
      CASE WHEN f.chuyen_finish IS NOT NULL THEN GREATEST((f.chuyen_finish->>'tg')::timestamptz, f.tg_chay_dau)
           WHEN ${finishTuDongSql('f')} THEN GREATEST(f.tg_tich, f.tg_chay_dau) END AS tg_ra,
      NULL::text AS ma_lenh_san_xuat, f.chuyen->0->>'ten_chuyen' AS ten_chuyen, NULL::text AS ma_tem, f.ma_chuyen,
      f.chuyen->0->>'ma_loai_chuyen' AS ma_loai_chuyen, NULL::date AS ngay_ke_hoach, NULL::timestamptz AS ngay_release
    FROM (${f}) f WHERE f.phan_in_id NOT IN (${pinTruocOqcSql()})
      AND NOT (f.phan_in_id = ANY('{${thangCu.join(',')}}'::uuid[]))`;
}

// ─── TẢI DẦN (17/12/2026): tập ứng viên báo cáo dạng DANH SÁCH MÃ đã xếp (khách → đơn → code phần) để Báo cáo tổng finish /
//   DONE chia lượt (`finish/baoCaoTongFinish.theoLo`). `idsUngVien` = đúng tập `UNG[cheDo]` của `docFinish`.
// Xếp trong CÙNG câu với tập (đo prod 17/12: 1 câu 0,7 s · lấy mã rồi gửi lại 12 nghìn mã để xếp 2 s).
const SAP_IDS = (nguon) => `SELECT pin.id FROM (${nguon}) u(phan_in_id) JOIN phan_in pin ON pin.id = u.phan_in_id ${JOIN_PIN}
  WHERE pin.dang_hoat_dong ORDER BY kh.ten_khach_hang, dh.ma_don_hang, pin.ma_phan, pin.id`.replace(/\s+/g, ' ');
async function idsSapXep(ids) {
  const ds = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!ds.length) return [];
  const { rows } = await query(SAP_IDS('SELECT DISTINCT unnest($1::uuid[])'), [ds]);
  return rows.map((r) => String(r.id));
}
// `them` = mã phần in thêm vào tập (vd ứng viên DONE) — cùng câu, cùng thứ tự xếp.
async function idsUngVien(cheDo, tuNgay, denNgay, them = []) {
  if (cheDo !== 'BAO_CAO') throw new Error('idsUngVien chỉ hỗ trợ BAO_CAO');
  const { rows } = await query(SAP_IDS(`${UNG.BAO_CAO} UNION SELECT unnest($3::uuid[])`),
    [tuNgay, denNgay, [...new Set((them || []).filter(Boolean).map(String))]]);
  return rows.map((r) => String(r.id));
}

// ─── Trang admin "Mở điều kiện finish": theo khoảng ngày chạy hoàn tất (như chế độ CHUA) hoặc TÌM theo code phần / TDTHĐH
//   (mọi trạng thái — để thấy cả phần in đã Chuyển finish mà hủy). Tìm ≤ 100 phần in.
async function danhSachMoDieuKien({ tuNgay, denNgay, q }) {
  const tim = String(q || '').trim();
  if (tim.length >= 3) {
    const { rows } = await query(`SELECT pin.id FROM phan_in pin WHERE pin.dang_hoat_dong
      AND (pin.ma_phan ILIKE $1 OR ${sqlKhopMa('pin.barcode', '$2')}) ORDER BY pin.ma_phan LIMIT 100`.replace(/\s+/g, ' '),
    [`%${tim.replace(/[%_\\]/g, (c) => `\\${c}`)}%`, tim]);
    const items = await docFinish({ cheDo: 'IDS', ids: rows.map((r) => r.id) });
    return { items: items.map((r) => dongHienThi(r, 'CHUA_HT')).sort(sapXep), tim: true };
  }
  const items = (await docFinish({ cheDo: 'CHUA_HT', tuNgay, denNgay })).filter((r) => !r.finish);
  return { items: items.map((r) => dongHienThi(r, 'CHUA_HT')).sort(sapXep), tim: false };
}

// ─── GHI ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const chuanLyDo = (lyDo) => {
  const s = String(lyDo || '').trim();
  if (!s) throw new AppError('Nhập lý do', { status: 422, errorCode: 'NO_LY_DO' });
  if (s.length > 500) throw new AppError('Lý do tối đa 500 ký tự', { status: 422, errorCode: 'LY_DO_QUA_DAI' });
  return s;
};

// Khóa theo phần in (2 người bấm cùng lúc) rồi đọc LẠI trạng thái trong transaction trước khi ghi.
async function trongKhoa(phanInId, fn) {
  return withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('finish:' || $1::text))", [phanInId]);
    const [r] = await docFinish({ cheDo: 'IDS', ids: [phanInId] }, client);
    if (!r) throw new AppError('Không tìm thấy phần in (hoặc đã bị hủy)', { status: 404, errorCode: 'NOT_FOUND' });
    return fn(client, r);
  });
}

// ⚠ `clock_timestamp()` (không phải CURRENT_TIMESTAMP = giờ ĐẦU transaction): trạng thái = dòng MỚI NHẤT theo `thoi_gian`,
//   2 dòng cùng giờ thì không phân được dòng nào sau.
async function ghiAudit(client, phanInId, hanhDong, giaTriMoi, actorId) {
  await client.query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    VALUES ($1, $2, $3, $4::jsonb, $5, clock_timestamp(), $5)`.replace(/\s+/g, ' '),
  [AUDIT_FINISH, String(phanInId), hanhDong, JSON.stringify(giaTriMoi), actorId]);
}

const daDoi = () => sockets.emit('quality:updated', { finish: true });

// Ảnh chụp số lúc ghi (để tra lại vì sao được chuyển).
const anhChup = (r) => ({
  ma_phan: r.ma_phan, sl_dat: Number(r.sl_dat) || 0, sldh: Number(r.so_luong_don_hang) || 0, thieu: r.thieu,
  so_lenh: r.so_lenh, con_kcs: r.con_kcs, chua_phan_loai: r.chua_phan_loai, con_sua: r.con_sua, con_oqc: r.con_oqc,
  chua_tich: r.chua_tich,
});

// "Chuyển finish" — người dùng (quyền ở route) bấm ở modal Danh sách finish, chế độ Chưa finish.
async function chuyenFinish(phanInId, lyDo, actorId) {
  const ly = chuanLyDo(lyDo);
  const kq = await trongKhoa(phanInId, async (client, r) => {
    if (r.finish) throw new AppError(`Phần in ${r.ma_phan} đã finish`, { status: 409, errorCode: 'DA_FINISH' });
    if (!r.duoc_chuyen) {
      throw new AppError(`Chưa đủ điều kiện chuyển finish: ${ghiChuThieu(r, r) || 'chưa chạy hoàn tất'}`,
        { status: 409, errorCode: 'CHUA_DU_DIEU_KIEN', details: r.thieu });
    }
    await ghiAudit(client, phanInId, 'CHUYEN_FINISH',
      { ly_do: ly, mo_dieu_kien: !!r.mo_dieu_kien, loai_ngoai_le: r.loai_ngoai_le, ...anhChup(r) }, actorId);
    return { phan_in_id: phanInId, ma_phan: r.ma_phan };
  });
  daDoi();
  return kq;
}

// Admin: hủy 1 lần Chuyển finish (phần in về tính theo điều kiện).
async function huyChuyenFinish(phanInId, lyDo, actorId) {
  const ly = chuanLyDo(lyDo);
  const kq = await trongKhoa(phanInId, async (client, r) => {
    if (!r.chuyen_finish) throw new AppError('Phần in không được chuyển finish tay', { status: 409, errorCode: 'KHONG_CHUYEN_TAY' });
    await ghiAudit(client, phanInId, 'HUY_CHUYEN_FINISH', { ly_do: ly, ma_phan: r.ma_phan, chuyen_luc: r.chuyen_finish.tg }, actorId);
    return { phan_in_id: phanInId, ma_phan: r.ma_phan };
  });
  daDoi();
  return kq;
}

// Admin: mở / đóng điều kiện — mở ⇒ người dùng bấm được Chuyển finish chỉ cần đã chạy hoàn tất.
async function datMoDieuKien(phanInId, mo, lyDo, actorId) {
  const ly = chuanLyDo(lyDo);
  const kq = await trongKhoa(phanInId, async (client, r) => {
    if (mo) {
      if (r.finish) throw new AppError(`Phần in ${r.ma_phan} đã finish`, { status: 409, errorCode: 'DA_FINISH' });
      if (!r.dk.CHAY) {
        throw new AppError(`Phần in ${r.ma_phan} chưa xác nhận chạy hoàn tất — chưa mở được`,
          { status: 409, errorCode: 'CHUA_CHAY_HOAN_TAT' });
      }
      if (r.mo_dieu_kien) throw new AppError('Phần in đang mở điều kiện rồi', { status: 409, errorCode: 'DA_MO' });
    } else if (!r.mo_dieu_kien) throw new AppError('Phần in đang không mở điều kiện', { status: 409, errorCode: 'CHUA_MO' });
    await ghiAudit(client, phanInId, mo ? 'MO_DIEU_KIEN' : 'DONG_DIEU_KIEN', { ly_do: ly, ...anhChup(r) }, actorId);
    return { phan_in_id: phanInId, ma_phan: r.ma_phan, mo: !!mo };
  });
  daDoi();
  return kq;
}

// "CHỜ BỔ SUNG" (26/12/2026) — đánh dấu / gỡ / sửa ghi chú cho 1 hoặc NHIỀU phần in chưa finish (luật ở đầu `utils/dieuKienFinish`).
//   `ghiChu` không gửi ⇒ giữ ghi chú cũ, gửi rỗng ⇒ xóa. Sửa ghi chú giữ người + giờ tiếp nhận đầu (`tu`, `nguoi_tu`).
//   Phần in đã finish / không tìm thấy ⇒ bỏ qua và báo lại (không làm hỏng cả lượt). `conNua` = FE còn lô sau ⇒ chưa bắn socket.
const TOI_DA_CHO_BO_SUNG = 50;
async function datChoBoSung(phanInIds, { cho = true, ghiChu, conNua = false } = {}, actorId) {
  const ids = [...new Set((phanInIds || []).map((x) => String(x).toLowerCase()))].sort();
  if (!ids.length) throw new AppError('Chưa chọn phần in nào', { status: 422, errorCode: 'NO_PHAN_IN' });
  if (ids.length > TOI_DA_CHO_BO_SUNG) throw new AppError(`Tối đa ${TOI_DA_CHO_BO_SUNG} phần in mỗi lượt`, { status: 422, errorCode: 'QUA_NHIEU' });
  const coGhiChu = ghiChu !== undefined && ghiChu !== null;
  const gc = coGhiChu ? String(ghiChu).trim() : '';
  if (gc.length > 300) throw new AppError('Ghi chú tối đa 300 ký tự', { status: 422, errorCode: 'GHI_CHU_QUA_DAI' });
  const kq = await withTransaction(async (client) => {
    // Khóa cùng khóa với Chuyển finish, theo thứ tự mã ⇒ 2 người bấm chồng lô không khóa chéo.
    for (const id of ids) await client.query("SELECT pg_advisory_xact_lock(hashtext('finish:' || $1::text))", [id]);
    const theoId = new Map((await docFinish({ cheDo: 'IDS', ids }, client)).map((r) => [String(r.phan_in_id), r]));
    const ra = { doi: 0, giu_nguyen: 0, bo_qua: [] };
    for (const id of ids) {
      const r = theoId.get(id);
      if (!r || r.finish) { ra.bo_qua.push({ phan_in_id: id, ma_phan: r ? r.ma_phan : null, ly_do: r ? 'đã finish' : 'không tìm thấy' }); continue; }
      const cu = r.cho_bo_sung;
      const gcMoi = coGhiChu ? gc : ((cu && cu.ghi_chu) || '');
      if (cho ? (cu && gcMoi === (cu.ghi_chu || '')) : !cu) { ra.giu_nguyen += 1; continue; }
      await ghiAudit(client, id, cho ? 'CHO_BO_SUNG' : 'BO_CHO_BO_SUNG',
        { ...(gcMoi ? { ghi_chu: gcMoi } : {}), ...(cho && cu ? { tu: cu.tg, nguoi_tu: cu.nguoi } : {}), ...anhChup(r) }, actorId);
      ra.doi += 1;
    }
    return ra;
  });
  if (kq.doi && !conNua) daDoi();
  return kq;
}

module.exports = { datChoBoSung, lenhXongSql, nguonSiSoFinish, docFinish, idsUngVien, idsSapXep, danhSachFinishPhanIn, danhSachChuaFinishLo, mucTieuFinish, suaTreHan, danhSachMoDieuKien, chuyenFinish, huyChuyenFinish, datMoDieuKien };

'use strict';

// ─── BÁO CÁO TIẾN ĐỘ GIAO HÀNG (16/12/2026, người dùng chốt — trang *Giao hàng › Báo cáo tiến độ giao*) ────────────────────
// Đo tỉ lệ giao ĐÚNG HẠN: so HẠN GIAO (`dot_vai_ve.han_giao_hang`) với NGÀY IN PHIẾU GIAO (`giao_hang.ngay_giao` — in phiếu =
//   xác nhận giao, ngày giao luôn = ngày lập phiếu). Đơn vị đếm = 1 ĐỢT VẢI (mỗi đợt có hạn riêng).
//   · Đợt GIAO XONG = mọi lệnh sống của đợt đã chạy xong (`lenhXongSql`, như Finish) + không còn SL nào trong luồng chờ giao
//     (còn KCS + còn sửa + còn OQC + đạt chưa giao của tem = 0) + có ≥ 1 phiếu giao `DA_GIAO`. Ngày giao của đợt = PHIẾU CUỐI.
//     ⇒ ĐÚNG HẠN khi phiếu cuối ≤ hạn giao, TRỄ khi > hạn. Gom ngày / tuần / tháng theo NGÀY PHIẾU CUỐI (lọc khoảng theo ngày này).
//   · QUÁ HẠN CHƯA GIAO = chưa giao xong (kể cả đã giao một phần) mà hạn giao < hôm nay (giờ VN) — tách riêng, gom theo HẠN GIAO
//     (lọc khoảng theo hạn). Đợt chưa xong mà chưa tới hạn không vào báo cáo.
// Tem quy về đợt: tem của các lệnh chứa đợt; tem có `dot_vai_ve_id` (tem 13 / đợt của tem) thì chỉ thuộc đúng đợt đó. Lệnh gộp
//   nhiều đợt (cùng phần in) ⇒ tem không gắn đợt tính cho mọi đợt của lệnh (SL giao hiển thị có thể lặp giữa các đợt gộp).
// PHIẾU HỆ THỐNG (script dọn tồn — `ghi_chu` mở đầu `[HỆ THỐNG`, `DAU_HE_THONG` như Danh sách finish) không phải giao thật ⇒
//   mặc định KHÔNG tính: không đưa đợt vào kỳ, không làm ngày phiếu cuối. Đợt giao xong mà chỉ có phiếu hệ thống ⇒ bỏ khỏi báo cáo.
//   Bật `gomHeThong` ⇒ tính như phiếu thường.
// Đợt `DA_GOP` / `DA_HUY` không tính. Gửi 1 dòng (IPS).

const { query } = require('../../config/db');
const AppError = require('../../utils/AppError');
const { conKcsSql, CON_SUA, CON_OQC, CON_GIAO } = require('../quality/quality.repository');
const { lenhXongSql } = require('../quality/finishPhanIn');
const { DAU_HE_THONG } = require('../../utils/danhSachFinish');

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const HOM_NAY = `(now() ${VN})::date`;
const NGAY = (x) => `to_char(${x}, 'YYYY-MM-DD')`;
const DUNG_DOT = '(t.dot_vai_ve_id IS NULL OR t.dot_vai_ve_id = ld.dot_id)';
const PHIEU_THAT = '($3::boolean OR NOT COALESCE(gh.ghi_chu LIKE $4, false))'; // phiếu tính (bỏ phiếu hệ thống khi tắt)

const SQL = `
  WITH gk AS MATERIALIZED (
    SELECT DISTINCT x.dot_vai_ve_id AS dot_id
      FROM giao_hang gh JOIN giao_hang_tem gt ON gt.giao_hang_id = gh.id JOIN tem t ON t.id = gt.tem_id
      JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_sx_dot_vai x ON x.lenh_san_xuat_id = ps.lenh_san_xuat_id
     WHERE gh.trang_thai = 'DA_GIAO' AND gh.ngay_giao BETWEEN $1::date AND $2::date AND ${PHIEU_THAT}
       AND (t.dot_vai_ve_id IS NULL OR t.dot_vai_ve_id = x.dot_vai_ve_id)),
  ung AS MATERIALIZED (
    SELECT dv.id, dv.phan_in_id, dv.ma_dot_vai, dv.han_giao_hang, dv.so_luong_vai_ve, dv.nha_gia_cong
      FROM dot_vai_ve dv
     WHERE dv.trang_thai NOT IN ('DA_GOP', 'DA_HUY')
       AND (dv.id IN (SELECT dot_id FROM gk)
            OR (dv.han_giao_hang BETWEEN $1::date AND $2::date AND dv.han_giao_hang < ${HOM_NAY}))),
  ld AS MATERIALIZED (
    SELECT ung.id AS dot_id, ls.id AS lenh_id, ls.trang_thai
      FROM ung JOIN lenh_sx_dot_vai x ON x.dot_vai_ve_id = ung.id
      JOIN lenh_san_xuat ls ON ls.id = x.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'),
  lx AS (
    SELECT ld.dot_id, count(*)::int AS so_lenh, count(*) FILTER (WHERE NOT ph.xong)::int AS lenh_chua_xong
      FROM ld CROSS JOIN LATERAL (SELECT ${lenhXongSql('ld', 'p')} AS xong
                                    FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = ld.lenh_id) ph
     GROUP BY ld.dot_id),
  tt AS MATERIALIZED (
    SELECT ld.dot_id, t.id AS tem_id,
           GREATEST(${conKcsSql('t.')}, 0) + GREATEST(${CON_SUA}, 0) + GREATEST(${CON_OQC}, 0) + GREATEST(${CON_GIAO}, 0) AS con
      FROM ld JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ld.lenh_id JOIN tem t ON t.phieu_san_xuat_id = ps.id
     WHERE t.trang_thai <> 'HUY' AND ${DUNG_DOT}),
  tc AS (SELECT dot_id, sum(con)::int AS con_cho_giao FROM tt GROUP BY dot_id),
  gg AS (
    SELECT tt.dot_id, max(gh.ngay_giao) FILTER (WHERE ${PHIEU_THAT}) AS ngay_cuoi,
           min(gh.ngay_giao) FILTER (WHERE ${PHIEU_THAT}) AS ngay_dau,
           COALESCE(sum(gt.so_luong_giao) FILTER (WHERE ${PHIEU_THAT}), 0)::int AS sl_giao,
           count(DISTINCT gh.id) FILTER (WHERE ${PHIEU_THAT})::int AS so_phieu,
           count(DISTINCT gh.id) FILTER (WHERE NOT ${PHIEU_THAT})::int AS so_phieu_ht,
           string_agg(DISTINCT gh.ma_phieu_giao, ', ') FILTER (WHERE ${PHIEU_THAT}) AS ma_phieu
      FROM tt JOIN giao_hang_tem gt ON gt.tem_id = tt.tem_id
      JOIN giao_hang gh ON gh.id = gt.giao_hang_id AND gh.trang_thai = 'DA_GIAO'
     GROUP BY tt.dot_id)
  SELECT ung.id AS dot_id, ung.ma_dot_vai, ${NGAY('ung.han_giao_hang')} AS han_giao, ung.so_luong_vai_ve AS sl_vai,
         ung.nha_gia_cong, ${NGAY('gg.ngay_cuoi')} AS ngay_giao_cuoi, ${NGAY('gg.ngay_dau')} AS ngay_giao_dau,
         COALESCE(gg.sl_giao, 0) AS sl_giao, COALESCE(gg.so_phieu, 0) AS so_phieu, COALESCE(gg.so_phieu_ht, 0) AS so_phieu_ht, gg.ma_phieu,
         COALESCE(lx.so_lenh, 0) AS so_lenh, COALESCE(lx.lenh_chua_xong, 0) AS lenh_chua_xong,
         COALESCE(tc.con_cho_giao, 0) AS con_cho_giao, ${NGAY(HOM_NAY)} AS hom_nay,
         kh.ten_khach_hang, dh.ma_don_hang, dh.so_po, mh.ma_hang, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
         pin.mau_in, pin.tinh_chat_in
    FROM ung JOIN phan_in pin ON pin.id = ung.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN lx ON lx.dot_id = ung.id LEFT JOIN tc ON tc.dot_id = ung.id LEFT JOIN gg ON gg.dot_id = ung.id`
  .replace(/\s+/g, ' ');

const soNgay = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

// Chấm 1 đợt ⇒ { ket_qua: DUNG | TRE | KHONG_HAN | QUA_HAN, ngay_tinh } hoặc null (không vào báo cáo).
function chamDot(r, tuNgay, denNgay) {
  const xong = r.so_phieu + r.so_phieu_ht > 0 && r.so_lenh > 0 && r.lenh_chua_xong === 0 && r.con_cho_giao === 0;
  if (xong) {
    const ngay = r.ngay_giao_cuoi;
    if (!ngay) return null; // chỉ có phiếu hệ thống (đang tắt) ⇒ không phải giao thật
    if (ngay < tuNgay || ngay > denNgay) return null;
    if (!r.han_giao) return { ket_qua: 'KHONG_HAN', ngay_tinh: ngay, so_ngay_tre: null };
    const tre = soNgay(r.han_giao, ngay);
    return { ket_qua: tre > 0 ? 'TRE' : 'DUNG', ngay_tinh: ngay, so_ngay_tre: tre > 0 ? tre : 0 };
  }
  if (r.han_giao && r.han_giao < r.hom_nay && r.han_giao >= tuNgay && r.han_giao <= denNgay) {
    return { ket_qua: 'QUA_HAN', ngay_tinh: r.han_giao, so_ngay_tre: soNgay(r.han_giao, r.hom_nay) };
  }
  return null;
}

async function baoCaoTienDoGiao(q = {}) {
  const ngay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const tuNgay = ngay(q.tuNgay);
  const denNgay = ngay(q.denNgay);
  if (!tuNgay || !denNgay) throw new AppError('Chọn khoảng ngày', { status: 422, errorCode: 'THIEU_NGAY' });
  if (tuNgay > denNgay) throw new AppError('Từ ngày phải trước đến ngày', { status: 422, errorCode: 'SAI_NGAY' });
  if (soNgay(tuNgay, denNgay) > 400) throw new AppError('Khoảng ngày tối đa ~13 tháng', { status: 422, errorCode: 'KHOANG_DAI' });
  const gomHeThong = q.gomHeThong === true || q.gomHeThong === '1' || q.gomHeThong === 'true';
  const { rows } = await query(SQL, [tuNgay, denNgay, gomHeThong, DAU_HE_THONG]);
  const items = [];
  rows.forEach((r) => {
    ['sl_giao', 'so_phieu', 'so_phieu_ht', 'so_lenh', 'lenh_chua_xong', 'con_cho_giao'].forEach((k) => { r[k] = Number(r[k]) || 0; });
    const c = chamDot(r, tuNgay, denNgay);
    if (c) items.push({ ...r, ...c });
  });
  items.sort((a, b) => (a.ngay_tinh === b.ngay_tinh ? String(a.ma_dot_vai).localeCompare(String(b.ma_dot_vai))
    : a.ngay_tinh < b.ngay_tinh ? -1 : 1));
  return { tu_ngay: tuNgay, den_ngay: denNgay, gom_he_thong: gomHeThong, hom_nay: rows[0]?.hom_nay || null, items };
}

module.exports = { baoCaoTienDoGiao, chamDot };

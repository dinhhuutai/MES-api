'use strict';

// ─── BÁO CÁO KẾT QUẢ KIỂM HÀNG — đọc dữ liệu thô (02/10/2026) ─────────────────────────────────────
// Luật + cách gom: `utils/baoCaoKiemHang.js` (hàm thuần). Ở đây chỉ ĐỌC 1 câu:
//   MỌI lượt KCS chưa hủy xác nhận của các TEM có ít nhất 1 lượt trong khoảng ngày SX
//   [tuNgay 06:00 → denNgay+1 06:00) giờ VN — lượt ngoài kỳ của cùng tem cũng lấy (cờ `trong_ky`) để chia
//   phần hủy của phiếu Phân loại lỗi theo tem cho đúng. Kèm chuyền (phiếu → lệnh), phần in (gộp chuỗi),
//   người kiểm, tổng sửa/hủy đã phân loại của tem.
//   · Gửi 1 dòng (IPS), không `--` trong chuỗi SQL. Cache RAM 15s theo khoảng ngày.

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { nhoDoc } = require('../../utils/cacheDoc');
const { dungBaoCaoKiemHang } = require('../../utils/baoCaoKiemHang');

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const W0 = `(($1::date + time '06:00') ${VN})`;
const W1 = `(($2::date + 1 + time '06:00') ${VN})`;
const CHUA_HUY = `NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'kcs' AND a.hanh_dong = 'HUY_XAC_NHAN'
  AND a.id_ban_ghi = k.id::text)`;
// Bỏ lượt KCS do SCRIPT "hệ thống tự chạy đến giao" ghi (`ghi_chu` mở đầu `[HỆ THỐNG`, vd 14/11/2026 2.027 lượt ·
// 527.343 pcs trong 1 giây) — không phải kiểm thật; cùng luật Báo cáo sản xuất (`PHIEU_THAT`).
const LUOT_THAT = "COALESCE(k.ghi_chu, '') NOT LIKE '[HỆ THỐNG%'";

// Bảng Phân loại lỗi (mig 075) có thể chưa có ở môi trường cũ (vd THLA_TEST) ⇒ dò trước, thiếu thì coi như
// chưa phân loại (hư = sửa). Cache khi ĐÃ có bảng (chạy migration xong nhận ngay, khỏi restart).
let _coPll = false;
async function coPhanLoaiLoi() {
  if (_coPll) return true;
  const { rows } = await query(`SELECT count(*)::int n FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name IN ('phan_loai_loi', 'phan_loai_loi_ct')`.replace(/\s+/g, ' '));
  _coPll = rows[0].n === 2;
  return _coPll;
}

async function docLuot(tuNgay, denNgay) {
  // Thợ in / chuyền trưởng = phân công CỦA TEM (27/11/2026, người dùng chốt: lấy theo phân công lúc in tem, thợ kế hoạch
  //   không liên quan) — `PCT_*` (chốt lúc in / Sửa tem; tem cũ chưa chốt ⇒ phiếu). Luật chọn người ở `utils/thoIn.js`.
  const { PCT_LATERAL, PCT_CHUYEN_TRUONG, PCT_THO_IN } = require('./production.repository');
  // OQC trả về của tem (03/12/2026, "báo cáo CLSP có đánh dấu những lần trả về"): số lần tới hết kỳ + lỗi lần gần nhất + mốc lần
  //   đầu (lượt KCS sau mốc đó = KIỂM LẠI sau OQC trả về). Lượt KCS luôn nằm trên tem gốc.
  const { TRA_VE_OQC_TEM_SQL, LOAI_TRA_VE_OQC } = require('../quality/quality.repository');
  const TV = TRA_VE_OQC_TEM_SQL('t.id', W1);
  const pllSql = (await coPhanLoaiLoi())
    ? `LEFT JOIN LATERAL (SELECT sum(c.so_luong_sua)::int AS pll_sua, sum(c.so_luong_huy)::int AS pll_huy
      FROM phan_loai_loi p JOIN phan_loai_loi_ct c ON c.phan_loai_loi_id = p.id WHERE p.tem_id = k.tem_id) pll ON true`
    : 'LEFT JOIN LATERAL (SELECT NULL::int AS pll_sua, NULL::int AS pll_huy) pll ON true';
  const sql = `WITH tk AS (SELECT DISTINCT k.tem_id FROM kcs k WHERE k.created_date >= ${W0} AND k.created_date < ${W1} AND ${LUOT_THAT})
    SELECT k.id, k.tem_id, k.created_date AS tg_kiem, k.so_luong_dat, k.so_luong_loi, k.so_luong_huy,
      (k.created_date >= ${W0} AND k.created_date < ${W1}) AS trong_ky,
      to_char(((k.created_date ${VN}) - interval '6 hours')::date, 'YYYY-MM-DD') AS ngay_sx,
      t.ma_tem, ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
      nd.ho_ten AS nguoi_kiem, pll.pll_sua, pll.pll_huy,
      pi.ma_phan, pi.khach, pi.po, pi.ma_hang, pi.mau_vai, pi.kich_vai, pi.kich_phim,
      ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ${PCT_THO_IN(', ')} AS tho_in, NULL::text AS tho_in_kh,
      ${TV.so} AS so_lan_tra_ve, ${TV.loi} AS loi_tra_ve,
      (SELECT min(qtv.created_date) FROM qc_tra_ve qtv WHERE qtv.tem_id = t.id AND qtv.loai IN ${LOAI_TRA_VE_OQC}) AS tg_tra_ve_dau
    FROM kcs k JOIN tk ON tk.tem_id = k.tem_id
    JOIN tem t ON t.id = k.tem_id AND t.trang_thai <> 'HUY'
    LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    ${PCT_LATERAL}
    LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    LEFT JOIN nguoi_dung nd ON nd.id = k.created_by
    ${pllSql}
    LEFT JOIN LATERAL (SELECT string_agg(DISTINCT pin.ma_phan, ', ') AS ma_phan,
        string_agg(DISTINCT kh.ten_khach_hang, ', ') AS khach, string_agg(DISTINCT dh.ma_don_hang, ', ') AS po,
        string_agg(DISTINCT mh.ma_hang, ', ') AS ma_hang, string_agg(DISTINCT pin.mau_vai, ', ') AS mau_vai,
        string_agg(DISTINCT pin.kich_vai, ', ') AS kich_vai, string_agg(DISTINCT pin.kich_phim, ', ') AS kich_phim
      FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id JOIN phan_in pin ON pin.id = dv.phan_in_id
      LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
      LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)) pi ON true
    WHERE ${CHUA_HUY} AND ${LUOT_THAT}
    ORDER BY k.tem_id, k.created_date`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [tuNgay, denNgay]);
  return rows;
}

const CACHE_MS = 15000;

// Nhiều người mở cùng lúc chỉ chạy 1 lượt. Cache theo PHIÊN BẢN DỮ LIỆU (`utils/cacheDoc`, 29/10/2026) — mọi thao tác ghi
//   xóa ngay ⇒ trang tải lại theo socket thấy số mới (cache riêng 15 s cũ trả số cũ).
function baoCaoKiemHang(tuNgay, denNgay) {
  return nhoDoc('bao-cao-kiem-hang', { tuNgay, denNgay },
    () => docLuot(tuNgay, denNgay).then((rows) => dungBaoCaoKiemHang({ tuNgay, denNgay, rows })), CACHE_MS);
}

// `docLuot` dùng lại ở Báo cáo phân loại lỗi (`./baoCaoPhanLoaiLoi.js`) — cùng tập tem + cùng SL kiểm.
module.exports = { baoCaoKiemHang, coPhanLoaiLoi, docLuot };

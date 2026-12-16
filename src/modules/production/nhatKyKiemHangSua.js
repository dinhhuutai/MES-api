'use strict';

// ─── NHẬT KÝ KIỂM HÀNG SỬA — đọc dữ liệu thô cho Excel trang Báo cáo sửa hàng ─────────────────────────────────────────
// Luật + cách dựng cột: `utils/nhatKyKiemHangSua.js` (hàm thuần). Ở đây 1 câu: tem GỐC (≠ HỦY) đã phân loại lỗi trước hết kỳ
//   mà còn phần chưa xác nhận sửa, hoặc có lượt Sửa từ đầu kỳ (lượt SAU kỳ cần để dựng lùi tồn cuối kỳ).
// Gửi 1 dòng (IPS), không `--` trong chuỗi SQL. Cache theo phiên bản dữ liệu 15 s.

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { nhoDoc } = require('../../utils/cacheDoc');
const { caTemSql } = require('../../utils/ngaySxTem');
const { coNhanSua, choNhanSql, huChoPhanLoaiSql } = require('../../utils/choSua');
const { boTraMaNhanVien } = require('../../utils/maNhanVien');
const { dungNhatKyKiemHangSua } = require('../../utils/nhatKyKiemHangSua');

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const W0 = `(($1::date + time '06:00') ${VN})`;
const W1 = `(($2::date + 1 + time '06:00') ${VN})`;
const CHUA_HUY = `NOT EXISTS (SELECT 1 FROM audit_log zh WHERE zh.ten_bang = 'sua' AND zh.hanh_dong = 'HUY_XAC_NHAN'
  AND zh.id_ban_ghi = s.id::text)`;

async function docTem(tuNgay, denNgay) {
  const { PCT_LATERAL, PCT_CHUYEN_TRUONG, PCT_THO_IN, PCT_TO_ID, PHAN_INFO_LATERAL } = require('./production.repository');
  const co = await coNhanSua();
  const nhanSau = co
    ? `(SELECT COALESCE(sum(n.so_luong), 0)::int FROM nhan_sua n WHERE n.tem_id = t.id AND n.loai = 'NHAN' AND NOT n.da_huy
        AND n.created_date >= ${W1})`
    : '0';
  // Nhận sửa TRONG kỳ (16/12/2026 — cột "Nhận" của phần Kiểm hàng sửa; nhận từ trước kỳ mà còn tồn ⇒ "Tồn đầu").
  const nhanKy = co
    ? `(SELECT COALESCE(sum(n.so_luong), 0)::int FROM nhan_sua n WHERE n.tem_id = t.id AND n.loai = 'NHAN' AND NOT n.da_huy
        AND n.created_date >= ${W0} AND n.created_date < ${W1})`
    : 'NULL::int';
  const sql = `WITH c AS MATERIALIZED (SELECT t.id, p.created_date AS tg_pll
      FROM phan_loai_loi p JOIN tem t ON t.id = p.tem_id
      WHERE p.created_date < ${W1} AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY'
        AND (t.sl_kcs_sua > t.sl_sua_dat + t.sl_sua_huy
          OR EXISTS (SELECT 1 FROM sua s WHERE s.tem_id = t.id AND s.created_date >= ${W0})))
    SELECT t.id AS tem_id, t.ma_tem, t.sl_kcs_sua, t.sl_sua_dat, t.sl_sua_huy, c.tg_pll,
      ${huChoPhanLoaiSql('t')}::int AS cho_pll, ${choNhanSql('t', co)}::int AS cho_nhan, ${nhanSau} AS nhan_sau, ${nhanKy} AS nhan_ky,
      (SELECT json_agg(json_build_object('tg', s.created_date, 'dat', s.so_luong_sua_dat, 'huy', s.so_luong_sua_huy,
          'nguoi_sua', s.nguoi_sua, 'nguoi', nd.ho_ten, 'ht', COALESCE(s.ghi_chu, '') LIKE '[HỆ THỐNG%',
          'ghi_chu', s.ghi_chu) ORDER BY s.created_date)
        FROM sua s LEFT JOIN nguoi_dung nd ON nd.id = s.created_by WHERE s.tem_id = t.id AND ${CHUA_HUY}) AS sua,
      (SELECT json_agg(json_build_object('tg', a.thoi_gian, 'sua', CASE WHEN a.hanh_dong = 'HUY_PHAN_LOAI_LOI' THEN 0
          ELSE COALESCE((a.gia_tri_moi->>'sl_kcs_sua')::int, 0) END) ORDER BY a.thoi_gian)
        FROM audit_log a WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text
          AND a.hanh_dong IN ('PHAN_LOAI_LOI', 'HUY_PHAN_LOAI_LOI')) AS pll,
      ${caTemSql('t')} AS ca, ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen, ti.ma_to,
      ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ${PCT_THO_IN(', ')} AS tho_in, NULL::text AS tho_in_kh,
      info.ten_khach_hang AS khach, info.ma_don_hang AS po, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai,
      info.kich_phim, info.tinh_chat_in, info.so_luong_don_hang, info.nha_gia_cong AS ngc
    FROM c JOIN tem t ON t.id = c.id
    LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    ${PCT_LATERAL}
    LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    LEFT JOIN to_in ti ON ti.id = COALESCE(${PCT_TO_ID}, cs.to_in_id)
    ${PHAN_INFO_LATERAL}`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [tuNgay, denNgay]);
  return rows;
}

// Cột "Thợ" của tờ ERP là MÃ SỐ NHÂN VIÊN: tra tên → mã; tên không tra được giữ nguyên tên.
const maTho = (dsTen, tra) => String(dsTen || '').split(',').map((x) => x.trim()).filter(Boolean)
  .map((ten) => tra(ten) || ten).join(', ');

function nhatKyKiemHangSua(tuNgay, denNgay) {
  return nhoDoc('nhat-ky-kiem-hang-sua', { tuNgay, denNgay }, async () => {
    const [rows, tra] = await Promise.all([docTem(tuNgay, denNgay), boTraMaNhanVien()]);
    const kq = dungNhatKyKiemHangSua({ tuNgay, denNgay, rows });
    return { ...kq, items: kq.items.map((x) => ({ ...x, ma_tho: maTho(x.tho_ds, tra) })) };
  }, 15000);
}

module.exports = { nhatKyKiemHangSua };

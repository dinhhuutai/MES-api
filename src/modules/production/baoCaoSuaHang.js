'use strict';

// ─── BÁO CÁO SỬA HÀNG — đọc dữ liệu thô (09/10/2026) ──────────────────────────────────────────────
// Luật + cách gom: `utils/baoCaoSuaHang.js` (hàm thuần). Ở đây chỉ ĐỌC:
//   1. 1 dòng / TEM GỐC (không tem 17, tem ≠ HUY) từng có hàng sửa (lượt KCS có hư / lượt Sửa trước cuối kỳ), còn
//      liên quan tới kỳ (còn chờ sửa hôm nay HOẶC có sự kiện từ đầu kỳ) — kèm sổ cái sửa, mốc vào sửa
//      (`siSoTram.MOC_VAO_TEM.SUA`, cùng nguồn màn Sửa), chuyền chạy phiếu, phần in của lệnh (gộp chuỗi), và MỌI sự
//      kiện của tem (json): lượt KCS có hư · lượt Sửa · OQC trả về Sửa · hủy/mở tem sửa · tổng Phân loại lỗi.
//      Lấy cả sự kiện ngoài kỳ — cần để dựng số dư đầu kỳ và khớp sổ cái hiện tại.
//   2. SLA trạm SUA của workflow hiện hành (đồng hồ nghẽn — như màn Sửa).
//   · Gửi 1 dòng (IPS), không `--` trong chuỗi SQL. Cache RAM 15s theo khoảng ngày.

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { nhoDoc } = require('../../utils/cacheDoc');
const { dungBaoCaoSuaHang } = require('../../utils/baoCaoSuaHang');
const { MOC_VAO_TEM } = require('../../utils/siSoTram');
const { coPhanLoaiLoi } = require('./baoCaoKiemHang');
const { coNhanSua, dangSuaSql, huChoPhanLoaiSql, vaoSuaDuocSql } = require('../../utils/choSua');

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const W0 = `(($1::date + time '06:00') ${VN})`;
const W1 = `(($2::date + 1 + time '06:00') ${VN})`;
const chuaHuy = (bang, a) => `NOT EXISTS (SELECT 1 FROM audit_log zh WHERE zh.ten_bang = '${bang}'
  AND zh.hanh_dong = 'HUY_XAC_NHAN' AND zh.id_ban_ghi = ${a}.id::text)`;
const TEM_SUA_AUDIT = "('HUY_TEM_SUA','MO_TEM_SUA')";
// ⚠ 11/10/2026 — OQC trả về KCS nay TRỪ phần hàng quay lại "chưa kiểm" khỏi lượt KCS cũ (`quality.repository
//   dieuChinhKcsSauTraVe`): phần HƯ của tem sửa tự hủy bị trừ khỏi `so_luong_loi` (lượt về 0 thì hủy luôn). Nhưng
//   dòng thời gian "chờ sửa" vẫn có sự kiện `HUY_TEM_SUA` (−SL) của chính lần trả về đó ⇒ phải cộng lại phần hư ĐÃ
//   TỪNG vào chờ sửa (`tra_hu` ở audit `OQC_TRA_VE_KCS`) và giữ cả lượt bị hủy DO OQC trả về, không thì lệch sổ.
const TRA_HU_KCS = `COALESCE((SELECT sum((zt.gia_tri_moi->>'tra_hu')::int) FROM audit_log zt WHERE zt.ten_bang = 'kcs'
  AND zt.id_ban_ghi = k.id::text AND zt.hanh_dong = 'OQC_TRA_VE_KCS'), 0)`;
const HUY_DO_OQC_TRA_VE = `EXISTS (SELECT 1 FROM audit_log zo WHERE zo.ten_bang = 'kcs' AND zo.hanh_dong = 'HUY_XAC_NHAN'
  AND zo.id_ban_ghi = k.id::text AND zo.gia_tri_moi->>'nguon' = 'OQC_TRA_VE_KCS')`;

async function docTem(tuNgay, denNgay) {
  // Thợ in / chuyền trưởng = phân công CỦA TEM (27/11/2026 — chốt lúc in / Sửa tem; tem cũ chưa chốt ⇒ phiếu), thợ kế
  //   hoạch không dùng. Luật chọn người ở `utils/thoIn.js`.
  const { PCT_LATERAL, PCT_CHUYEN_TRUONG, PCT_THO_IN } = require('./production.repository');
  const pllSql = (await coPhanLoaiLoi())
    ? `LEFT JOIN LATERAL (SELECT sum(c.so_luong_sua)::int AS pll_sua, sum(c.so_luong_huy)::int AS pll_huy
      FROM phan_loai_loi p JOIN phan_loai_loi_ct c ON c.phan_loai_loi_id = p.id WHERE p.tem_id = t.id) pll ON true`
    : 'LEFT JOIN LATERAL (SELECT NULL::int AS pll_sua, NULL::int AS pll_huy) pll ON true';
  // 14/11/2026 — NHẬN SỬA (mig 132): có bảng ⇒ kèm lượt nhận (`nhan`), cờ dữ liệu cũ (`cu`), phần ĐANG SỬA (`dang_sua`).
  const co = await coNhanSua();
  const nhanCols = co
    ? `, true AS co_nhan, ${dangSuaSql('t', true)} AS dang_sua,
      EXISTS (SELECT 1 FROM nhan_sua zc WHERE zc.tem_id = t.id AND zc.loai = 'CU' AND NOT zc.da_huy) AS cu,
      (SELECT json_agg(json_build_object('tg', n.created_date, 'sl', n.so_luong) ORDER BY n.created_date)
        FROM nhan_sua n WHERE n.tem_id = t.id AND n.loai = 'NHAN' AND NOT n.da_huy) AS nhan`
    : '';
  // 16/12/2026 — KẾT QUẢ SỬA theo PHÂN LOẠI LỖI: mốc phiếu (audit, kèm phần sửa của tem lúc lưu) + phần hư chờ phân loại lại.
  const coPll = await coPhanLoaiLoi();
  //   + `vao_sua_duoc` (`choSua.vaoSuaDuocSql`): hư CHƯA phân loại lỗi lần nào ⇒ chưa phải sửa.
  const pllCols = !coPll ? ', 0 AS cho_pll, NULL::timestamptz AS tg_pll, NULL::json AS pll_ev, NULL::boolean AS vao_sua_duoc'
    : `, ${huChoPhanLoaiSql('t')}::int AS cho_pll, ${vaoSuaDuocSql('t')} AS vao_sua_duoc,
      (SELECT min(zp.created_date) FROM phan_loai_loi zp WHERE zp.tem_id = t.id) AS tg_pll,
      (SELECT json_agg(json_build_object('tg', a.thoi_gian, 'sua', CASE WHEN a.hanh_dong = 'HUY_PHAN_LOAI_LOI' THEN 0
          ELSE COALESCE((a.gia_tri_moi->>'sl_kcs_sua')::int, 0) END) ORDER BY a.thoi_gian)
        FROM audit_log a WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text
          AND a.hanh_dong IN ('PHAN_LOAI_LOI', 'HUY_PHAN_LOAI_LOI')) AS pll_ev`;
  const sql = `WITH tk AS (SELECT k.tem_id FROM kcs k WHERE COALESCE(k.so_luong_loi,0) > 0 AND k.created_date < ${W1}
      UNION SELECT s.tem_id FROM sua s WHERE s.created_date < ${W1})
    SELECT t.id AS tem_id, t.ma_tem, t.sl_kcs_sua, t.sl_sua_dat, t.sl_sua_huy, ${MOC_VAO_TEM.SUA('t')} AS tg_vao${nhanCols}${pllCols},
      ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
      pi.phan_in_ids, pi.ma_phan, pi.khach, pi.po, pi.ma_hang, pi.mau_vai, pi.kich_vai, pi.kich_phim, pll.pll_sua, pll.pll_huy,
      ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ${PCT_THO_IN(', ')} AS tho_in, NULL::text AS tho_in_kh,
      (SELECT json_agg(json_build_object('tg', k.created_date, 'hu', kx.hu) ORDER BY k.created_date)
        FROM kcs k CROSS JOIN LATERAL (SELECT COALESCE(k.so_luong_loi,0) + ${TRA_HU_KCS} AS hu) kx
        WHERE k.tem_id = t.id AND kx.hu > 0 AND (${chuaHuy('kcs', 'k')} OR ${HUY_DO_OQC_TRA_VE})) AS kcs,
      (SELECT json_agg(json_build_object('id', s.id, 'tg', s.created_date, 'dat', s.so_luong_sua_dat,
          'huy', s.so_luong_sua_huy, 'ghi_chu', s.ghi_chu, 'nguoi_sua', s.nguoi_sua, 'nguoi', nd.ho_ten) ORDER BY s.created_date)
        FROM sua s LEFT JOIN nguoi_dung nd ON nd.id = s.created_by WHERE s.tem_id = t.id AND ${chuaHuy('sua', 's')}) AS sua,
      (SELECT json_agg(r.created_date ORDER BY r.created_date) FROM qc_tra_ve r
        WHERE r.tem_id = t.id AND r.loai = 'OQC_SUA') AS tra_ve,
      (SELECT json_agg(json_build_object('tg', a.thoi_gian, 'hd', a.hanh_dong, 'sl', a.gia_tri_moi->>'sl',
          'dn', a.gia_tri_moi->>'d_nhan') ORDER BY a.thoi_gian)
        FROM audit_log a WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = t.id::text AND a.hanh_dong IN ${TEM_SUA_AUDIT}) AS huy_tem
    FROM (SELECT DISTINCT tem_id FROM tk) x
    JOIN tem t ON t.id = x.tem_id AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY'
    LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    ${PCT_LATERAL}
    ${pllSql}
    LEFT JOIN LATERAL (SELECT array_agg(DISTINCT pin.id::text) AS phan_in_ids, string_agg(DISTINCT pin.ma_phan, ', ') AS ma_phan,
        string_agg(DISTINCT kh.ten_khach_hang, ', ') AS khach, string_agg(DISTINCT dh.ma_don_hang, ', ') AS po,
        string_agg(DISTINCT mh.ma_hang, ', ') AS ma_hang, string_agg(DISTINCT pin.mau_vai, ', ') AS mau_vai,
        string_agg(DISTINCT pin.kich_vai, ', ') AS kich_vai, string_agg(DISTINCT pin.kich_phim, ', ') AS kich_phim
      FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id JOIN phan_in pin ON pin.id = dv.phan_in_id
      LEFT JOIN ma_hang mh ON mh.id = pin.ma_hang_id LEFT JOIN don_hang dh ON dh.id = mh.don_hang_id
      LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE lsd.lenh_san_xuat_id = COALESCE(ls.lenh_lien_ket_id, ls.id)) pi ON true
    WHERE (COALESCE(t.sl_kcs_sua,0) - COALESCE(t.sl_sua_dat,0) - COALESCE(t.sl_sua_huy,0)) > 0
      ${co ? `OR EXISTS (SELECT 1 FROM nhan_sua n2 WHERE n2.tem_id = t.id AND n2.created_date >= ${W0})` : ''}
      OR EXISTS (SELECT 1 FROM kcs k2 WHERE k2.tem_id = t.id AND COALESCE(k2.so_luong_loi,0) > 0 AND k2.created_date >= ${W0})
      OR EXISTS (SELECT 1 FROM sua s2 WHERE s2.tem_id = t.id AND s2.created_date >= ${W0})
      ${coPll ? `OR EXISTS (SELECT 1 FROM phan_loai_loi p2 WHERE p2.tem_id = t.id AND COALESCE(p2.updated_date, p2.created_date) >= ${W0})` : ''}
      OR EXISTS (SELECT 1 FROM qc_tra_ve r2 WHERE r2.tem_id = t.id AND r2.loai = 'OQC_SUA' AND r2.created_date >= ${W0})
      OR EXISTS (SELECT 1 FROM audit_log a2 WHERE a2.ten_bang = 'tem' AND a2.id_ban_ghi = t.id::text
        AND a2.hanh_dong IN ${TEM_SUA_AUDIT} AND a2.thoi_gian >= ${W0})`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [tuNgay, denNgay]);
  return rows;
}

async function docSlaSua() {
  const { rows } = await query(`SELECT tr.thoi_gian_quy_dinh_phut AS sla FROM tram tr
    JOIN workflow_version wv ON wv.id = tr.workflow_version_id AND wv.la_hien_hanh
    WHERE tr.ma_tram = 'SUA' LIMIT 1`.replace(/\s+/g, ' '));
  return rows[0] ? rows[0].sla : null;
}

const CACHE_MS = 15000;

// Nhiều người mở cùng lúc chỉ chạy 1 lượt. Cache theo PHIÊN BẢN DỮ LIỆU (`utils/cacheDoc`, 29/10/2026) — mọi thao tác ghi
//   xóa ngay ⇒ trang tải lại theo socket thấy số mới.
function baoCaoSuaHang(tuNgay, denNgay) {
  return nhoDoc('bao-cao-sua-hang', { tuNgay, denNgay },
    () => Promise.all([docTem(tuNgay, denNgay), docSlaSua()])
      .then(([rows, slaPhut]) => dungBaoCaoSuaHang({ tuNgay, denNgay, slaPhut, rows })), CACHE_MS);
}

module.exports = { baoCaoSuaHang };

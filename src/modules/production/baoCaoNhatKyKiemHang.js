'use strict';

// ─── BÁO CÁO KIỂM HÀNG (nhật ký kiểm hàng theo tem, 01/12/2026) — đọc dữ liệu thô ─────────────────────────────
// Luật + cách dựng dòng: `utils/baoCaoNhatKyKiemHang.js` (hàm thuần). Ở đây 1 câu:
//   · `k`  : mọi lượt KCS chưa hủy xác nhận tới hết kỳ (dữ liệu nhỏ — 15,5 nghìn lượt prod 01/12).
//   · `ka` : cộng theo tem — phần rời tồn trước / tới hết kỳ, các cột của lượt THẬT trong kỳ, phần lượt HỆ THỐNG trong kỳ.
//   · `pl` : tổng sửa / hủy ĐÃ PHÂN LOẠI của tem tại 2 mốc (dòng `audit_log` tem · PHAN_LOAI_LOI mới nhất trước mốc;
//            HUY_PHAN_LOAI_LOI ⇒ 0).
//   · `b`  : 1 dòng / tem 15 (chưa HỦY, ngày SX ≤ hết kỳ) + số tồn / nhận; `c` = dòng có số ≠ 0 — chỉ các dòng này mới JOIN
//            thông tin (phần in, chuyền, tổ, thợ, vải hủy). Bỏ chuyền GIA_CONG.
//   Gửi 1 dòng (IPS), KHÔNG viết `--` trong chuỗi SQL. Cache theo phiên bản dữ liệu 15 s.

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { nhoDoc } = require('../../utils/cacheDoc');
const { ngaySxTemSql, caTemSql } = require('../../utils/ngaySxTem');
const { dungNhatKyKiemHang } = require('../../utils/baoCaoNhatKyKiemHang');

const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const W0 = `(($1::date + time '06:00') ${VN})`;
const W1 = `(($2::date + 1 + time '06:00') ${VN})`;
const CHUA_HUY = `NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'kcs' AND a.hanh_dong = 'HUY_XAC_NHAN'
  AND a.id_ban_ghi = k.id::text)`;
// Lượt do script "hệ thống tự chạy đến giao" ghi — cùng luật Báo cáo CLSP (`baoCaoKiemHang.LUOT_THAT`).
const HE_THONG = "(COALESCE(k.ghi_chu, '') LIKE '[HỆ THỐNG%')";
// Mẫu trừ khỏi tổng cần kiểm ở SỔ CÁI chỉ từ 29/10/2026 (`quality.service mauTruTong`).
const MAU_TU = "'2026-10-29T00:00:00+07:00'::timestamptz";
const TRONG = `k.tg >= ${W0}`;
const RA = 'k.dat + k.loi + k.huy - k.chenh + k.mau_tru';
const THAT = `${TRONG} AND NOT k.ht`;
const PL_SUA = "CASE WHEN a.hanh_dong = 'HUY_PHAN_LOAI_LOI' THEN 0 ELSE COALESCE((a.gia_tri_moi->>'sl_kcs_sua')::int, 0) END";
const PL_HUY = "CASE WHEN a.hanh_dong = 'HUY_PHAN_LOAI_LOI' THEN 0 ELSE COALESCE((a.gia_tri_moi->>'sl_kcs_huy')::int, 0) END";

async function docTem(tuNgay, denNgay) {
  const {
    PCT_LATERAL, PCT_CHUYEN_TRUONG, PCT_THO_IN, PCT_TO_ID, PHAN_INFO_LATERAL, vaiTemSql,
  } = require('./production.repository');
  const { soVai, ERP_VAI_LATERAL } = await vaiTemSql();
  const NGAY_SX = ngaySxTemSql('t');
  // Số lần OQC trả về của tem tới hết kỳ (03/12/2026, "báo cáo kiểm hàng có đánh dấu những lần trả về") — cờ thật + ghi nhận.
  const TV = require('../quality/quality.repository').TRA_VE_OQC_TEM_SQL('t.id', W1);
  const sql = `WITH k AS MATERIALIZED (
      SELECT k.tem_id, k.created_date AS tg,
        COALESCE(k.so_luong_dat, 0) AS dat, COALESCE(k.so_luong_loi, 0) AS loi, COALESCE(k.so_luong_huy, 0) AS huy,
        COALESCE(k.so_luong_chenh_lech, 0) AS chenh, COALESCE(k.so_luong_mau, 0) AS mau,
        CASE WHEN k.created_date >= ${MAU_TU} THEN COALESCE(k.so_luong_mau, 0) ELSE 0 END AS mau_tru,
        ${HE_THONG} AS ht
      FROM kcs k WHERE k.created_date < ${W1} AND ${CHUA_HUY}),
    ka AS (SELECT k.tem_id,
        sum(${RA}) FILTER (WHERE k.tg < ${W0}) AS ra_truoc,
        sum(${RA}) AS ra_den,
        sum(k.dat + k.loi + k.huy) FILTER (WHERE ${THAT}) AS da_kiem,
        sum(k.dat) FILTER (WHERE ${THAT}) AS dat,
        sum(k.loi + k.huy) FILTER (WHERE ${THAT}) AS khong_dat,
        sum(GREATEST(k.chenh, 0)) FILTER (WHERE ${THAT}) AS du,
        sum(GREATEST(-k.chenh, 0)) FILTER (WHERE ${THAT}) AS thieu,
        sum(k.mau) FILTER (WHERE ${THAT}) AS mau,
        sum(k.huy) FILTER (WHERE ${THAT}) AS huy_kcs,
        sum(${RA}) FILTER (WHERE ${TRONG} AND k.ht) AS ht_ra,
        sum(k.loi) FILTER (WHERE ${TRONG} AND k.ht) AS ht_hu,
        sum(k.loi) FILTER (WHERE k.tg < ${W0}) AS hu_truoc,
        sum(k.loi) AS hu_den,
        max(k.tg) FILTER (WHERE ${THAT}) AS tg_kiem
      FROM k GROUP BY k.tem_id),
    pl AS (SELECT a.id_ban_ghi AS tem_id,
        (array_agg(${PL_SUA} ORDER BY a.thoi_gian DESC) FILTER (WHERE a.thoi_gian < ${W0}))[1] AS sua0,
        (array_agg(${PL_HUY} ORDER BY a.thoi_gian DESC) FILTER (WHERE a.thoi_gian < ${W0}))[1] AS huy0,
        (array_agg(${PL_SUA} ORDER BY a.thoi_gian DESC))[1] AS sua1,
        (array_agg(${PL_HUY} ORDER BY a.thoi_gian DESC))[1] AS huy1
      FROM audit_log a WHERE a.ten_bang = 'tem' AND a.hanh_dong IN ('PHAN_LOAI_LOI', 'HUY_PHAN_LOAI_LOI')
        AND a.thoi_gian < ${W1} GROUP BY a.id_ban_ghi),
    b AS MATERIALIZED (SELECT t.id AS tem_id, ${NGAY_SX} AS ngay_sx_d,
        (CASE WHEN ${NGAY_SX} < $1::date THEN t.so_luong ELSE 0 END) - COALESCE(ka.ra_truoc, 0) AS ton_dau,
        (CASE WHEN ${NGAY_SX} >= $1::date THEN t.so_luong ELSE 0 END) AS nhan,
        t.so_luong - COALESCE(ka.ra_den, 0) AS ton_cuoi,
        ka.da_kiem, ka.dat, ka.khong_dat, ka.du, ka.thieu, ka.mau, ka.ht_ra, ka.ht_hu, ka.tg_kiem,
        COALESCE(ka.hu_truoc, 0) - COALESCE(pl.sua0, 0) - COALESCE(pl.huy0, 0) AS pl_ton_dau,
        COALESCE(pl.sua1, 0) - COALESCE(pl.sua0, 0) AS pl_sua,
        COALESCE(pl.huy1, 0) - COALESCE(pl.huy0, 0) + COALESCE(ka.huy_kcs, 0) AS pl_huy,
        COALESCE(ka.hu_den, 0) - COALESCE(pl.sua1, 0) - COALESCE(pl.huy1, 0) AS pl_ton_cuoi
      FROM tem t LEFT JOIN ka ON ka.tem_id = t.id LEFT JOIN pl ON pl.tem_id = t.id::text
      WHERE t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY' AND ${NGAY_SX} <= $2::date),
    c AS MATERIALIZED (SELECT * FROM b WHERE b.ton_dau <> 0 OR b.nhan <> 0 OR b.ton_cuoi <> 0 OR COALESCE(b.da_kiem, 0) <> 0
        OR COALESCE(b.ht_ra, 0) <> 0 OR b.pl_ton_dau <> 0 OR b.pl_ton_cuoi <> 0 OR b.pl_sua <> 0 OR b.pl_huy <> 0)
    SELECT c.*, to_char(c.ngay_sx_d, 'YYYY-MM-DD') AS ngay_sx,
      to_char(((c.tg_kiem ${VN}) - interval '6 hours')::date, 'YYYY-MM-DD') AS ngay_kiem,
      t.ma_tem, ${caTemSql('t')} AS ca, ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
      ti.ma_to, ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ${PCT_THO_IN(', ')} AS tho_in, NULL::text AS tho_in_kh,
      info.ten_khach_hang AS khach, info.ma_don_hang AS po, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai,
      info.kich_phim, info.tinh_chat_in, info.nha_gia_cong AS ngc,
      CASE WHEN c.nhan > 0 THEN ${soVai('HUY', 'Soluongloi')} ELSE 0 END AS vai_hu,
      ${TV.so} AS so_lan_tra_ve, ${TV.loi} AS loi_tra_ve
    FROM c JOIN tem t ON t.id = c.tem_id
    LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    ${PCT_LATERAL}
    LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql()}
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    LEFT JOIN to_in ti ON ti.id = COALESCE(${PCT_TO_ID}, cs.to_in_id)
    ${PHAN_INFO_LATERAL}
    ${ERP_VAI_LATERAL}
    WHERE COALESCE(lc.ma_loai, '') <> 'GIA_CONG'`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [tuNgay, denNgay]);
  return rows;
}

const CACHE_MS = 15000;

function baoCaoNhatKyKiemHang(tuNgay, denNgay) {
  return nhoDoc('nhat-ky-kiem-hang', { tuNgay, denNgay },
    () => docTem(tuNgay, denNgay).then((rows) => dungNhatKyKiemHang({ tuNgay, denNgay, rows })), CACHE_MS);
}

module.exports = { baoCaoNhatKyKiemHang, docTem };

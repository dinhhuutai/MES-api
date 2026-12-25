'use strict';

// ─── BÁO CÁO KIỂM HÀNG (nhật ký kiểm hàng theo tem, 01/12/2026) — đọc dữ liệu thô ─────────────────────────────
// Luật + cách dựng dòng: `utils/baoCaoNhatKyKiemHang.js` (hàm thuần). Ở đây 1 câu:
//   · `k`  : mọi lượt KCS chưa hủy xác nhận (cả lượt SAU kỳ — để lùi tồn từ sổ cái hiện tại về hết kỳ).
//   · `ka` : cộng theo tem — phần rời tồn trong kỳ / sau kỳ, các cột của lượt THẬT trong kỳ, phần lượt HỆ THỐNG trong kỳ.
//   · `pl` : tổng sửa / hủy ĐÃ PHÂN LOẠI của tem tại 2 mốc (dòng `audit_log` tem · PHAN_LOAI_LOI mới nhất trước mốc;
//            HUY_PHAN_LOAI_LOI ⇒ 0). `ph` : phiếu phân loại KHÔNG có vết audit từ lúc tạo (script dọn tồn tạo, kể cả sau 1 lần hủy phân loại) ⇒ coi như phân loại đủ phần hư
//            tại giờ tạo phiếu — không tính vào Tổng sửa / Hủy của kỳ (cột `ht_pl`).
//   · `b`  : 1 dòng / tem 15 (chưa HỦY, có đi KCS, ngày SX ≤ hết kỳ) + số tồn / nhận; `c` = dòng có số ≠ 0 — chỉ các dòng này mới JOIN
//            thông tin (phần in, chuyền, tổ, thợ, vải hủy). Bỏ chuyền GIA_CONG.
//   Gửi 1 dòng (IPS), KHÔNG viết `--` trong chuỗi SQL. Cache theo phiên bản dữ liệu 15 s.

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { conKcsSql } = require('../quality/quality.repository');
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
const TRONG = `k.tg >= ${W0} AND k.tg < ${W1}`;
const RA = 'k.dat + k.loi + k.huy - k.chenh + k.mau_tru';
const THAT = `${TRONG} AND NOT k.ht`;
const PL_SUA = "CASE WHEN a.hanh_dong = 'HUY_PHAN_LOAI_LOI' THEN 0 ELSE COALESCE((a.gia_tri_moi->>'sl_kcs_sua')::int, 0) END";
const PL_HUY = "CASE WHEN a.hanh_dong = 'HUY_PHAN_LOAI_LOI' THEN 0 ELSE COALESCE((a.gia_tri_moi->>'sl_kcs_huy')::int, 0) END";

async function docTem(tuNgay, denNgay) {
  const {
    PCT_LATERAL, PCT_CHUYEN_TRUONG, PCT_THO_IN, PCT_TO_ID, PCT_CA_ID, PHAN_INFO_LATERAL, vaiTemSql,
  } = require('./production.repository');
  const { soVai, ERP_VAI_LATERAL } = await vaiTemSql();
  const NGAY_SX = ngaySxTemSql('t');
  // Số lần OQC trả về của tem tới hết kỳ (03/12/2026, "báo cáo kiểm hàng có đánh dấu những lần trả về") — cờ thật + ghi nhận.
  const TV = require('../quality/quality.repository').TRA_VE_OQC_TEM_SQL('t.id', W1);
  const sql = `WITH k AS MATERIALIZED (
      SELECT k.tem_id, k.created_date AS tg, k.created_by AS nguoi,
        COALESCE(k.so_luong_dat, 0) AS dat, COALESCE(k.so_luong_loi, 0) AS loi, COALESCE(k.so_luong_huy, 0) AS huy,
        COALESCE(k.so_luong_chenh_lech, 0) AS chenh, COALESCE(k.so_luong_mau, 0) AS mau,
        CASE WHEN k.created_date >= ${MAU_TU} THEN COALESCE(k.so_luong_mau, 0) ELSE 0 END AS mau_tru,
        ${HE_THONG} AS ht
      FROM kcs k WHERE ${CHUA_HUY}),
    ka AS (SELECT k.tem_id,
        sum(${RA}) FILTER (WHERE ${TRONG}) AS ra_trong,
        sum(${RA}) FILTER (WHERE k.tg >= ${W1}) AS ra_sau,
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
        sum(k.loi) FILTER (WHERE k.tg < ${W1}) AS hu_den,
        max(k.tg) FILTER (WHERE ${THAT}) AS tg_kiem,
        array_agg(DISTINCT k.nguoi) FILTER (WHERE ${THAT} AND k.nguoi IS NOT NULL) AS nguoi_kiem_ids
      FROM k GROUP BY k.tem_id),
    pl AS (SELECT a.id_ban_ghi AS tem_id,
        (array_agg(${PL_SUA} ORDER BY a.thoi_gian DESC) FILTER (WHERE a.thoi_gian < ${W0}))[1] AS sua0,
        (array_agg(${PL_HUY} ORDER BY a.thoi_gian DESC) FILTER (WHERE a.thoi_gian < ${W0}))[1] AS huy0,
        (array_agg(${PL_SUA} ORDER BY a.thoi_gian DESC))[1] AS sua1,
        (array_agg(${PL_HUY} ORDER BY a.thoi_gian DESC))[1] AS huy1
      FROM audit_log a WHERE a.ten_bang = 'tem' AND a.hanh_dong IN ('PHAN_LOAI_LOI', 'HUY_PHAN_LOAI_LOI')
        AND a.thoi_gian < ${W1} GROUP BY a.id_ban_ghi),
    ph AS (SELECT p.tem_id, p.created_date AS tg, COALESCE(p.sl_hu_luc_luu, 0) AS hu FROM phan_loai_loi p
      WHERE p.created_date < ${W1} AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.ten_bang = 'tem'
        AND a.hanh_dong IN ('PHAN_LOAI_LOI', 'HUY_PHAN_LOAI_LOI') AND a.id_ban_ghi = p.tem_id::text
        AND a.thoi_gian >= p.created_date - interval '5 minutes')),
    b0 AS MATERIALIZED (SELECT t.id AS tem_id, ${NGAY_SX} AS ngay_sx_d,
        (CASE WHEN ${NGAY_SX} >= $1::date THEN t.so_luong ELSE 0 END) AS nhan,
        GREATEST(${conKcsSql('t.')}, 0) + COALESCE(ka.ra_sau, 0) AS ton_cuoi, COALESCE(ka.ra_trong, 0) AS ra_trong,
        ka.da_kiem, ka.dat, ka.khong_dat, ka.du, ka.thieu, ka.mau, ka.ht_ra, ka.ht_hu, ka.tg_kiem, ka.nguoi_kiem_ids,
        GREATEST(COALESCE(ka.hu_truoc, 0) - COALESCE(pl.sua0, 0) - COALESCE(pl.huy0, 0)
          - CASE WHEN ph.tg < ${W0} THEN ph.hu ELSE 0 END, 0) AS pl_ton_dau,
        CASE WHEN ph.tg >= ${W0} THEN ph.hu ELSE 0 END AS ht_pl,
        COALESCE(pl.sua1, 0) - COALESCE(pl.sua0, 0) AS pl_sua,
        COALESCE(pl.huy1, 0) - COALESCE(pl.huy0, 0) + COALESCE(ka.huy_kcs, 0) AS pl_huy,
        GREATEST(COALESCE(ka.hu_den, 0) - COALESCE(pl.sua1, 0) - COALESCE(pl.huy1, 0) - COALESCE(ph.hu, 0), 0) AS pl_ton_cuoi
      FROM tem t LEFT JOIN ka ON ka.tem_id = t.id LEFT JOIN pl ON pl.tem_id = t.id::text LEFT JOIN ph ON ph.tem_id = t.id
      WHERE t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY' AND NOT COALESCE(t.cong_doan_dau, false) AND ${NGAY_SX} <= $2::date),
    b AS MATERIALIZED (SELECT b0.*, b0.ton_cuoi - b0.nhan + b0.ra_trong AS ton_dau FROM b0),
    c AS MATERIALIZED (SELECT * FROM b WHERE b.ton_dau <> 0 OR b.nhan <> 0 OR b.ton_cuoi <> 0 OR COALESCE(b.da_kiem, 0) <> 0
        OR COALESCE(b.ht_ra, 0) <> 0 OR b.pl_ton_dau <> 0 OR b.pl_ton_cuoi <> 0 OR b.pl_sua <> 0 OR b.pl_huy <> 0 OR b.ht_pl <> 0)
    SELECT c.*, to_char(c.ngay_sx_d, 'YYYY-MM-DD') AS ngay_sx,
      to_char(((c.tg_kiem ${VN}) - interval '6 hours')::date, 'YYYY-MM-DD') AS ngay_kiem,
      t.ma_tem, ${caTemSql('t')} AS ca, ls.ma_lenh_san_xuat, cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
      ti.ma_to, ${PCT_CHUYEN_TRUONG} AS chuyen_truong, ${PCT_THO_IN(', ')} AS tho_in, NULL::text AS tho_in_kh,
      info.ten_khach_hang AS khach, info.ma_don_hang AS po, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai,
      info.kich_phim, info.tinh_chat_in, info.nha_gia_cong AS ngc,
      info.phan_in_id, info.do_in, info.so_luong_don_hang AS sldh, t.ma_ngay_ca,
      to_char(t.created_date ${VN}, 'YYYY-MM-DD') AS ngay_in, to_char(t.created_date ${VN}, 'HH24:MI') AS gio_in,
      (SELECT nd.ho_ten FROM nguoi_dung nd WHERE nd.id = ${PCT_CA_ID}) AS ca_truong,
      (SELECT string_agg(nd.ho_ten, ', ' ORDER BY nd.ho_ten) FROM nguoi_dung nd WHERE nd.id = ANY(c.nguoi_kiem_ids)) AS nv_kiem,
      (SELECT string_agg(ll.ma_loi, ', ' ORDER BY ct.thu_tu, ll.ma_loi) FROM phan_loai_loi p JOIN phan_loai_loi_ct ct ON ct.phan_loai_loi_id = p.id
        JOIN loai_loi ll ON ll.id = ct.loai_loi_id WHERE p.tem_id = t.id) AS ds_loi,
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
  await ganSlDaIn(rows, denNgay);
  return rows;
}

// SL ĐÃ IN của PHẦN IN (cột vàng tờ Excel Báo cáo CLSP, 16/12/2026 — người dùng chốt "tổng tem in của phần in tới hết kỳ"):
//   Σ SL tem GỐC chưa HỦY có ngày SX ≤ hết kỳ, BỎ tem công đoạn không KCS (`cong_doan_dau` — in kiếng) — cùng tập tem đi KCS.
//   Phần in của tem = `danhSachFinish.PIN_CUA_TEM` (đọc lại hàm nguồn). 1 câu cho mọi phần in của báo cáo.
async function ganSlDaIn(rows, denNgay) {
  const ids = [...new Set(rows.map((r) => r.phan_in_id).filter(Boolean).map(String))];
  if (!ids.length) return;
  const { PIN_CUA_TEM, LENH_DOT } = require('../quality/danhSachFinish');
  const sql = `SELECT z.pin::text AS pin, sum(z.sl)::int AS sl FROM (
      SELECT COALESCE(t.so_luong, 0) AS sl, ${PIN_CUA_TEM} AS pin
        FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
       WHERE t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY' AND NOT COALESCE(t.cong_doan_dau, false)
         AND ${ngaySxTemSql('t')} <= $2::date
         AND ${LENH_DOT} IN (SELECT yl.lenh_san_xuat_id FROM lenh_sx_dot_vai yl JOIN dot_vai_ve yv ON yv.id = yl.dot_vai_ve_id
           WHERE yv.phan_in_id = ANY($1::uuid[]))
      OFFSET 0) z WHERE z.pin = ANY($1::uuid[]) GROUP BY 1`;
  const { rows: s } = await query(sql.replace(/\s+/g, ' '), [ids, denNgay]);
  const m = new Map(s.map((x) => [x.pin, x.sl]));
  rows.forEach((r) => { r.sl_da_in = r.phan_in_id ? (m.get(String(r.phan_in_id)) || 0) : null; });
}

const CACHE_MS = 15000;

function baoCaoNhatKyKiemHang(tuNgay, denNgay) {
  return nhoDoc('nhat-ky-kiem-hang', { tuNgay, denNgay },
    () => docTem(tuNgay, denNgay).then((rows) => dungNhatKyKiemHang({ tuNgay, denNgay, rows })), CACHE_MS);
}

module.exports = { baoCaoNhatKyKiemHang, docTem };

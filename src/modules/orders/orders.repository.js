'use strict';

const { query } = require('../../config/db');
const { dotTinhSlnvSql } = require('../../utils/luongSanXuat'); // SL vải kiếng ủi bỏ đợt 4I chỉ In kiếng (17/12/2026)
// Hiển thị theo PHƯƠNG ÁN IN — cấu hình động (mig 067), mặc định BẬT HẾT = không lọc.
const { dkTrang } = require('../../utils/phuongAnIn');
const { chipCondition, dominantStageScalar } = require('../../utils/stage');
const { mauTim } = require('../../utils/timKiem');
const { qcXacNhanPhanInSql, mocDotMucSql } = require('../../utils/tech');
const { slKcsTachSql } = require('../../utils/temCon');

const BASE_JOINS = `
  FROM phan_in pin
  JOIN ma_hang mh ON mh.id = pin.ma_hang_id
  JOIN don_hang dh ON dh.id = mh.don_hang_id
  JOIN khach_hang kh ON kh.id = dh.khach_hang_id`;

function buildWhere(search, missingProfit) {
  let cond = `($1 = '' OR pin.ma_phan ~* $1 OR kh.ten_khach_hang ~* $1
              OR dh.ma_don_hang ~* $1 OR mh.ma_hang ~* $1
              OR pin.mau_vai ~* $1 OR pin.kich_vai ~* $1
              OR pin.kich_phim ~* $1)`;
  if (missingProfit) cond += ' AND pin.loi_nhuan IS NULL';
  return cond;
}

async function list({ search = '', missingProfit = false, offset = 0, limit = 20 }) {
  const where = `${buildWhere(search, missingProfit)} AND pin.dang_hoat_dong`; // ẩn phần in đã xóa mềm
  const dataSql = `
    SELECT pin.id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           pin.tinh_chat_in, pin.do_in, pin.mau_in, pin.so_luong_don_hang, pin.loi_nhuan,
           mh.ma_hang, mh.ten_ma_hang,
           dh.ma_don_hang, dh.so_po,
           kh.ma_khach_hang, kh.ten_khach_hang,
           COALESCE(SUM(dv.so_luong_vai_ve) FILTER (WHERE ${dotTinhSlnvSql('dv', 'pin.luong_sx')}), 0)::int AS tong_vai_ve,
           MIN(dv.han_giao_hang) AS han_giao_hang,
           MAX(dv.ngay_vai_ve) AS ngay_vai_ve,
           COUNT(dv.id)::int AS so_dot_vai
    ${BASE_JOINS}
    LEFT JOIN dot_vai_ve dv ON dv.phan_in_id = pin.id AND dv.trang_thai <> 'DA_GOP'
    WHERE ${where}
    GROUP BY pin.id, mh.ma_hang, mh.ten_ma_hang, dh.ma_don_hang, dh.so_po, kh.ma_khach_hang, kh.ten_khach_hang
    ORDER BY pin.created_date DESC
    LIMIT $2 OFFSET $3`;
  const countSql = `SELECT count(*)::int AS total ${BASE_JOINS} WHERE ${where}`;

  const [data, count] = await Promise.all([
    query(dataSql, [mauTim(search), limit, offset]),
    query(countSql, [mauTim(search)]),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// Điều kiện lọc theo GIAI ĐOẠN (chip) của phần in — DÙNG CHUNG với dashboard.stageCounts.
// "Mỗi phần in chỉ ở 1 trạm" = giai đoạn KÉM TIẾN ĐỘ NHẤT (dominant) trong các đợt vải của nó
// (utils/stage.js). Nhờ vậy: Σ(phần in mỗi chip) = tổng phần in, khớp dashboard + mọi danh sách.
function stageCondition(stage) {
  return chipCondition(stage, 'pin.id'); // null nếu stage rỗng/'ALL' → không lọc giai đoạn
}

// Danh sách "phần in vải về": GỘP theo phần in (mỗi dòng = 1 phần in), kèm mảng đợt vải về.
// Hỗ trợ: tìm nhanh (search), lọc nhiều trường cùng lúc (filters, AND), lọc theo giai đoạn (stage).
// Cột cho phép sắp xếp (whitelist) ở màn "Tất cả" — map key FE → biểu thức SQL.
const VAIVE_SORT = {
  khach: 'kh.ten_khach_hang', don: 'dh.ma_don_hang', maHang: 'mh.ma_hang',
  mauVai: 'pin.mau_vai', kichVai: 'pin.kich_vai', kichPhim: 'pin.kich_phim',
  slDon: 'pin.so_luong_don_hang', slVai: 'dvj.tong_vai',
  ngayVai: 'dvj.ngay_vai_min', hanGiao: 'dvj.han_min',
  slIn: 'ts.pcs_in', kiemDat: 'ts.sl_dat', sua: 'ts.sl_sua', suaDat: 'ts.sl_sua_dat',
};

async function listVaiVe({ search = '', filters = {}, stage = '', offset = 0, limit = 20, sortKey = '', sortDir = '' }) {
  const params = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const cond = [];
  // Hiển thị theo phương án in (mig 067) — 'TRUE' khi bật hết nên không ảnh hưởng gì.
  cond.push(await dkTrang('DH_PHAN_IN', 'pin', 'pin.id'));

  if (search) {
    const p = add(mauTim(search));
    cond.push(`(pin.ma_phan ~* ${p} OR kh.ten_khach_hang ~* ${p}
      OR dh.ma_don_hang ~* ${p} OR mh.ma_hang ~* ${p}
      OR pin.mau_vai ~* ${p} OR pin.kich_vai ~* ${p} OR pin.kich_phim ~* ${p}
      OR EXISTS (SELECT 1 FROM dot_vai_ve dvs WHERE dvs.phan_in_id=pin.id AND dvs.ma_dot_vai ~* ${p}))`);
  }
  // Lọc từng trường (AND với nhau).
  const FIELD = { khach: 'kh.ten_khach_hang', don: 'dh.ma_don_hang', maHang: 'mh.ma_hang',
    codePhan: 'pin.ma_phan', mauVai: 'pin.mau_vai', kichVai: 'pin.kich_vai', kichPhim: 'pin.kich_phim' };
  for (const [k, col] of Object.entries(FIELD)) {
    if (filters[k]) { const p = add(mauTim(filters[k])); cond.push(`${col} ~* ${p}`); }
  }
  // Lọc theo NGÀY VẢI VỀ (khoảng): phần in có ≥1 đợt vải với ngay_vai_ve trong khoảng.
  if (filters.ngayVaiTu || filters.ngayVaiDen) {
    const parts = ['dvd.phan_in_id = pin.id'];
    if (filters.ngayVaiTu) parts.push(`dvd.ngay_vai_ve >= ${add(filters.ngayVaiTu)}::date`);
    if (filters.ngayVaiDen) parts.push(`dvd.ngay_vai_ve <= ${add(filters.ngayVaiDen)}::date`);
    cond.push(`EXISTS (SELECT 1 FROM dot_vai_ve dvd WHERE ${parts.join(' AND ')})`);
  }
  const sc = stageCondition(stage);
  if (sc) cond.push(`(${sc})`);
  // Lọc "đã chuyển / chưa chuyển READY" (chỉ dùng ở chip "Tất cả"). DA = có ≥1 đợt đã chuyển; CHUA = còn đợt chờ & chưa có đợt nào chuyển.
  cond.push("dh.trang_thai IS DISTINCT FROM 'CLOSED_FINANCE'");
  cond.push('pin.dang_hoat_dong'); // ẩn phần in đã xóa mềm
  // Hệ thống đi theo ĐỢT VẢI (15/09/2026): phần in không còn đợt vải sống thì không hiện.
  cond.push("EXISTS (SELECT 1 FROM dot_vai_ve dvl WHERE dvl.phan_in_id=pin.id AND dvl.trang_thai NOT IN ('DA_GOP','DA_HUY'))");

  const limitP = add(limit); const offsetP = add(offset);
  // Sắp xếp động (whitelist cột + hướng) — mặc định theo khách/đơn/mã/phần.
  const DEFAULT_ORDER = 'kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.ma_phan';
  const orderBy = (sortKey && VAIVE_SORT[sortKey])
    ? `${VAIVE_SORT[sortKey]} ${sortDir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, ${DEFAULT_ORDER}`
    : DEFAULT_ORDER;
  // 1 query duy nhất: tổng số phần in qua COUNT(*) OVER(). Gửi SQL 1 dòng (IPS-safe).
  // Chọn trang TRƯỚC rồi mới tính LATERAL đợt vải + sổ cái tem (03/11/2026): COUNT OVER + ORDER BY buộc mọi phần in khớp
  //   lọc chạy qua hàng rào LIMIT, bản cũ vì thế chạy 2 LATERAL cho ~8.400 phần in để lấy 20 dòng. Riêng 4 cột sắp xếp
  //   theo sổ cái tem (`SAP_THEO_TEM`) phải tính hết mới sắp được ⇒ giữ đường cũ.
  const SAP_THEO_TEM = ['slIn', 'kiemDat', 'sua', 'suaDat'].includes(sortKey);
  const SAP_THEO_DOT = ['slVai', 'ngayVai', 'hanGiao'].includes(sortKey);
  const LAT_DVJ = `LEFT JOIN LATERAL (
      SELECT count(*)::int AS so_dot,
             COALESCE(SUM(dv.so_luong_vai_ve) FILTER (WHERE ${dotTinhSlnvSql('dv', 'pin.luong_sx')}),0)::int AS tong_vai,
             min(dv.ngay_vai_ve) AS ngay_vai_min, min(dv.han_giao_hang) AS han_min,
             min(dv.created_date) AS created_min,
             COALESCE(json_agg(json_build_object(
               'dot_vai_id', dv.id, 'ma_dot_vai', dv.ma_dot_vai, 'so_luong_vai_ve', dv.so_luong_vai_ve,
               'ngay_vai_ve', dv.ngay_vai_ve, 'han_giao_hang', dv.han_giao_hang
             ) ORDER BY dv.ngay_vai_ve NULLS LAST, dv.ma_dot_vai), '[]') AS dot_vai
      FROM dot_vai_ve dv WHERE dv.phan_in_id = pin.id AND dv.trang_thai <> 'DA_GOP'
    ) dvj ON true`;
  const CHON_TRANG = `WITH trang AS MATERIALIZED (
      SELECT pin.id, COUNT(*) OVER()::int AS total_count, row_number() OVER (ORDER BY ${orderBy}) AS stt
      ${BASE_JOINS} ${SAP_THEO_DOT ? LAT_DVJ : ''}
      WHERE ${cond.join(' AND ')}
      ORDER BY ${orderBy}
      LIMIT ${limitP} OFFSET ${offsetP}
    )`;
  const sql = `
    ${SAP_THEO_TEM ? '' : CHON_TRANG}
    SELECT pin.id AS phan_in_id, pin.ma_phan,
           (SELECT string_agg(DISTINCT dvb.barcode, ', ') FROM dot_vai_ve dvb WHERE dvb.phan_in_id = pin.id AND dvb.barcode IS NOT NULL) AS barcode,
           pin.barcode AS barcode_phan_in,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, pin.luong_sx, pin.ep_truoc,
           pin.so_luong_don_hang, pin.loi_nhuan,
           (SELECT h.phuong_an_in FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id
             AND h.dang_hoat_dong WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong LIMIT 1) AS phuong_an_in,
           mh.ma_hang, mh.ten_ma_hang, dh.ma_don_hang, dh.so_po,
           kh.ma_khach_hang, kh.ten_khach_hang,
           dvj.so_dot, dvj.dot_vai,
           dvj.created_min AS tg_len_mes,
           ts.pcs_in, ts.so_tem, ts.sl_dat, ts.sl_sua, ts.sl_sua_dat, ts.tems,
           ${SAP_THEO_TEM ? 'COUNT(*) OVER()::int' : 'trang.total_count'} AS total_count
    ${SAP_THEO_TEM ? BASE_JOINS : `FROM trang JOIN phan_in pin ON pin.id = trang.id
      JOIN ma_hang mh ON mh.id = pin.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id
      JOIN khach_hang kh ON kh.id = dh.khach_hang_id`}
    ${LAT_DVJ}
    LEFT JOIN LATERAL (
      WITH tp AS (
        SELECT tm.id, tm.ma_tem, tm.so_luong, tm.trang_thai, tm.created_date,
               tm.sl_kcs_sua, tm.sl_kcs_dat, tm.sl_sua_dat, tm.sl_oqc_dat, tm.sl_oqc_dat_sua, tm.sl_da_giao,
               tm.sl_sua_tach, ${slKcsTachSql('tm')} AS sl_kcs_tach
        FROM tem tm
        JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id
        JOIN lenh_san_xuat ls ON ls.id=ps.lenh_san_xuat_id AND ls.trang_thai<>'HUY'
        JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id
        JOIN dot_vai_ve dv2 ON dv2.id=lsd.dot_vai_ve_id AND dv2.phan_in_id=pin.id
      )
      SELECT
        COALESCE(SUM(so_luong) FILTER (WHERE trang_thai<>'HUY'),0)::int AS pcs_in,
        count(*) FILTER (WHERE trang_thai<>'HUY')::int AS so_tem,
        (SELECT COALESCE(SUM(so_luong_dat),0)::int FROM kcs k WHERE k.tem_id IN (SELECT id FROM tp)) AS sl_dat,
        (SELECT COALESCE(SUM(GREATEST(so_luong_loi-COALESCE(so_luong_huy,0),0)),0)::int FROM kcs k WHERE k.tem_id IN (SELECT id FROM tp)) AS sl_sua,
        (SELECT COALESCE(SUM(so_luong_sua_dat),0)::int FROM sua s WHERE s.tem_id IN (SELECT id FROM tp)) AS sl_sua_dat,
        COALESCE((
          SELECT json_agg(json_build_object(
            'tem_id', tp2.id, 'ma_tem', tp2.ma_tem, 'so_luong', tp2.so_luong, 'trang_thai', tp2.trang_thai,
            'kcs_dat', k.so_luong_dat, 'kcs_loi', k.so_luong_loi, 'sua_dat', s.so_luong_sua_dat, 'oqc_ket_qua', o.ket_qua,
            'sl_sua', tp2.sl_kcs_sua,
            'con_oqc_kcs', (tp2.sl_kcs_dat - tp2.sl_kcs_tach - (tp2.sl_oqc_dat - tp2.sl_oqc_dat_sua)),
            'con_oqc_sua', (tp2.sl_sua_dat - tp2.sl_oqc_dat_sua - (tp2.sl_sua_tach - tp2.sl_kcs_tach)),
            'giao_kcs', (tp2.sl_oqc_dat - tp2.sl_oqc_dat_sua),
            'giao_sua', tp2.sl_oqc_dat_sua
          ) ORDER BY tp2.created_date, tp2.ma_tem)
          FROM tp tp2
          LEFT JOIN LATERAL (SELECT so_luong_dat, so_luong_loi FROM kcs WHERE tem_id=tp2.id ORDER BY created_date DESC LIMIT 1) k ON true
          LEFT JOIN LATERAL (SELECT so_luong_sua_dat FROM sua WHERE tem_id=tp2.id ORDER BY created_date DESC LIMIT 1) s ON true
          LEFT JOIN LATERAL (SELECT ket_qua FROM oqc WHERE tem_id=tp2.id ORDER BY created_date DESC LIMIT 1) o ON true
          WHERE tp2.trang_thai<>'HUY'
        ), '[]') AS tems
      FROM tp
    ) ts ON true
    ${SAP_THEO_TEM ? `WHERE ${cond.join(' AND ')} ORDER BY ${orderBy} LIMIT ${limitP} OFFSET ${offsetP}` : 'ORDER BY trang.stt'}`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), params);
  const total = rows.length ? rows[0].total_count : 0;
  return { rows, total };
}

// Ledger theo TỪNG ĐỢT SẢN XUẤT (lệnh non-HUY) của các phần in trong 1 trang "Tất cả" — query RIÊNG (IPS-safe).
// 1 lệnh gom set nhiều phần in → xuất hiện dưới mỗi phần in (ledger ở mức lệnh, không tách — theo giới hạn đã ghi).
// `chuyen_in_tt` = chuyền THỰC TẾ (`phieu_san_xuat.chuyen_id`, không phải chuyền kế hoạch của lệnh; bỏ phiếu HUY và phiếu
// do script hệ thống ghi) — lệnh chưa bấm chạy ⇒ NULL; ngừng rồi chạy lại ở máy khác ⇒ nhiều mã, ngăn dấu phẩy.
async function dotSanXuatLedger(phanInIds) {
  if (!phanInIds || phanInIds.length === 0) return {};
  const sql = `
    SELECT sub.phan_in_id::text AS phan_in_id, sub.lenh_id::text AS lenh_id, sub.ma_lenh_san_xuat, sub.giai_doan,
           sub.ma_dot_vai, sub.so_dot_vai, sub.dot_vai_list, sub.ngay_vai_ve, sub.han_giao_hang,
           (SELECT string_agg(DISTINCT cs.ma_chuyen, ', ') FROM phieu_san_xuat ps JOIN chuyen_san_xuat cs ON cs.id=ps.chuyen_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND ps.trang_thai<>'HUY' AND COALESCE(ps.ghi_chu,'') NOT LIKE '[HỆ THỐNG%') AS chuyen_in_tt,
           COALESCE((SELECT SUM(tm.so_luong) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_in,
           COALESCE((SELECT SUM(tm.sl_kcs_dat) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_kcs_dat,
           COALESCE((SELECT SUM(tm.sl_kcs_sua) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_sua,
           COALESCE((SELECT SUM(tm.sl_sua_dat) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_sua_dat,
           COALESCE((SELECT SUM(tm.sl_kcs_huy) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_kcs_huy,
           COALESCE((SELECT SUM(tm.sl_sua_huy) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_sua_huy,
           (SELECT max(o.created_date) FROM oqc o JOIN tem tm ON tm.id=o.tem_id JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id) AS tg_oqc,
           (SELECT o.ket_qua FROM oqc o JOIN tem tm ON tm.id=o.tem_id JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id ORDER BY o.created_date DESC LIMIT 1) AS tt_oqc,
           COALESCE((SELECT SUM(tm.sl_da_giao) FROM tem tm JOIN phieu_san_xuat ps ON ps.id=tm.phieu_san_xuat_id WHERE ps.lenh_san_xuat_id=sub.lenh_id AND tm.trang_thai<>'HUY'),0)::int AS sl_giao
    FROM (
      SELECT dvx.phan_in_id, ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.giai_doan, ls.created_date,
             string_agg(DISTINCT dvx.ma_dot_vai, ', ') AS ma_dot_vai,
             count(DISTINCT dvx.id)::int AS so_dot_vai,
             json_agg(json_build_object('ma_dot_vai', dvx.ma_dot_vai, 'so_luong', lx.so_luong,
                      'so_luong_vai_ve', dvx.so_luong_vai_ve, 'ngay_vai_ve', dvx.ngay_vai_ve,
                      'han_giao_hang', dvx.han_giao_hang) ORDER BY dvx.ma_dot_vai) AS dot_vai_list,
             min(dvx.ngay_vai_ve) AS ngay_vai_ve, min(dvx.han_giao_hang) AS han_giao_hang
      FROM lenh_san_xuat ls
      JOIN lenh_sx_dot_vai lx ON lx.lenh_san_xuat_id = ls.id
      JOIN dot_vai_ve dvx ON dvx.id = lx.dot_vai_ve_id
      WHERE ls.trang_thai <> 'HUY' AND dvx.phan_in_id = ANY($1::uuid[])
      GROUP BY dvx.phan_in_id, ls.id, ls.ma_lenh_san_xuat, ls.giai_doan, ls.created_date
    ) sub
    ORDER BY sub.phan_in_id, sub.created_date`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [phanInIds]);
  const byPin = {};
  rows.forEach((r) => { (byPin[r.phan_in_id] = byPin[r.phan_in_id] || []).push(r); });
  return byPin;
}

async function findById(id) {
  const sql = `
    SELECT pin.id, pin.ma_phan,
           (SELECT string_agg(DISTINCT dvb.barcode, ', ') FROM dot_vai_ve dvb WHERE dvb.phan_in_id = pin.id AND dvb.barcode IS NOT NULL) AS barcode,
           pin.barcode AS barcode_phan_in,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, pin.luong_sx, pin.ep_truoc,
           (SELECT h.phuong_an_in FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id
             AND h.dang_hoat_dong WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong LIMIT 1) AS phuong_an_in,
           pin.do_in, pin.mau_in, pin.so_luong_don_hang, pin.loi_nhuan, pin.ghi_chu,
           mh.ma_hang, mh.ten_ma_hang,
           dh.ma_don_hang, dh.so_po, dh.ten_don_hang,
           kh.ma_khach_hang, kh.ten_khach_hang
    ${BASE_JOINS}
    WHERE pin.id = $1`;
  const { rows } = await query(sql, [id]);
  return rows[0] || null;
}

async function listDotVai(phanInId) {
  const sql = `
    SELECT dv.id, dv.ma_dot_vai, dv.ngay_vai_ve, dv.han_giao_hang, dv.so_luong_vai_ve,
           dv.so_luong_thieu, dv.so_luong_hu, dv.trang_thai, ldv.ten_loai AS loai_dot_vai,
           dv.created_date AS tg_len_mes
    FROM dot_vai_ve dv
    LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    WHERE dv.phan_in_id = $1
    ORDER BY dv.ngay_vai_ve NULLS LAST, dv.ma_dot_vai`;
  const { rows } = await query(sql, [phanInId]);
  return rows;
}

// Hành trình phần in — THEO ĐỢT SẢN XUẤT (cấu trúc mới): mỗi đợt SX (lệnh ≠ HUY) là 1 hành trình riêng.
//  - READY (mức phần in) tách riêng vì DÙNG CHUNG cho mọi đợt SX (khuôn/film/mực dùng chung).
//  - Mỗi hành trình (journey): RELEASE_1 → RELEASE_2 → SẢN XUẤT → CHỜ KHÔ → KIỂM → SỬA → OQC → GIAO,
//    checklist mức lệnh (Test Run) + mốc thời gian suy từ phiếu/tem/kcs/sua/oqc/giao của CHÍNH lệnh đó.
// Trả về { ready: {ma_tram,ten_tram,thu_tu,checklists[]}|null, journeys: [{lenh_id,ma_lenh_san_xuat,giai_doan,dot_vai[],trams[]}] }.
async function getPhanInTimeline(phanInId) {
  const tramSql = `SELECT t.ma_tram, t.ten_tram, t.thu_tu
    FROM tram t JOIN workflow_version wv ON wv.id=t.workflow_version_id
    WHERE wv.la_hien_hanh=true ORDER BY t.thu_tu`;

  // READY (mức phần in) — checklist chung
  // ⚠ `tu_dong` = mục do HỆ THỐNG đặt hộ, không phải người bấm (`erpsync.simulateReadyDone` khi ERP
  //   `KTCankiemtra = 0`). An toàn vì query đã lọc `trang_thai='DAT'`: dòng CHƯA ai xác nhận cũng có
  //   `nguoi_xac_nhan_id` NULL nhưng không lọt vào đây. Cùng dấu hiệu với `utils/tech.js`.
  const readyCklSql = `
    SELECT cp.ma_checkpoint, cp.ten_checkpoint, cp.thu_tu AS cp_thu_tu,
           kq.gia_tri_text, kq.tg_xac_nhan AS tg, nd.ho_ten AS nguoi,
           (kq.nguoi_xac_nhan_id IS NULL) AS tu_dong
    FROM ket_qua_checkpoint kq
    JOIN checkpoint cp ON cp.id = kq.checkpoint_id
    JOIN tram t ON t.id = cp.tram_id
    JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh = true
    LEFT JOIN nguoi_dung nd ON nd.id = kq.nguoi_xac_nhan_id
    WHERE kq.trang_thai='DAT' AND kq.phan_in_id = $1 AND t.ma_tram = 'READY'
    ORDER BY cp.thu_tu, kq.tg_xac_nhan`;

  // LỊCH SỬ xác nhận READY (mọi lần DAT, kể cả các CHU KỲ đã bị mở lại) — để dựng READY RIÊNG cho từng đợt SX.
  const readyEventsSql = `
    SELECT cp.ma_checkpoint, cp.ten_checkpoint, cp.thu_tu AS cp_thu_tu, lst.tg_thuc_hien AS tg, nd.ho_ten AS nguoi,
           (lst.nguoi_thuc_hien_id IS NULL) AS tu_dong
    FROM lich_su_trang_thai lst
    JOIN trang_thai tt ON tt.id = lst.trang_thai_moi_id AND tt.ma_trang_thai = 'DAT'
    JOIN ket_qua_checkpoint kq ON kq.id = lst.ket_qua_checkpoint_id AND kq.phan_in_id = $1
    JOIN checkpoint cp ON cp.id = kq.checkpoint_id
    JOIN tram t ON t.id = cp.tram_id
    JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh = true
    LEFT JOIN nguoi_dung nd ON nd.id = lst.nguoi_thuc_hien_id
    WHERE t.ma_tram = 'READY'
    ORDER BY lst.tg_thuc_hien`;

  // Danh sách đợt SX (lệnh ≠ HUY) + đợt vải của mỗi lệnh
  const lenhSql = `
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.giai_doan, ls.created_date, ls.trang_thai, ls.la_in_lai, ls.ngay_ke_hoach,
           COALESCE(json_agg(json_build_object('id', dv.id, 'ma_dot_vai', dv.ma_dot_vai, 'so_luong', lsd.so_luong, 'trang_thai_dot', dv.trang_thai, 'so_luong_vai_ve', dv.so_luong_vai_ve, 'ngay_vai_ve', dv.ngay_vai_ve, 'tg_len_mes', dv.created_date, 'tg_ready', COALESCE(dv.tg_chuyen_ready, dv.created_date), 'kt_can_kiem_tra', dv.kt_can_kiem_tra)
                    ORDER BY dv.ma_dot_vai), '[]') AS dot_vai
    FROM lenh_san_xuat ls
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    WHERE dv.phan_in_id = $1 AND ls.trang_thai <> 'HUY'
    GROUP BY ls.id, ls.ma_lenh_san_xuat, ls.giai_doan, ls.created_date, ls.trang_thai, ls.la_in_lai, ls.ngay_ke_hoach
    ORDER BY ls.created_date`;

  // Checklist mức lệnh (Test Run: TEST_CNSP/TEST_QA) theo từng lệnh
  const lenhCklSql = `
    SELECT kq.lenh_san_xuat_id AS lenh_id, t.ma_tram, cp.ma_checkpoint, cp.ten_checkpoint, cp.thu_tu AS cp_thu_tu,
           kq.gia_tri_text, kq.tg_xac_nhan AS tg, nd.ho_ten AS nguoi
    FROM ket_qua_checkpoint kq
    JOIN checkpoint cp ON cp.id = kq.checkpoint_id
    JOIN tram t ON t.id = cp.tram_id
    JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh = true
    LEFT JOIN nguoi_dung nd ON nd.id = kq.nguoi_xac_nhan_id
    WHERE kq.trang_thai='DAT' AND kq.lenh_san_xuat_id IN (
      SELECT DISTINCT lsd.lenh_san_xuat_id FROM lenh_sx_dot_vai lsd
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
      WHERE dv.phan_in_id = $1 AND ls.trang_thai <> 'HUY')
    ORDER BY t.thu_tu, cp.thu_tu, kq.tg_xac_nhan`;

  // Mốc thời gian per LỆNH per trạm (RELEASE_1..GIAO)
  const mocSql = `
    WITH l_pin AS (
      SELECT DISTINCT ls.id AS lenh_id, ls.created_date, ls.created_by
      FROM lenh_san_xuat ls
      JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      WHERE dv.phan_in_id = $1 AND ls.trang_thai <> 'HUY'
    ),
    p_pin AS (
      SELECT DISTINCT l.lenh_id, ps.id AS phieu_id, ps.tg_bd, ps.created_by
      FROM l_pin l JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = l.lenh_id
    ),
    t_pin AS (
      SELECT p.lenh_id, tm.id AS tem_id, tm.created_date, tm.created_by
      FROM p_pin p JOIN tem tm ON tm.phieu_san_xuat_id = p.phieu_id
    )
    SELECT lenh_id, ma_tram, min(tg) AS tg, (array_agg(nguoi ORDER BY tg NULLS LAST))[1] AS nguoi, count(*)::int AS so_luong
    FROM (
      SELECT l.lenh_id, 'RELEASE_1' AS ma_tram, l.created_date AS tg, nd.ho_ten AS nguoi FROM l_pin l LEFT JOIN nguoi_dung nd ON nd.id=l.created_by
      UNION ALL
      SELECT l.lenh_id, 'RELEASE_2', a.thoi_gian, nd.ho_ten FROM l_pin l JOIN audit_log a ON a.id_ban_ghi = l.lenh_id::text
        AND a.ten_bang='lenh_san_xuat' AND a.hanh_dong='RELEASE_2' LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
      UNION ALL
      SELECT p.lenh_id, 'SAN_XUAT', p.tg_bd, nd.ho_ten FROM p_pin p LEFT JOIN nguoi_dung nd ON nd.id=p.created_by
      UNION ALL
      SELECT tp.lenh_id, 'CHO_KHO', tp.created_date, nd.ho_ten FROM t_pin tp LEFT JOIN nguoi_dung nd ON nd.id=tp.created_by
      UNION ALL
      SELECT tp.lenh_id, 'KIEM', k.created_date, nd.ho_ten FROM kcs k JOIN t_pin tp ON tp.tem_id=k.tem_id LEFT JOIN nguoi_dung nd ON nd.id=k.created_by
      UNION ALL
      SELECT tp.lenh_id, 'SUA', s.created_date, nd.ho_ten FROM sua s JOIN t_pin tp ON tp.tem_id=s.tem_id LEFT JOIN nguoi_dung nd ON nd.id=s.created_by
      UNION ALL
      SELECT tp.lenh_id, 'OQC', o.created_date, nd.ho_ten FROM oqc o JOIN t_pin tp ON tp.tem_id=o.tem_id LEFT JOIN nguoi_dung nd ON nd.id=o.created_by
      UNION ALL
      SELECT tp.lenh_id, 'DONE_DELIVERY', COALESCE(gh.ngay_giao::timestamptz, gh.updated_date), nd.ho_ten
        FROM giao_hang gh JOIN giao_hang_tem ght ON ght.giao_hang_id=gh.id JOIN t_pin tp ON tp.tem_id=ght.tem_id
        LEFT JOIN nguoi_dung nd ON nd.id=gh.updated_by WHERE gh.trang_thai='DA_GIAO'
    ) m
    WHERE tg IS NOT NULL
    GROUP BY lenh_id, ma_tram`;

  // SỐ LƯỢNG per LỆNH per trạm (để hiện ở node hành trình: SL release/in, KCS đạt/sửa/hủy, sửa đạt, OQC, giao).
  // ⚠⚠ ĐỌC SỔ CÁI TEM, KHÔNG cộng các dòng kcs/sua/oqc (03/10/2026 — người dùng bắt: thẻ OQC hiện "Đạt 95" trong khi
  //   cả lô đã qua giao 937):
  //   · OQC là BỐC MẪU: số "đạt" nhập ở OQC chỉ là SỐ MẪU đạt. Xác nhận đạt (hoặc không đạt nhưng cho giao) ⇒ CẢ LÔ
  //     nguồn qua giao (`oqc.sl_qua_giao`, cộng vào `tem.sl_oqc_dat`). Thẻ OQC hiện "Qua giao" = Σ `sl_oqc_dat`
  //     (đã trừ lượt hủy xác nhận) + "Chờ OQC" (`CON_OQC`) + số mẫu (bốc / lỗi) để tham khảo.
  //   · KCS: Sửa / Hủy lấy `sl_kcs_sua`/`sl_kcs_huy` — số CHÍNH THỨC sau Phân loại lỗi (dòng `kcs` chỉ có tổng hư).
  //     Tem 17 con mang `sl_kcs_dat` = phần sửa đạt đã tách ⇒ KHÔNG cộng vào "Đạt" của KCS (chỉ tem gốc).
  //   · Giao: chỉ phiếu `DA_GIAO` (phiếu `TAO` chưa xác nhận / `HUY` không tính).
  const qaRepo = require('../quality/quality.repository');
  const conOqc = qaRepo.CON_OQC.replace(/\bt\./g, 'tp.');
  const qtySql = `
    WITH l AS (
      SELECT DISTINCT ls.id AS lenh_id, ls.so_luong_release
      FROM lenh_san_xuat ls JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      WHERE dv.phan_in_id = $1 AND ls.trang_thai <> 'HUY'
    ),
    tp AS (
      SELECT l.lenh_id, tm.id AS tem_id, tm.so_luong, tm.trang_thai, (tm.tem_goc_id IS NOT NULL) AS la_con,
             tm.sl_kcs_dat, tm.sl_kcs_sua, tm.sl_kcs_huy, tm.sl_sua_dat, tm.sl_sua_huy, tm.sl_oqc_dat, tm.sl_sua_tach
      FROM l JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = l.lenh_id
      JOIN tem tm ON tm.phieu_san_xuat_id = ps.id
    ),
    s AS (
      SELECT tp.lenh_id,
        COALESCE(SUM(tp.so_luong), 0)::int AS pcs_in,
        COALESCE(SUM(tp.sl_kcs_dat) FILTER (WHERE NOT tp.la_con), 0)::int AS kcs_dat,
        COALESCE(SUM(tp.sl_kcs_sua) FILTER (WHERE NOT tp.la_con), 0)::int AS kcs_sua,
        COALESCE(SUM(tp.sl_kcs_huy) FILTER (WHERE NOT tp.la_con), 0)::int AS kcs_huy,
        COALESCE(SUM(tp.sl_sua_dat) FILTER (WHERE NOT tp.la_con), 0)::int AS sua_dat,
        COALESCE(SUM(tp.sl_sua_huy) FILTER (WHERE NOT tp.la_con), 0)::int AS sua_huy,
        COALESCE(SUM(tp.sl_oqc_dat), 0)::int AS oqc_qua_giao,
        COALESCE(SUM(GREATEST(${conOqc}, 0)), 0)::int AS cho_oqc
      FROM tp WHERE tp.trang_thai <> 'HUY' GROUP BY tp.lenh_id
    )
    SELECT l.lenh_id, l.so_luong_release, s.pcs_in, s.kcs_dat, s.kcs_sua, s.kcs_huy, s.sua_dat, s.sua_huy,
      s.oqc_qua_giao, s.cho_oqc,
      COALESCE((SELECT SUM(o.so_luong_kiem) FROM oqc o WHERE o.tem_id IN (SELECT tem_id FROM tp WHERE tp.lenh_id=l.lenh_id)
        AND ${qaRepo.notCancelledQc('o', 'oqc')}),0)::int AS mau_kiem,
      COALESCE((SELECT SUM(o.so_luong_loi) FROM oqc o WHERE o.tem_id IN (SELECT tem_id FROM tp WHERE tp.lenh_id=l.lenh_id)
        AND ${qaRepo.notCancelledQc('o', 'oqc')}),0)::int AS mau_loi,
      COALESCE((SELECT SUM(ght.so_luong_giao) FROM giao_hang_tem ght JOIN giao_hang gh ON gh.id = ght.giao_hang_id AND gh.trang_thai = 'DA_GIAO'
        WHERE ght.tem_id IN (SELECT tem_id FROM tp WHERE tp.lenh_id=l.lenh_id)),0)::int AS giao
    FROM l LEFT JOIN s ON s.lenh_id = l.lenh_id`;

  // Đợt vải CHƯA release (chưa có lệnh ≠ HUY nào) — để hiện hành trình READY NGAY, không chờ tạo lệnh.
  const pendingSql = `
    SELECT dv.id, dv.ma_dot_vai, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong, dv.ngay_vai_ve, dv.created_date AS tg_len_mes,
           COALESCE(dv.tg_chuyen_ready, dv.created_date) AS tg_ready, dv.kt_can_kiem_tra, ldv.ten_loai AS loai_dot_vai
    FROM dot_vai_ve dv LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
    WHERE dv.phan_in_id = $1 AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
      AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
                      WHERE lsd.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY')
    ORDER BY dv.created_date, dv.ma_dot_vai`;

  // ĐI THẲNG PKH, KHÔNG QUA PKT? — phần in mà mốc kết thúc READY (`QC_XAC_NHAN`) do HỆ THỐNG đặt hộ
  // (ERP `KTCankiemtra = 0` → `erpsync.simulateReadyDone`). Dùng ĐÚNG dấu hiệu của `utils/tech.js
  // readyTuDongSql` để 2 nơi không bao giờ nói khác nhau. Query nhẹ theo PK (IPS-safe).
  // ⚠ CỐ Ý ở mức PHẦN IN, không theo từng chu kỳ READY: `lich_su_trang_thai` của các lượt tự động CŨ
  //   không có dòng nào (bản vá ghi lịch sử mới từ 19/08/2026) nên suy theo chu kỳ sẽ trống ở đúng
  //   nhóm cần đánh dấu. Đo prod 10/09: 192 phần in, trong đó 90/92 nhóm cũ là HOÀN TOÀN tự động.
  const khongQuaKtSql = `SELECT EXISTS (
    SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id = kq.checkpoint_id
     WHERE kq.phan_in_id = $1 AND cp.ma_checkpoint = 'QC_XAC_NHAN'
       AND kq.trang_thai = 'DAT' AND kq.nguoi_xac_nhan_id IS NULL) AS e`;

  // Xác nhận READY RIÊNG CỦA TỪNG ĐỢT (mig 098 `ready_xac_nhan_dot`) — nguồn ưu tiên cho READY theo đợt.
  // ⚠ Thiếu bảng (chưa chạy mig 098) thì câu này lỗi ⇒ bắt lại, coi như rỗng (không chặn hành trình).
  const readyDotSql = `
    SELECT x.dot_vai_ve_id, cp.ma_checkpoint, cp.ten_checkpoint, cp.thu_tu AS cp_thu_tu,
           COALESCE(x.tg_xac_nhan, x.updated_date) AS tg, nd.ho_ten AS nguoi, (x.nguoi_xac_nhan_id IS NULL) AS tu_dong
    FROM ready_xac_nhan_dot x JOIN checkpoint cp ON cp.id = x.checkpoint_id
    LEFT JOIN nguoi_dung nd ON nd.id = x.nguoi_xac_nhan_id
    WHERE x.phan_in_id = $1 AND x.trang_thai = 'DAT'`;

  const [tramR, readyR, readyEvR, lenhR, lenhCklR, mocR, qtyR, pendingR, ktR, readyDotR] = await Promise.all([
    query(tramSql.replace(/\s+/g, ' ')),
    query(readyCklSql.replace(/\s+/g, ' '), [phanInId]),
    query(readyEventsSql.replace(/\s+/g, ' '), [phanInId]),
    query(lenhSql.replace(/\s+/g, ' '), [phanInId]),
    query(lenhCklSql.replace(/\s+/g, ' '), [phanInId]),
    query(mocSql.replace(/\s+/g, ' '), [phanInId]),
    query(qtySql.replace(/\s+/g, ' '), [phanInId]),
    query(pendingSql.replace(/\s+/g, ' '), [phanInId]),
    query(khongQuaKtSql.replace(/\s+/g, ' '), [phanInId]),
    query(readyDotSql.replace(/\s+/g, ' '), [phanInId]).catch(() => ({ rows: [] })),
  ]);
  const khongQuaKt = !!ktR.rows[0].e;
  const qtyByLenh = new Map(qtyR.rows.map((r) => [r.lenh_id, r]));
  // Số lượng hiển thị ở từng node theo trạm (mảng {label, value}).
  const nodeQty = (ma, q) => {
    if (!q) return [];
    switch (ma) {
      case 'RELEASE_1': case 'RELEASE_2': return [{ label: 'SL release', value: q.so_luong_release || 0 }];
      case 'SAN_XUAT': case 'CHO_KHO': return [{ label: 'SL in', value: q.pcs_in || 0 }];
      case 'KIEM': return [{ label: 'Đạt', value: q.kcs_dat || 0 }, { label: 'Sửa', value: q.kcs_sua || 0 }, { label: 'Hủy', value: q.kcs_huy || 0 }];
      case 'SUA': return [{ label: 'Sửa đạt', value: q.sua_dat || 0 }, { label: 'Sửa hủy', value: q.sua_huy || 0 }];
      // OQC bốc mẫu: số chính = cả lô qua giao; số mẫu chỉ để tham khảo (ẩn khi 0).
      case 'OQC': return [
        { label: 'Qua giao', value: q.oqc_qua_giao || 0 },
        ...(q.cho_oqc > 0 ? [{ label: 'Chờ OQC', value: q.cho_oqc }] : []),
        ...(q.mau_kiem > 0 ? [{ label: 'Bốc mẫu', value: q.mau_kiem }] : []),
        ...(q.mau_loi > 0 ? [{ label: 'Mẫu lỗi', value: q.mau_loi }] : []),
      ];
      case 'DONE_DELIVERY': return [{ label: 'SL giao', value: q.giao || 0 }];
      default: return [];
    }
  };

  const tramInfo = new Map(tramR.rows.map((t) => [t.ma_tram, t]));
  const tenTram = (ma) => tramInfo.get(ma)?.ten_tram || ma;
  const thuTu = (ma) => tramInfo.get(ma)?.thu_tu ?? 999;

  // READY (mức phần in)
  const ready = readyR.rows.length ? {
    ma_tram: 'READY', ten_tram: tenTram('READY'), thu_tu: thuTu('READY'),
    khong_qua_ky_thuat: khongQuaKt, // FE hiện badge "Không qua kỹ thuật" ngay trên node READY
    checklists: readyR.rows.map((r) => ({
      ma_checkpoint: r.ma_checkpoint, ten_checkpoint: r.ten_checkpoint,
      gia_tri_text: r.gia_tri_text, tg: r.tg, nguoi: r.nguoi || null, tu_dong: !!r.tu_dong,
    })),
  } : null;

  // Gom checklist + mốc theo lệnh
  const cklByLenh = new Map(); // lenh_id -> ma_tram -> checklists[]
  lenhCklR.rows.forEach((r) => {
    if (r.ma_tram === 'READY') return; // READY đã tách riêng
    if (!cklByLenh.has(r.lenh_id)) cklByLenh.set(r.lenh_id, new Map());
    const m = cklByLenh.get(r.lenh_id);
    if (!m.has(r.ma_tram)) m.set(r.ma_tram, []);
    m.get(r.ma_tram).push({ ma_checkpoint: r.ma_checkpoint, ten_checkpoint: r.ten_checkpoint, gia_tri_text: r.gia_tri_text, tg: r.tg, nguoi: r.nguoi || null });
  });
  const mocByLenh = new Map(); // lenh_id -> ma_tram -> moc
  mocR.rows.forEach((r) => {
    if (!mocByLenh.has(r.lenh_id)) mocByLenh.set(r.lenh_id, new Map());
    mocByLenh.get(r.lenh_id).set(r.ma_tram, { tg: r.tg, nguoi: r.nguoi || null, so_luong: r.so_luong });
  });

  // READY RIÊNG cho từng đợt SX = xác nhận READY (DAT) mới nhất TRƯỚC thời điểm tạo lệnh, theo từng checklist
  // (đúng CHU KỲ READY của lệnh đó — 1 phần in có nhiều READY khi được mở lại giữa các đợt SX).
  const readyEvents = readyEvR.rows;
  const readyForLenh = (createdDate) => {
    const T = new Date(createdDate).getTime();
    const byCp = new Map();
    for (const e of readyEvents) {
      if (new Date(e.tg).getTime() <= T) byCp.set(e.ma_checkpoint, e); // events đã ORDER BY tg → giữ cái mới nhất ≤ T
    }
    const checklists = [...byCp.values()].sort((a, b) => a.cp_thu_tu - b.cp_thu_tu)
      .map((e) => ({
        ma_checkpoint: e.ma_checkpoint, ten_checkpoint: e.ten_checkpoint,
        gia_tri_text: null, tg: e.tg, nguoi: e.nguoi || null, tu_dong: !!e.tu_dong,
      }));
    if (!checklists.length) return null;
    return {
      ma_tram: 'READY', ten_tram: tenTram('READY'), thu_tu: thuTu('READY'),
      khong_qua_ky_thuat: khongQuaKt, checklists, moc: null,
    };
  };

  // ⚠⚠⚠ READY THEO TỪNG ĐỢT VẢI (22/09/2026 — người dùng: "2 đợt vải thì phải có 2 lần xác nhận ready,
  //   hiện đợt 1, đợt 2 kèm thời gian"). Mỗi mục Khuôn/Film/Mực/QC của đợt d lấy:
  //   (1) dòng RIÊNG của đợt trong `ready_xac_nhan_dot` (DAT) nếu có; nếu không
  //   (2) LẦN XÁC NHẬN ĐẦU TIÊN trong `lich_su_trang_thai` KỂ TỪ lúc đợt lên READY — chính lần đã "phủ"
  //       đợt đó (luật mốc `utils/tech.js dotMucDatSql` nhánh a), chỉ khi dòng tổng hiện còn DAT.
  //   ⚠ KHÔNG đọc `ket_qua_checkpoint.tg_xac_nhan`: dòng tổng bị ghi đè mỗi lần xác nhận lại (vd lần
  //     hệ thống tự xác nhận cho đợt sau) ⇒ đợt cũ sẽ hiện người/giờ của đợt mới. Lịch sử giữ TỪNG lần.
  const tongDat = new Set(readyR.rows.map((r) => r.ma_checkpoint));
  const readyDotBy = new Map(); // dot_id -> ma_checkpoint -> row
  readyDotR.rows.forEach((r) => {
    if (!readyDotBy.has(r.dot_vai_ve_id)) readyDotBy.set(r.dot_vai_ve_id, new Map());
    readyDotBy.get(r.dot_vai_ve_id).set(r.ma_checkpoint, r);
  });
  // ⚠⚠ 25/10/2026 (người dùng: "phần in bị trả về, QC xác nhận lại thì phải lấy thời gian LẦN CUỐI"): bản cũ lấy LẦN
  //   ĐẦU TIÊN sau khi đợt lên READY ⇒ bị trả về KT rồi KT/QC xác nhận lại vẫn hiện giờ của chu kỳ 1. Nay lấy lần
  //   CUỐI trong cửa sổ [đợt lên READY, đợt KẾ TIẾP của phần in lên READY) — chặn trên để không lấy nhầm xác nhận
  //   của đợt về sau (dòng tổng xác nhận lại cho đợt mới cũng ghi lịch sử). Cửa sổ trống ⇒ lùi về lần đầu sau T0.
  const tgReadyCacDot = [
    ...lenhR.rows.flatMap((l) => (l.dot_vai || []).filter((x) => x && x.id).map((x) => ({ id: x.id, tg: x.tg_ready || x.tg_len_mes }))),
    ...pendingR.rows.map((x) => ({ id: x.id, tg: x.tg_ready || x.tg_len_mes })),
  ].map((x) => ({ id: x.id, t: new Date(x.tg).getTime() })).filter((x) => Number.isFinite(x.t));
  const readyForDot = (d) => {
    if (!d || !d.id) return null;
    const T0 = new Date(d.tg_ready || d.tg_len_mes).getTime();
    const sau = tgReadyCacDot.filter((x) => x.id !== d.id && Number.isFinite(T0) && x.t > T0).map((x) => x.t);
    const Tend = sau.length ? Math.min(...sau) : Infinity;
    const rieng = readyDotBy.get(d.id) || new Map();
    const byCp = new Map();
    rieng.forEach((r, ma) => byCp.set(ma, r));
    const dauTien = new Map();
    for (const e of readyEvents) {
      if (rieng.has(e.ma_checkpoint) || !tongDat.has(e.ma_checkpoint)) continue;
      const t = new Date(e.tg).getTime();
      if (Number.isFinite(T0) && t < T0) continue;
      if (!dauTien.has(e.ma_checkpoint)) dauTien.set(e.ma_checkpoint, e);
      if (t < Tend) byCp.set(e.ma_checkpoint, e); // events ORDER BY tg ⇒ giữ lần CUỐI trong cửa sổ của đợt
    }
    dauTien.forEach((e, ma) => { if (!byCp.has(ma)) byCp.set(ma, e); });
    const checklists = [...byCp.values()].sort((a, b) => a.cp_thu_tu - b.cp_thu_tu).map((e) => ({
      ma_checkpoint: e.ma_checkpoint, ten_checkpoint: e.ten_checkpoint,
      gia_tri_text: null, tg: e.tg, nguoi: e.nguoi || null, tu_dong: !!e.tu_dong,
    }));
    const qc = byCp.get('QC_XAC_NHAN');
    return {
      ma_tram: 'READY', ten_tram: tenTram('READY'), thu_tu: thuTu('READY'),
      // Theo ĐỢT: ERP `KTCankiemtra = 0` ⇒ đợt này đi thẳng, hệ thống tự xác nhận.
      khong_qua_ky_thuat: d.kt_can_kiem_tra === false,
      checklists, moc: null,
      da_ready: !!qc, tg_ready_xong: qc ? qc.tg : null,
    };
  };

  // "KHÔNG TEST RUN" (27/10/2026, người dùng: "hành trình thêm thông tin test run là bấm không test run"): QA bỏ test
  //   ⇒ không có TEST_CNSP/TEST_QA nên trạm Test Run trống. Đọc audit `RELEASE_2` cờ `bo_test_run` (người · giờ · lý do —
  //   lý do bắt buộc từ 27/10). Lệnh bỏ test đã CỘNG VÀO lệnh đang chạy (`cong_vao_lenh_id`, lệnh bỏ test HUY) ⇒ gắn vào lệnh
  //   đích; lệnh tách theo nhà gia công mang cờ gốc ở `bo_test_run_goc`. Lỗi đọc ⇒ bỏ qua (phụ trợ).
  const boTestByLenh = new Map();
  const lenhIds = lenhR.rows.map((l) => String(l.id));
  if (lenhIds.length) {
    try {
      const { rows } = await query(`SELECT COALESCE(a.gia_tri_moi->>'cong_vao_lenh_id', a.id_ban_ghi) AS lenh_id,
          (SELECT x.ma_lenh_san_xuat FROM lenh_san_xuat x WHERE x.id::text = a.id_ban_ghi) AS tu_lenh,
          (a.gia_tri_moi->>'cong_vao_lenh_id') IS NOT NULL AS cong_vao, a.thoi_gian AS tg, nd.ho_ten AS nguoi,
          a.gia_tri_moi->>'ly_do' AS ly_do
        FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
        WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2'
          AND COALESCE(a.gia_tri_moi->>'bo_test_run', a.gia_tri_moi->>'bo_test_run_goc') = 'true'
          AND (a.id_ban_ghi = ANY($1::text[]) OR a.gia_tri_moi->>'cong_vao_lenh_id' = ANY($1::text[]))
        ORDER BY a.thoi_gian`.replace(/\s+/g, ' '), [lenhIds]);
      rows.forEach((r) => {
        if (!boTestByLenh.has(r.lenh_id)) boTestByLenh.set(r.lenh_id, []);
        boTestByLenh.get(r.lenh_id).push({ tg: r.tg, nguoi: r.nguoi || null, ly_do: r.ly_do || null, tu_lenh: r.cong_vao ? r.tu_lenh : null });
      });
    } catch (e) { console.error('[hanh-trinh] ✗ Không đọc được lượt "Không test run":', e.message); }
  }

  const journeys = lenhR.rows.map((l) => {
    const ckl = cklByLenh.get(l.id) || new Map();
    const moc = mocByLenh.get(l.id) || new Map();
    const q = qtyByLenh.get(l.id);
    const boTest = boTestByLenh.get(String(l.id)) || [];
    const maTrams = new Set([...ckl.keys(), ...moc.keys(), ...(boTest.length ? ['TEST_RUN'] : [])]);
    const trams = [...maTrams].map((ma) => ({
      ma_tram: ma, ten_tram: tenTram(ma), thu_tu: thuTu(ma),
      checklists: ckl.get(ma) || [], moc: moc.get(ma) || null, qty: nodeQty(ma, q),
      ...(ma === 'TEST_RUN' && boTest.length ? { bo_test_run: boTest } : {}),
    })).sort((a, b) => a.thu_tu - b.thu_tu);
    // READY của chu kỳ ứng với lệnh (từ lịch sử); thiếu lịch sử (dữ liệu cũ/seed) → dùng READY hiện tại.
    // 1 đợt vải (thuộc phần in này) ⇒ READY CỦA CHÍNH ĐỢT ĐÓ; lệnh gộp nhiều đợt ⇒ giữ chu kỳ READY cũ.
    const dsDotL = (l.dot_vai || []).filter((d) => d && d.id);
    const readyNode = (dsDotL.length === 1 ? readyForDot(dsDotL[0]) : null) || readyForLenh(l.created_date) || ready;
    return {
      lenh_id: l.id, ma_lenh_san_xuat: l.ma_lenh_san_xuat, giai_doan: l.giai_doan,
      // 11/12/2026: trạng thái / in lại / ngày KH của lệnh — panel Danh sách release cộng "Đã lên kế hoạch tổng".
      trang_thai: l.trang_thai, la_in_lai: !!l.la_in_lai, ngay_ke_hoach: l.ngay_ke_hoach,
      dot_vai: l.dot_vai || [], trams: readyNode ? [readyNode, ...trams] : trams,
    };
  });

  // Khối "chờ release": các đợt vải chưa có lệnh → hiện node READY hiện tại (mức phần in), KHÔNG có LSX.
  // ⚠ `dots` (22/09/2026) = MỖI ĐỢT 1 khối kèm READY RIÊNG của đợt đó. `dot_vai` + `trams` giữ nguyên hình
  //   dạng cũ cho chỗ nào chưa chuyển (`PhanInTraCuuPanel`).
  const pending = pendingR.rows.length ? {
    dot_vai: pendingR.rows.map((r) => ({ ma_dot_vai: r.ma_dot_vai, so_luong: r.so_luong, ngay_vai_ve: r.ngay_vai_ve, tg_len_mes: r.tg_len_mes })),
    trams: ready ? [ready] : [],
    dots: pendingR.rows.map((r) => ({
      id: r.id, ma_dot_vai: r.ma_dot_vai, so_luong: r.so_luong, ngay_vai_ve: r.ngay_vai_ve,
      tg_len_mes: r.tg_len_mes, loai_dot_vai: r.loai_dot_vai, ready: readyForDot(r),
    })),
  } : null;

  return { ready, journeys, pending };
}

// ─── DỮ LIỆU HÀNH TRÌNH GIA CÔNG của 1 phần in (01/10/2026) ───────────────────────────────────────
// Hành trình chung ở trên dựng khuôn Release 1 → Sản xuất → Chờ khô → … cho MỌI lệnh, nên lệnh gia công
// hiện "Sản xuất"/"Chờ khô" lấy từ phiếu + tem 13 lúc NHẬN HÀNG (không có thật) và số liệu cả lệnh
// (gom 3 code phần) ⇒ người xem không biết hàng của code phần mình đang ở nhà gia công, OQC hay giao.
// Hàm này chỉ ĐỌC dữ liệu thô; lắp thành các bước ở `utils/hanhTrinhGiaCong.js` (hàm thuần).
// Trả null khi phần in không có lệnh gia công nào (1 câu nhẹ, phần lớn phần in dừng ở đây).
// ⚠ Không viết lại luật: phần còn lại/đại diện tem mồ côi = `planning.giaCongPhanInRows` · sổ cái tem =
//   `quality.CON_OQC/CON_GIAO` · OQC đã hủy xác nhận = `quality.notCancelledQc` · màn có ẩn hàng không =
//   chạy CHÍNH `dkTrang` của màn OQC/Giao trên từng tem.
async function giaCongHanhTrinhData(phanInId) {
  // eslint-disable-next-line global-require
  const planningRepo = require('../planning/planning.repository');
  // eslint-disable-next-line global-require
  const qaRepo = require('../quality/quality.repository');
  const lenhSql = `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.so_luong_release, ls.ngay_ke_hoach,
      cs.ma_chuyen, cs.ten_chuyen
    FROM lenh_san_xuat ls
    JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id AND lc.ma_loai = 'GIA_CONG'
    WHERE ls.trang_thai <> 'HUY' AND EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
      WHERE lsd.lenh_san_xuat_id = ls.id AND dv.phan_in_id = $1)`;
  const { rows: lenhs } = await query(lenhSql.replace(/\s+/g, ' '), [phanInId]);
  if (!lenhs.length) return null;
  const lenhIds = lenhs.map((l) => l.id);

  const [coCot, dkOqc, dkGiao] = await Promise.all([
    planningRepo.temCoCotDotVai(),
    dkTrang('CL_OQC', 'phieu', 't.phieu_san_xuat_id'),
    dkTrang('GH_TEM', 'phieu', 't.phieu_san_xuat_id'),
  ]);
  // Thiếu cột `tem.dot_vai_ve_id` (mig 095) ⇒ mọi tem coi là mồ côi (cùng cách `giaCongPhanInRows` lùi).
  const pinCot = coCot ? 'dv.phan_in_id' : 'NULL::uuid';
  const joinDv = coCot ? 'LEFT JOIN dot_vai_ve dv ON dv.id = t.dot_vai_ve_id' : '';
  const temSql = `SELECT t.id, t.ma_tem, t.trang_thai, t.so_luong, t.sl_kcs_dat, t.sl_kcs_huy, t.sl_oqc_dat,
      t.sl_da_giao, t.da_tich_giao, t.tg_tich_giao, t.created_date AS tg, nd.ho_ten AS nguoi,
      ndt.ho_ten AS nguoi_tich, ps.lenh_san_xuat_id AS lenh_id, ${pinCot} AS phan_in_id,
      GREATEST(${qaRepo.CON_OQC}, 0)::int AS con_oqc, GREATEST(${qaRepo.CON_GIAO}, 0)::int AS con_giao,
      (${dkOqc}) AS hien_oqc, (${dkGiao}) AS hien_giao
    FROM phieu_san_xuat ps
    JOIN tem t ON t.phieu_san_xuat_id = ps.id
    ${joinDv}
    LEFT JOIN nguoi_dung nd ON nd.id = t.created_by
    LEFT JOIN nguoi_dung ndt ON ndt.id = t.nguoi_tich_giao_id
    WHERE ps.lenh_san_xuat_id = ANY($1::uuid[])
    ORDER BY t.created_date`;
  const oqcSql = `SELECT o.id, o.tem_id, o.created_date AS tg, nd.ho_ten AS nguoi, o.so_luong_kiem, o.so_luong_dat,
      o.ket_qua, o.cho_giao, o.sl_qua_giao, o.ly_do_cho_giao
    FROM oqc o
    JOIN tem t ON t.id = o.tem_id
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    LEFT JOIN nguoi_dung nd ON nd.id = o.created_by
    WHERE ps.lenh_san_xuat_id = ANY($1::uuid[]) AND ${qaRepo.notCancelledQc('o', 'oqc')}
    ORDER BY o.created_date`;
  const giaoSql = `SELECT ght.tem_id, ght.so_luong_giao, gh.ma_phieu_giao, gh.trang_thai, gh.created_date AS tg,
      nd.ho_ten AS nguoi
    FROM giao_hang_tem ght
    JOIN giao_hang gh ON gh.id = ght.giao_hang_id AND gh.trang_thai <> 'HUY'
    JOIN tem t ON t.id = ght.tem_id
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    LEFT JOIN nguoi_dung nd ON nd.id = gh.created_by
    WHERE ps.lenh_san_xuat_id = ANY($1::uuid[])
    ORDER BY gh.created_date`;
  // Sự kiện mức lệnh (OQC trả về · trả lại nhà gia công) + hủy tem gia công (mức tem).
  const auditSql = `SELECT a.ten_bang, a.id_ban_ghi, a.hanh_dong, a.thoi_gian AS tg, a.gia_tri_moi, nd.ho_ten AS nguoi
    FROM audit_log a
    LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
    WHERE (a.ten_bang = 'lenh_san_xuat' AND a.id_ban_ghi = ANY($1::text[])
           AND a.hanh_dong IN ('OQC_TRA_VE_GIA_CONG', 'GIA_CONG_TRA_LAI'))
       OR (a.ten_bang = 'tem' AND a.hanh_dong = 'HUY_TEM_GIA_CONG' AND a.id_ban_ghi IN (
           SELECT t.id::text FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
            WHERE ps.lenh_san_xuat_id = ANY($2::uuid[])))
    ORDER BY a.thoi_gian`;

  const [pinRows, temR, oqcR, giaoR, auditR, traVe] = await Promise.all([
    planningRepo.giaCongPhanInRows(lenhIds),
    query(temSql.replace(/\s+/g, ' '), [lenhIds]),
    query(oqcSql.replace(/\s+/g, ' '), [lenhIds]),
    query(giaoSql.replace(/\s+/g, ' '), [lenhIds]),
    query(auditSql.replace(/\s+/g, ' '), [lenhIds.map(String), lenhIds]),
    qaRepo.activeReturnsMap('OQC_GIA_CONG', lenhIds),
  ]);
  return {
    lenhs, pinRows, tems: temR.rows, oqcs: oqcR.rows, giaos: giaoR.rows, audits: auditR.rows, traVe,
  };
}

// Tổng hợp SỐ LƯỢNG theo tem của 1 phần in (hợp nhất mọi tem của phần in) — từ chờ khô trở đi.
//  pcs_in    = tổng pcs đã in (tem không HUY)
//  sl_dat    = tổng đạt (KCS)
//  sl_sua    = tổng chuyển sửa (KCS: lỗi - hủy tại KCS)
//  sl_sua_dat= tổng sửa đạt (bảng sửa)
async function getPhanInTemSummary(phanInId) {
  const sql = `
    WITH t_pin AS (
      SELECT tm.id AS tem_id, tm.so_luong, tm.trang_thai
      FROM tem tm
      JOIN phieu_san_xuat ps ON ps.id = tm.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
      JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1
    )
    SELECT
      COALESCE(SUM(t.so_luong) FILTER (WHERE t.trang_thai <> 'HUY'), 0)::int AS pcs_in,
      COALESCE((SELECT SUM(k.so_luong_dat) FROM kcs k WHERE k.tem_id IN (SELECT tem_id FROM t_pin)), 0)::int AS sl_dat,
      COALESCE((SELECT SUM(GREATEST(k.so_luong_loi - COALESCE(k.so_luong_huy,0), 0)) FROM kcs k WHERE k.tem_id IN (SELECT tem_id FROM t_pin)), 0)::int AS sl_sua,
      COALESCE((SELECT SUM(s.so_luong_sua_dat) FROM sua s WHERE s.tem_id IN (SELECT tem_id FROM t_pin)), 0)::int AS sl_sua_dat,
      (SELECT count(*) FROM t_pin WHERE trang_thai <> 'HUY')::int AS so_tem
    FROM t_pin t`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [phanInId]);
  return rows[0] || { pcs_in: 0, sl_dat: 0, sl_sua: 0, sl_sua_dat: 0, so_tem: 0 };
}

// KCS theo TỪNG ĐỢT VẢI của 1 phần in (mỗi tem gắn đợt qua lenh_sx_dot_vai).
//  Trả về { dot: [{ma_dot_vai, sl_kiem, sl_dat, sl_hu, sl_sua, sl_huy, sl_du, sl_thieu, sl_sua_dat}], tong }.
//  sl_sua = quyết định sửa = hư − hủy (theo quy ước hiện có); tong chỉ có khi ≥2 đợt có KCS.
async function getPhanInKcsByDot(phanInId) {
  const sql = `
    WITH td AS (
      SELECT DISTINCT dv.id AS dot_vai_ve_id, t.id AS tem_id
      FROM dot_vai_ve dv
      JOIN lenh_sx_dot_vai lsd ON lsd.dot_vai_ve_id = dv.id
      JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
      JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ls.id
      JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
      WHERE dv.phan_in_id = $1
    ),
    ad AS (SELECT id AS dot_vai_ve_id, ma_dot_vai FROM dot_vai_ve WHERE phan_in_id = $1)
    SELECT ad.dot_vai_ve_id, ad.ma_dot_vai,
           COALESCE(k.sl_kiem,0)::int AS sl_kiem, COALESCE(k.sl_dat,0)::int AS sl_dat,
           COALESCE(k.sl_hu,0)::int AS sl_hu, COALESCE(k.sl_sua,0)::int AS sl_sua,
           COALESCE(k.sl_huy,0)::int AS sl_huy, COALESCE(k.sl_du,0)::int AS sl_du,
           COALESCE(k.sl_thieu,0)::int AS sl_thieu, COALESCE(s.sl_sua_dat,0)::int AS sl_sua_dat,
           COALESCE(s.sl_sua_huy,0)::int AS sl_sua_huy
    FROM ad
    LEFT JOIN LATERAL (
      SELECT SUM(kc.so_luong_kiem) AS sl_kiem, SUM(kc.so_luong_dat) AS sl_dat,
             SUM(kc.so_luong_loi) AS sl_hu,
             SUM(GREATEST(kc.so_luong_loi - COALESCE(kc.so_luong_huy,0), 0)) AS sl_sua,
             SUM(kc.so_luong_huy) AS sl_huy,
             SUM(GREATEST(kc.so_luong_chenh_lech, 0)) AS sl_du,
             SUM(GREATEST(-kc.so_luong_chenh_lech, 0)) AS sl_thieu
      FROM kcs kc WHERE kc.tem_id IN (SELECT tem_id FROM td WHERE td.dot_vai_ve_id = ad.dot_vai_ve_id)
    ) k ON true
    LEFT JOIN LATERAL (
      SELECT SUM(su.so_luong_sua_dat) AS sl_sua_dat, SUM(su.so_luong_sua_huy) AS sl_sua_huy
      FROM sua su WHERE su.tem_id IN (SELECT tem_id FROM td WHERE td.dot_vai_ve_id = ad.dot_vai_ve_id)
    ) s ON true
    ORDER BY ad.ma_dot_vai`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [phanInId]);
  const dot = rows.filter((r) => r.sl_kiem > 0 || r.sl_dat > 0 || r.sl_hu > 0 || r.sl_huy > 0);
  if (dot.length === 0) return { dot: [], tong: null };
  let tong = null;
  if (dot.length > 1) {
    const keys = ['sl_kiem', 'sl_dat', 'sl_hu', 'sl_sua', 'sl_huy', 'sl_du', 'sl_thieu', 'sl_sua_dat', 'sl_sua_huy'];
    tong = keys.reduce((acc, kk) => { acc[kk] = dot.reduce((s, r) => s + (r[kk] || 0), 0); return acc; }, {});
  }
  return { dot, tong };
}

// SL theo TRẠM (hợp nhất theo phần in) để hiện tại node hành trình:
//  sl_release (Release 1) · sl_in_xong (Sản xuất) · OQC: vào OQC = kcs_dat (đạt thẳng) + sua_dat (qua sửa),
//  oqc_qua_giao = CẢ LÔ đã qua OQC, cho_oqc = còn chờ OQC, mau_kiem/mau_dat = số BỐC MẪU (tham khảo).
// ⚠⚠ ĐỌC SỔ CÁI TEM (03/10/2026): bản cũ cộng `oqc.so_luong_dat` = số MẪU đạt (vd 95) và gọi là "OQC đạt" ⇒ người
//   dùng tưởng cả lô chỉ đạt 95 trong khi đã qua giao 937. OQC bốc mẫu: đạt / không đạt mà cho giao ⇒ CẢ LÔ qua giao.
//   kcs_dat / sua_dat lấy trên TEM GỐC (tem 17 con mang lại phần sửa đạt đã tách — cộng là đếm đôi).
async function getPhanInStagePcs(phanInId) {
  const qaRepo = require('../quality/quality.repository');
  const sql = `
    WITH lp AS (
      SELECT DISTINCT ls.id, ls.so_luong_release, ls.la_in_lai
      FROM lenh_san_xuat ls
      JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1
      WHERE ls.trang_thai <> 'HUY'
    ),
    tp AS (
      SELECT DISTINCT tm.id, tm.so_luong, tm.trang_thai, tm.tem_goc_id, tm.sl_kcs_dat, tm.sl_sua_dat, tm.sl_oqc_dat, tm.sl_sua_tach
      FROM tem tm
      JOIN phieu_san_xuat ps ON ps.id = tm.phieu_san_xuat_id
      JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
      JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
      JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id AND dv.phan_in_id = $1
    )
    SELECT
      COALESCE((SELECT SUM(so_luong_release) FROM lp WHERE la_in_lai IS NOT TRUE), 0)::int AS sl_release,
      COALESCE((SELECT SUM(so_luong) FROM tp WHERE trang_thai <> 'HUY'), 0)::int AS sl_in_xong,
      COALESCE((SELECT SUM(sl_kcs_dat) FROM tp WHERE trang_thai <> 'HUY' AND tem_goc_id IS NULL), 0)::int AS kcs_dat,
      COALESCE((SELECT SUM(sl_sua_dat) FROM tp WHERE trang_thai <> 'HUY' AND tem_goc_id IS NULL), 0)::int AS sua_dat,
      COALESCE((SELECT SUM(sl_oqc_dat) FROM tp WHERE trang_thai <> 'HUY'), 0)::int AS oqc_qua_giao,
      COALESCE((SELECT SUM(GREATEST(${qaRepo.CON_OQC}, 0)) FROM tp t WHERE t.trang_thai <> 'HUY'), 0)::int AS cho_oqc,
      COALESCE((SELECT SUM(o.so_luong_kiem) FROM oqc o WHERE o.tem_id IN (SELECT id FROM tp) AND ${qaRepo.notCancelledQc('o', 'oqc')}), 0)::int AS mau_kiem,
      COALESCE((SELECT SUM(o.so_luong_dat) FROM oqc o WHERE o.tem_id IN (SELECT id FROM tp) AND ${qaRepo.notCancelledQc('o', 'oqc')}), 0)::int AS mau_dat`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [phanInId]);
  return rows[0] || { sl_release: 0, sl_in_xong: 0, kcs_dat: 0, sua_dat: 0, oqc_qua_giao: 0, cho_oqc: 0, mau_kiem: 0, mau_dat: 0 };
}

// Thời gian chờ khô (phút) của phần in — best-effort (cần migration 038).
async function getDryMin(id) {
  try {
    const { rows } = await query('SELECT thoi_gian_cho_kho_phut AS phut FROM phan_in WHERE id=$1', [id]);
    return rows[0]?.phut ?? null;
  } catch (e) { return null; }
}

async function setDryMin(id, phut, actorId) {
  await query('UPDATE phan_in SET thoi_gian_cho_kho_phut=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1',
    [id, phut, actorId]);
  return true;
}

async function setLoiNhuan(id, loiNhuan, actorId) {
  const { rowCount } = await query(
    'UPDATE phan_in SET loi_nhuan = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
    [id, loiNhuan, actorId]
  );
  return rowCount > 0;
}

// Ghi lịch sử đặt lợi nhuận vào audit_log (forward-only).
async function logProfitChange(id, oldVal, newVal, actorId) {
  await query(
    `INSERT INTO audit_log
       (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phan_in', $1, 'SET_LOI_NHUAN', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`,
    [String(id), JSON.stringify({ loi_nhuan: oldVal ?? null }), JSON.stringify({ loi_nhuan: newVal ?? null }), actorId]
  );
}

async function profitHistoryByDate(date) {
  const { rows } = await query(
    `SELECT a.thoi_gian AS tg, nd.ho_ten AS nguoi, pin.ma_phan, mh.ma_hang,
            a.gia_tri_cu->>'loi_nhuan' AS cu, a.gia_tri_moi->>'loi_nhuan' AS moi
     FROM audit_log a
     JOIN phan_in pin ON pin.id = a.id_ban_ghi::uuid
     JOIN ma_hang mh ON mh.id = pin.ma_hang_id
     LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
     WHERE a.ten_bang = 'phan_in' AND a.hanh_dong = 'SET_LOI_NHUAN'
       AND (a.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date
     ORDER BY a.thoi_gian DESC`,
    [date]
  );
  return rows;
}

// ─── Hủy phần in (xóa mềm) ───────────────────────────────────────────────────
// Tìm phần in CÒN HOẠT ĐỘNG theo code phần / mã hàng / màu / khách (cho chọn nhiều rồi hủy).
// Kèm `giai_doan` = trạm hiện tại (dominant stage); `stage` (chip) để LỌC theo trạm đang ở.
async function searchPhanInForCancel(q, stage = '') {
  const stageCond = chipCondition(stage, 'pin.id'); // null nếu stage rỗng/'ALL'
  const sql = `
    SELECT pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           (${dominantStageScalar('pin.id')}) AS giai_doan,
           (SELECT min(d3.han_giao_hang) FROM dot_vai_ve d3 WHERE d3.phan_in_id=pin.id AND d3.trang_thai <> 'DA_HUY') AS han_giao_hang,
           (SELECT min(d4.created_date) FROM dot_vai_ve d4 WHERE d4.phan_in_id=pin.id AND d4.trang_thai <> 'DA_HUY') AS tg_len_mes,
           ${qcXacNhanPhanInSql('pin.id')} AS tg_xac_nhan,
           (SELECT count(*) FROM dot_vai_ve d WHERE d.phan_in_id=pin.id AND d.trang_thai <> 'DA_HUY')::int AS so_dot_vai,
           EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve d ON d.id=lsd.dot_vai_ve_id
                   JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id
                   WHERE d.phan_in_id=pin.id AND ls.trang_thai <> 'HUY') AS da_san_xuat
    FROM phan_in pin
    JOIN ma_hang mh ON mh.id=pin.ma_hang_id
    JOIN don_hang dh ON dh.id=mh.don_hang_id
    JOIN khach_hang kh ON kh.id=dh.khach_hang_id
    WHERE pin.dang_hoat_dong
      AND ($1='' OR pin.ma_phan ~* $1 OR mh.ma_hang ~* $1
           OR pin.mau_vai ~* $1 OR kh.ten_khach_hang ~* $1)
      ${stageCond ? `AND (${stageCond})` : ''}
    ORDER BY pin.ma_phan LIMIT 50`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [mauTim(q)]);
  return rows;
}

// Xóa mềm 1 phần in + toàn bộ liên quan: tem/phiếu/lệnh → HUY, đợt vải → DA_HUY, phần in → dang_hoat_dong=false.
// SNAPSHOT trạng thái TRƯỚC khi xóa (id + trạng thái cũ) → cho phép "Mở phần in" khôi phục CHÍNH XÁC (task 4).
async function softDeletePhanInTx(client, phanInId, actorId) {
  const pin = await client.query('SELECT ma_phan FROM phan_in WHERE id=$1 AND dang_hoat_dong', [phanInId]);
  if (!pin.rows.length) return null;
  const temSel = `SELECT t.id, t.trang_thai FROM tem t WHERE t.trang_thai <> 'HUY' AND t.phieu_san_xuat_id IN (
       SELECT ps.id FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id=ps.lenh_san_xuat_id
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id
       WHERE dv.phan_in_id=$1)`.replace(/\s+/g, ' ');
  const phieuSel = `SELECT ps.id, ps.trang_thai FROM phieu_san_xuat ps WHERE ps.trang_thai <> 'HUY' AND ps.lenh_san_xuat_id IN (
       SELECT ls.id FROM lenh_san_xuat ls JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id
       JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id WHERE dv.phan_in_id=$1)`.replace(/\s+/g, ' ');
  const lenhSel = `SELECT ls.id, ls.trang_thai FROM lenh_san_xuat ls WHERE ls.trang_thai <> 'HUY' AND ls.id IN (
       SELECT lsd.lenh_san_xuat_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id
       WHERE dv.phan_in_id=$1)`.replace(/\s+/g, ' ');
  const dvSel = "SELECT id, trang_thai FROM dot_vai_ve WHERE phan_in_id=$1 AND trang_thai <> 'DA_HUY'";
  // Chạy TUẦN TỰ (cùng 1 client transaction — không dùng Promise.all trên cùng client).
  const tems = await client.query(temSel, [phanInId]);
  const phieus = await client.query(phieuSel, [phanInId]);
  const lenhs = await client.query(lenhSel, [phanInId]);
  const dvs = await client.query(dvSel, [phanInId]);
  const snapshot = { tem: tems.rows, phieu: phieus.rows, lenh: lenhs.rows, dot_vai: dvs.rows };

  await client.query(`UPDATE tem SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE trang_thai <> 'HUY' AND phieu_san_xuat_id IN (
       SELECT ps.id FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id=ps.lenh_san_xuat_id
       JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id
       WHERE dv.phan_in_id=$1)`.replace(/\s+/g, ' '), [phanInId, actorId]);
  await client.query(`UPDATE phieu_san_xuat SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE trang_thai <> 'HUY' AND lenh_san_xuat_id IN (
       SELECT ls.id FROM lenh_san_xuat ls JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id=ls.id
       JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id WHERE dv.phan_in_id=$1)`.replace(/\s+/g, ' '), [phanInId, actorId]);
  await client.query(`UPDATE lenh_san_xuat SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP
     WHERE trang_thai <> 'HUY' AND id IN (
       SELECT lsd.lenh_san_xuat_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id
       WHERE dv.phan_in_id=$1)`.replace(/\s+/g, ' '), [phanInId, actorId]);
  await client.query("UPDATE dot_vai_ve SET trang_thai='DA_HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE phan_in_id=$1 AND trang_thai <> 'DA_HUY'", [phanInId, actorId]);
  await client.query('UPDATE phan_in SET dang_hoat_dong=false, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1', [phanInId, actorId]);
  return { ma_phan: pin.rows[0].ma_phan, snapshot };
}

async function logSoftDeletePhanIn(phanInId, maPhan, lyDo, actorId, snapshot = null) {
  await query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phan_in', $1, 'HUY_PHAN_IN', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
  [String(phanInId), JSON.stringify({ ma_phan: maPhan, ly_do: lyDo || null, snapshot }), actorId]);
}

// ─── Mở lại phần in (khôi phục xóa mềm) ──────────────────────────────────────
// Danh sách phần in ĐÃ XÓA MỀM (dang_hoat_dong=false) có bản ghi HUY_PHAN_IN — mới nhất mỗi phần in.
async function listDeletedPhanIn(q) {
  const sql = `
    SELECT DISTINCT ON (pin.id) pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           a.thoi_gian AS tg_huy, nd.ho_ten AS nguoi_huy, a.gia_tri_moi->>'ly_do' AS ly_do,
           (a.gia_tri_moi->'snapshot' IS NOT NULL) AS co_snapshot,
           (SELECT count(*) FROM dot_vai_ve d WHERE d.phan_in_id=pin.id)::int AS so_dot_vai
    FROM phan_in pin
    JOIN ma_hang mh ON mh.id=pin.ma_hang_id
    JOIN don_hang dh ON dh.id=mh.don_hang_id
    JOIN khach_hang kh ON kh.id=dh.khach_hang_id
    JOIN audit_log a ON a.ten_bang='phan_in' AND a.hanh_dong='HUY_PHAN_IN' AND a.id_ban_ghi=pin.id::text
    LEFT JOIN nguoi_dung nd ON nd.id=a.nguoi_thuc_hien_id
    WHERE pin.dang_hoat_dong=false
      AND ($1='' OR pin.ma_phan ~* $1 OR mh.ma_hang ~* $1
           OR pin.mau_vai ~* $1 OR kh.ten_khach_hang ~* $1)
    ORDER BY pin.id, a.thoi_gian DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [mauTim(q)]);
  return rows.sort((a, b) => new Date(b.tg_huy) - new Date(a.tg_huy)).slice(0, 100);
}

// Đọc snapshot xóa mềm mới nhất của phần in (từ audit HUY_PHAN_IN).
async function getDeleteSnapshot(phanInId) {
  const { rows } = await query(
    `SELECT gia_tri_moi->'snapshot' AS snapshot FROM audit_log
     WHERE ten_bang='phan_in' AND hanh_dong='HUY_PHAN_IN' AND id_ban_ghi=$1
     ORDER BY thoi_gian DESC LIMIT 1`, [String(phanInId)]);
  return rows[0]?.snapshot || null;
}

// Khôi phục phần in: đảo snapshot chính xác (nếu có), else best-effort (đợt vải DA_HUY→NHAN_VAI, phần in active).
async function restorePhanInTx(client, phanInId, snapshot, actorId) {
  const pin = await client.query('SELECT ma_phan FROM phan_in WHERE id=$1 AND dang_hoat_dong=false', [phanInId]);
  if (!pin.rows.length) return null;
  if (snapshot && (snapshot.tem || snapshot.lenh || snapshot.phieu || snapshot.dot_vai)) {
    const restore = async (table, rows) => {
      for (const r of (rows || [])) {
        await client.query(`UPDATE ${table} SET trang_thai=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1`,
          [r.id, r.trang_thai, actorId]);
      }
    };
    await restore('lenh_san_xuat', snapshot.lenh);
    await restore('phieu_san_xuat', snapshot.phieu);
    await restore('tem', snapshot.tem);
    await restore('dot_vai_ve', snapshot.dot_vai);
  } else {
    // Dữ liệu cũ (không snapshot): chỉ khôi phục đợt vải + phần in (lệnh/tem giữ HUY).
    await client.query("UPDATE dot_vai_ve SET trang_thai='NHAN_VAI', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE phan_in_id=$1 AND trang_thai='DA_HUY'", [phanInId, actorId]);
  }
  await client.query('UPDATE phan_in SET dang_hoat_dong=true, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1', [phanInId, actorId]);
  return pin.rows[0].ma_phan;
}

async function logRestorePhanIn(phanInId, maPhan, actorId) {
  await query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phan_in', $1, 'MO_PHAN_IN', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
  [String(phanInId), JSON.stringify({ ma_phan: maPhan }), actorId]);
}

// ─── Hủy / Mở ĐỢT VẢI (xóa mềm ở mức đợt, không đụng phần in) ────────────────
// ⚠ Vì sao cần tách khỏi "Hủy phần in": ERP hay đẩy lên đợt vải LỖI (vd đợt BỔ SUNG bị tính SL = 0 do
// luật delta lũy kế) — lúc đó chỉ cần bỏ ĐÚNG đợt đó, giữ nguyên phần in + các đợt còn lại. Hủy cả phần
// in là quá tay: kéo theo mọi đợt/lệnh/tem của nó.
// Đợt vải chỉ hủy được khi CHƯA release (không thuộc lệnh nào ≠ HUY) — đã release thì phải hủy lệnh trước.
async function searchDotVaiForCancel(q, stage = '') {
  const stageCond = chipCondition(stage, 'pin.id');
  const sql = `
    SELECT dv.id AS dot_vai_id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.ngay_vai_ve, dv.han_giao_hang,
           dv.created_date AS tg_len_mes, ldv.ten_loai AS loai_dot_vai,
           ${mocDotMucSql('dv', 'pin.id', 'QC_XAC_NHAN')} AS tg_xac_nhan,
           pin.id AS phan_in_id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang,
           (${dominantStageScalar('pin.id')}) AS giai_doan,
           (SELECT count(*) FROM dot_vai_ve d2 WHERE d2.phan_in_id=pin.id AND d2.trang_thai <> 'DA_HUY')::int AS so_dot_cua_phan_in,
           EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id
                    WHERE lsd.dot_vai_ve_id=dv.id AND ls.trang_thai <> 'HUY') AS da_release
    FROM dot_vai_ve dv
    JOIN phan_in pin ON pin.id=dv.phan_in_id
    JOIN ma_hang mh ON mh.id=pin.ma_hang_id
    JOIN don_hang dh ON dh.id=mh.don_hang_id
    JOIN khach_hang kh ON kh.id=dh.khach_hang_id
    LEFT JOIN loai_dot_vai ldv ON ldv.id=dv.loai_dot_vai_id
    WHERE pin.dang_hoat_dong AND dv.trang_thai NOT IN ('DA_HUY','DA_GOP')
      AND ($1='' OR pin.ma_phan ~* $1 OR dv.ma_dot_vai ~* $1
           OR mh.ma_hang ~* $1 OR pin.mau_vai ~* $1 OR kh.ten_khach_hang ~* $1)
      ${stageCond ? `AND (${stageCond})` : ''}
    ORDER BY pin.ma_phan, dv.created_date LIMIT 100`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [mauTim(q)]);
  return rows;
}

// Xóa mềm 1 đợt vải: đổi `trang_thai` → 'DA_HUY' VÀ dọn mọi thứ bám theo đợt đó. Trả `ok:false` kèm lý do
// nếu không tồn tại / đã hủy / ĐÃ RELEASE (đợt nằm trong lệnh ≠ HUY thì chặn — hủy lệnh trước, tránh làm
// sai SL release của lệnh đang chạy).
//
// ⚠⚠ VÌ SAO PHẢI DỌN (bổ sung 2026-08-07): trước đây chỉ đổi mỗi `trang_thai` ⇒ đợt đã hủy vẫn để lại rác
// TIẾP TỤC HIỆN/TÍNH trên các màn khác, vì không phải query nào cũng lọc `DA_HUY`. Đo trên prod: **225 dòng
// `ton_tram`** (đợt vẫn "đang ở trạm" ⇒ đồng hồ SLA chạy tiếp, vào bản đồ nghẽn/dashboard) · **44 dòng
// `gom_set_dot_vai` của set đang MỞ** (`listSets`/`getSetMembers` KHÔNG lọc `DA_HUY` ⇒ đợt đã hủy vẫn là
// thành viên set, còn bị đếm vào `so_dot_vai`/`so_chua_ready` nên set kẹt "Chờ Ready" vĩnh viễn) ·
// **39 dòng `qc_tra_ve` chưa xử lý** (badge "trả về" còn treo).
// Dọn ngay tại nguồn — trong CÙNG transaction — thay vì đi vá từng câu đọc (rất dễ sót thêm chỗ mới).
//
// Snapshot đủ để `restoreDotVaiTx` dựng lại nguyên trạng khi "Mở đợt vải".
// ⚠ `ke_hoach_tam` CỐ Ý GIỮ NGUYÊN: `listKeHoachTamRows` đã lọc `dv.trang_thai <> 'DA_HUY'` nên nó không
// hiện ở đâu cả, mà giữ lại thì mở đợt ra là kế hoạch của người lập còn nguyên (xóa đi phải nhập lại).
async function softDeleteDotVaiTx(client, dotVaiId, actorId) {
  // "Đã release" = còn dòng `lenh_sx_dot_vai` CÓ SL ở lệnh chưa hủy — dòng về 0 (đợt đã rút khỏi lệnh: Sửa kế hoạch đợt = 0 / Quản trị
  //   phần in "Rút đợt" / tách lệnh gộp — 02/12/2026) không tính.
  const { rows } = await client.query(
    `SELECT dv.id, dv.ma_dot_vai, dv.trang_thai, pin.ma_phan,
            EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id
                     WHERE lsd.dot_vai_ve_id=dv.id AND ls.trang_thai <> 'HUY' AND COALESCE(lsd.so_luong, 1) > 0) AS da_release
       FROM dot_vai_ve dv JOIN phan_in pin ON pin.id=dv.phan_in_id
      WHERE dv.id=$1`.replace(/\s+/g, ' '), [dotVaiId]);
  const dv = rows[0];
  if (!dv || dv.trang_thai === 'DA_HUY') return { ok: false, ly_do: 'Đợt vải không tồn tại hoặc đã hủy' };
  if (dv.da_release) return { ok: false, ma: dv.ma_dot_vai, ly_do: 'Đợt vải đã release — hủy lệnh sản xuất trước' };

  const donDep = await donDepDotVaiTx(client, dotVaiId, actorId);

  await client.query(
    "UPDATE dot_vai_ve SET trang_thai='DA_HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id=$1",
    [dotVaiId, actorId]
  );

  // ⚠⚠ HẾT ĐỢT VẢI SỐNG ⇒ PHẦN IN RA KHỎI DÒNG CHẢY LUÔN (chốt 04/09/2026).
  // Trước đây hủy đợt vải chỉ đổi `dot_vai_ve.trang_thai`, phần in vẫn `dang_hoat_dong=true` ⇒
  // `dominantStageScalar` không còn đợt nào để xét nên rơi vào `readyFallback` và phần in **nằm lại
  // màn READY vĩnh viễn** (không có vải, không có gì để làm) — kỹ thuật thấy hàng ma.
  // ⚠ Chỉ xóa mềm khi KHÔNG còn đợt vải nào ngoài đợt vừa hủy ở trạng thái sống; đợt `DA_GOP` không
  //   tính là sống (SL của nó đã dồn sang đợt khác — đợt nhận mới là đợt sống).
  // ⚠ An toàn: đợt ĐÃ RELEASE bị chặn hủy ngay từ guard trên ⇒ không thể xóa mềm phần in đang chạy.
  // ⚠⚠ 19/10/2026 (người dùng chốt): các đợt CÒN LẠI đều ĐÃ GIAO XONG (giai đoạn chậm nhất của phần in =
  //   `DA_GIAO`, cùng nghĩa chip "Đã giao" — `utils/stage.js dominantStageScalar`) ⇒ cũng ẩn: hủy đợt cuối chưa
  //   làm là phần in không còn việc gì. Phần in GIỮ NGUYÊN (chỉ `dang_hoat_dong=false`, cờ `phan_in_da_huy` ở
  //   audit) ⇒ "Mở đợt vải" bật lại, ERP gửi đợt mới thì `erpsync.moLaiPhanInCoDotMoi` bật lại.
  const conDot = await client.query(
    `SELECT pin.id, EXISTS (SELECT 1 FROM dot_vai_ve d2 WHERE d2.phan_in_id = pin.id
       AND d2.id <> $1 AND d2.trang_thai NOT IN ('DA_HUY','DA_GOP')) AS con_song,
       (${dominantStageScalar('pin.id')}) AS giai_doan
       FROM phan_in pin WHERE pin.id = (SELECT phan_in_id FROM dot_vai_ve WHERE id=$1)`.replace(/\s+/g, ' '),
    [dotVaiId]
  );
  const cd = conDot.rows[0] || {};
  let phanInDaHuy = false;
  let lyDoAn = null;
  if (!cd.con_song) lyDoAn = 'HET_DOT';
  else if (cd.giai_doan === 'DA_GIAO') lyDoAn = 'DA_GIAO_HET';
  if (lyDoAn) {
    const r = await client.query(
      `UPDATE phan_in SET dang_hoat_dong=false, updated_by=$2, updated_date=CURRENT_TIMESTAMP
        WHERE id = (SELECT phan_in_id FROM dot_vai_ve WHERE id=$1) AND dang_hoat_dong RETURNING id`.replace(/\s+/g, ' '),
      [dotVaiId, actorId]
    );
    phanInDaHuy = r.rowCount > 0;
  }

  return {
    ok: true, ma: dv.ma_dot_vai, ma_phan: dv.ma_phan, trang_thai_cu: dv.trang_thai,
    don_dep: donDep, phan_in_da_huy: phanInDaHuy, ly_do_an: phanInDaHuy ? lyDoAn : null,
  };
}

// Phần in đang bị ẩn vì "hết đợt vải sống" (audit AN_PHAN_IN_HET_DOT_VAI là thao tác ẩn/mở MỚI NHẤT của nó).
// Dùng alias `pin` của câu gọi. Không có comment SQL bên trong (các câu gọi gộp 1 dòng).
const PIN_AN_HET_DOT_SQL = `COALESCE((SELECT ap.hanh_dong = 'AN_PHAN_IN_HET_DOT_VAI' FROM audit_log ap
  WHERE ap.ten_bang='phan_in' AND ap.id_ban_ghi=pin.id::text
    AND ap.hanh_dong IN ('HUY_PHAN_IN','MO_PHAN_IN','AN_PHAN_IN_HET_DOT_VAI')
  ORDER BY ap.thoi_gian DESC LIMIT 1), false)`;

// Gỡ mọi "xác nhận / hiển thị" bám theo 1 đợt vải + trả SNAPSHOT để mở lại được.
// Quyền: `claude_agent_mes` CÓ DELETE trên ton_tram / gom_set_dot_vai; `qc_tra_ve` + `ket_qua_checkpoint`
// chỉ có UPDATE nên dùng cờ (đúng tinh thần xóa mềm). ⇒ KHÔNG cần migration.
async function donDepDotVaiTx(client, dotVaiId, actorId) {
  const tonTram = await client.query(
    'SELECT tram_id, so_luong, owner_id, tg_vao, ghi_chu FROM ton_tram WHERE dot_vai_ve_id=$1', [dotVaiId]);
  await client.query('DELETE FROM ton_tram WHERE dot_vai_ve_id=$1', [dotVaiId]);

  // Chỉ gỡ khỏi set ĐANG MỞ — set đã release/đóng là lịch sử, giữ nguyên.
  const gomSet = await client.query(
    `SELECT gsd.gom_set_id FROM gom_set_dot_vai gsd JOIN gom_set gs ON gs.id=gsd.gom_set_id AND gs.trang_thai='MO'
      WHERE gsd.dot_vai_ve_id=$1`.replace(/\s+/g, ' '), [dotVaiId]);
  if (gomSet.rows.length) {
    await client.query(
      `DELETE FROM gom_set_dot_vai WHERE dot_vai_ve_id=$1 AND gom_set_id = ANY($2::uuid[])`,
      [dotVaiId, gomSet.rows.map((r) => r.gom_set_id)]
    );
  }

  // Cờ QC trả về còn treo (badge trên màn READY/Test Run) → coi như đã xử lý.
  const qcTraVe = await client.query(
    "UPDATE qc_tra_ve SET da_xu_ly=true, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE dot_vai_ve_id=$1 AND da_xu_ly=false RETURNING id",
    [dotVaiId, actorId]
  );

  // Xác nhận checkpoint ghi Ở MỨC ĐỢT VẢI (READY ghi ở mức phần in nên thường rỗng — vẫn dọn cho chắc).
  const ketQua = await client.query(
    "UPDATE ket_qua_checkpoint SET trang_thai='HUY', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE dot_vai_ve_id=$1 AND trang_thai='DAT' RETURNING id",
    [dotVaiId, actorId]
  );

  return {
    ton_tram: tonTram.rows,
    gom_set: gomSet.rows.map((r) => r.gom_set_id),
    qc_tra_ve: qcTraVe.rows.map((r) => r.id),
    ket_qua_checkpoint: ketQua.rows.map((r) => r.id),
  };
}

async function logSoftDeleteDotVai(dotVaiId, info, lyDo, actorId) {
  await query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('dot_vai_ve', $1, 'HUY_DOT_VAI', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
  [String(dotVaiId), JSON.stringify({ ...info, ly_do: lyDo || null }), actorId]);
}

// Danh sách đợt vải ĐÃ hủy mềm (có audit HUY_DOT_VAI) — để "Mở đợt vải".
async function listDeletedDotVai(q) {
  const sql = `
    SELECT DISTINCT ON (dv.id) dv.id AS dot_vai_id, dv.ma_dot_vai, dv.so_luong_vai_ve, dv.ngay_vai_ve,
           ldv.ten_loai AS loai_dot_vai, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim,
           mh.ma_hang, dh.ma_don_hang, kh.ten_khach_hang, pin.dang_hoat_dong AS phan_in_con_hoat_dong,
           a.thoi_gian AS tg_huy, nd.ho_ten AS nguoi_huy, a.gia_tri_moi->>'ly_do' AS ly_do,
           COALESCE(a.gia_tri_moi->>'trang_thai_cu', 'NHAN_VAI') AS trang_thai_cu,
           (COALESCE((a.gia_tri_moi->>'phan_in_da_huy')::boolean, false) OR ${PIN_AN_HET_DOT_SQL}) AS pin_huy_theo_dot
    FROM dot_vai_ve dv
    JOIN phan_in pin ON pin.id=dv.phan_in_id
    JOIN ma_hang mh ON mh.id=pin.ma_hang_id
    JOIN don_hang dh ON dh.id=mh.don_hang_id
    JOIN khach_hang kh ON kh.id=dh.khach_hang_id
    LEFT JOIN loai_dot_vai ldv ON ldv.id=dv.loai_dot_vai_id
    JOIN audit_log a ON a.ten_bang='dot_vai_ve' AND a.hanh_dong='HUY_DOT_VAI' AND a.id_ban_ghi=dv.id::text
    LEFT JOIN nguoi_dung nd ON nd.id=a.nguoi_thuc_hien_id
    WHERE dv.trang_thai='DA_HUY'
      AND ($1='' OR pin.ma_phan ~* $1 OR dv.ma_dot_vai ~* $1
           OR mh.ma_hang ~* $1 OR pin.mau_vai ~* $1 OR kh.ten_khach_hang ~* $1)
    ORDER BY dv.id, a.thoi_gian DESC`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [mauTim(q)]);
  return rows.sort((a, b) => new Date(b.tg_huy) - new Date(a.tg_huy)).slice(0, 100);
}

// Mở lại đợt vải: trả về trạng thái TRƯỚC khi hủy (lấy từ audit; dữ liệu cũ → 'NHAN_VAI').
// ⚠ Chỉ mở được khi PHẦN IN còn hoạt động — phần in đang bị xóa mềm thì phải "Mở phần in" trước,
// nếu không đợt vải sẽ sống lại trong một phần in đã hủy (dữ liệu mồ côi).
async function restoreDotVaiTx(client, dotVaiId, actorId) {
  const { rows } = await client.query(
    `SELECT dv.id, dv.ma_dot_vai, dv.trang_thai, pin.ma_phan, pin.dang_hoat_dong,
            (SELECT a.gia_tri_moi FROM audit_log a
              WHERE a.ten_bang='dot_vai_ve' AND a.hanh_dong='HUY_DOT_VAI' AND a.id_ban_ghi=dv.id::text
              ORDER BY a.thoi_gian DESC LIMIT 1) AS huy_log,
            ${PIN_AN_HET_DOT_SQL} AS pin_an_het_dot
       FROM dot_vai_ve dv JOIN phan_in pin ON pin.id=dv.phan_in_id
      WHERE dv.id=$1`.replace(/\s+/g, ' '), [dotVaiId]);
  const dv = rows[0];
  if (!dv || dv.trang_thai !== 'DA_HUY') return { ok: false, ly_do: 'Đợt vải không ở trạng thái đã hủy' };
  const log = { ...(dv.huy_log || {}) };
  // Phần in bị script `an_phan_in_het_dot_vai.sql` (15/09/2026) ẩn vì hết đợt vải sống — cùng bản chất
  // "hệ thống tự ẩn", nên mở đợt vải cũng bật lại phần in.
  if (dv.pin_an_het_dot) log.phan_in_da_huy = true;
  // ⚠⚠ PHẦN IN BỊ XÓA MỀM **THEO CHÍNH LẦN HỦY ĐỢT NÀY** ⇒ mở đợt là bật lại phần in luôn, KHÔNG bắt
  //   người dùng chạy sang tab "Mở phần in" (họ đâu có hủy phần in bao giờ — hệ thống tự hủy vì hết vải).
  //   Phân biệt bằng cờ `phan_in_da_huy` trong audit: hủy PHẦN IN (tab riêng) không có cờ này nên vẫn
  //   bị chặn như cũ — mở đợt vải trong một phần in do người dùng cố ý hủy là sinh dữ liệu mồ côi.
  let phanInMoLai = false;
  if (!dv.dang_hoat_dong) {
    if (!log.phan_in_da_huy) {
      return { ok: false, ma: dv.ma_dot_vai, ly_do: `Phần in ${dv.ma_phan} đang bị hủy — mở phần in trước` };
    }
    const r = await client.query(
      `UPDATE phan_in SET dang_hoat_dong=true, updated_by=$2, updated_date=CURRENT_TIMESTAMP
        WHERE id = (SELECT phan_in_id FROM dot_vai_ve WHERE id=$1) AND NOT dang_hoat_dong RETURNING id`.replace(/\s+/g, ' '),
      [dotVaiId, actorId]
    );
    phanInMoLai = r.rowCount > 0;
  }
  const tt = log.trang_thai_cu || 'NHAN_VAI';
  await client.query(
    'UPDATE dot_vai_ve SET trang_thai=$2, updated_by=$3, updated_date=CURRENT_TIMESTAMP WHERE id=$1',
    [dotVaiId, tt, actorId]
  );
  // Dựng lại đúng những gì lúc hủy đã gỡ (snapshot trong audit). Dữ liệu hủy TRƯỚC bản này không có
  // `don_dep` → bỏ qua, đợt vẫn mở lại bình thường (chỉ là không tự vào lại trạm/gom set).
  const khoiPhuc = await khoiPhucDotVaiTx(client, dotVaiId, log.don_dep, actorId);
  return {
    ok: true, ma: dv.ma_dot_vai, ma_phan: dv.ma_phan, trang_thai: tt,
    khoi_phuc: khoiPhuc, phan_in_mo_lai: phanInMoLai,
  };
}

// Đảo lại `donDepDotVaiTx` theo snapshot. Mọi bước đều idempotent / bỏ qua khi không còn hợp lệ.
async function khoiPhucDotVaiTx(client, dotVaiId, donDep, actorId) {
  if (!donDep) return null;
  const kq = { ton_tram: 0, gom_set: 0, qc_tra_ve: 0, ket_qua_checkpoint: 0 };

  for (const t of donDep.ton_tram || []) {
    // Partial UNIQUE `ux_ton_tram_dot(dot_vai_ve_id)` ⇒ chỉ thêm khi chưa có dòng nào.
    const r = await client.query(
      `INSERT INTO ton_tram (dot_vai_ve_id, tram_id, so_luong, owner_id, tg_vao, ghi_chu, created_by)
       SELECT $1,$2,$3,$4,$5,$6,$7 WHERE NOT EXISTS (SELECT 1 FROM ton_tram WHERE dot_vai_ve_id=$1) RETURNING id`,
      [dotVaiId, t.tram_id, t.so_luong ?? null, t.owner_id ?? null, t.tg_vao ?? null, t.ghi_chu ?? null, actorId]
    );
    kq.ton_tram += r.rowCount;
  }

  for (const setId of donDep.gom_set || []) {
    // Chỉ trả về set VẪN CÒN MỞ — set đã release/đóng trong lúc đợt bị hủy thì thôi, không phá lịch sử.
    const r = await client.query(
      `INSERT INTO gom_set_dot_vai (gom_set_id, dot_vai_ve_id, created_by)
       SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM gom_set WHERE id=$1 AND trang_thai='MO')
         AND NOT EXISTS (SELECT 1 FROM gom_set_dot_vai WHERE gom_set_id=$1 AND dot_vai_ve_id=$2) RETURNING id`,
      [setId, dotVaiId, actorId]
    );
    kq.gom_set += r.rowCount;
  }

  const ids = donDep.qc_tra_ve || [];
  if (ids.length) {
    const r = await client.query(
      'UPDATE qc_tra_ve SET da_xu_ly=false, updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id = ANY($1::uuid[])',
      [ids, actorId]
    );
    kq.qc_tra_ve = r.rowCount;
  }
  const kqIds = donDep.ket_qua_checkpoint || [];
  if (kqIds.length) {
    const r = await client.query(
      "UPDATE ket_qua_checkpoint SET trang_thai='DAT', updated_by=$2, updated_date=CURRENT_TIMESTAMP WHERE id = ANY($1::uuid[])",
      [kqIds, actorId]
    );
    kq.ket_qua_checkpoint = r.rowCount;
  }
  return kq;
}

async function logRestoreDotVai(dotVaiId, info, actorId) {
  await query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('dot_vai_ve', $1, 'MO_DOT_VAI', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
  [String(dotVaiId), JSON.stringify(info), actorId]);
}

module.exports = { list, listVaiVe, dotSanXuatLedger, findById, listDotVai, getPhanInTimeline, giaCongHanhTrinhData, getPhanInTemSummary, getPhanInKcsByDot, getPhanInStagePcs, getDryMin, setDryMin, setLoiNhuan, logProfitChange, profitHistoryByDate,
  searchPhanInForCancel, softDeletePhanInTx, logSoftDeletePhanIn,
  listDeletedPhanIn, getDeleteSnapshot, restorePhanInTx, logRestorePhanIn,
  searchDotVaiForCancel, softDeleteDotVaiTx, logSoftDeleteDotVai,
  listDeletedDotVai, restoreDotVaiTx, logRestoreDotVai };

'use strict';

// ─── BÁO CÁO TỔNG FINISH (10/12/2026, mig 140 — trang đầu module Finish) ───────────────────────────────────────────────
// Tập phần in (theo mẫu "BẢNG THEO DÕI FINISH TỔNG"): TỒN CHƯA FINISH CHUYỂN TIẾP (phần in chưa finish có hạn finish ≤ ngày
//   cuối — không chặn ngày đầu) + phần in ĐÃ FINISH có ngày finish trong [tuNgay, denNgay]. Ứng viên đọc 1 lần bằng
//   `docFinish({ cheDo: 'BAO_CAO' })`. Finish / chưa finish = ĐÚNG luật 7 điều kiện (`utils/dieuKienFinish`), KHÔNG tính lại ở đây.
//   Hạn finish = ngày khách yêu cầu giao (ERP `due_date` ⇒ `dot_vai_ve.han_giao_hang`) SỚM NHẤT các đợt sống.
//   Hạn hoàn tất = ngày cuối kiểm xong + 2 ngày — CHỈ có khi đã đóng in (điều kiện 1 chạy hoàn tất) và kiểm hết (điều kiện 2);
//   ngày cuối kiểm xong = lượt KCS (không hủy) mới nhất trên TEM GỐC (tem con / tem sửa không đẩy hạn).
// Câu đọc phụ (1 lần cho cả tập) lấy số "kẹt ở trạm nào":
//   · TỔ đi theo ĐỢT / LỆNH (11/12/2026): đợt chưa có lệnh ⇒ 'C0'; lệnh đã chạy ⇒ tổ in ở phiếu (phiếu trống tổ ⇒ tổ của chuyền),
//     chưa chạy ⇒ tổ chuyền kế hoạch; tổ CTV gộp về tổ gốc (C1CTV ⇒ C1); chuyền gia công ⇒ 'GC'. 1 phần in có thể thuộc nhiều
//     tổ (`to_ds`), số trạm tách theo tổ (`theo_to`); FE đếm phần in ở MỌI tổ của nó, dòng Tổng đếm không trùng.
//   · Chưa Ready / Chưa Release 1 / Chưa Test Run / Chưa Release 2 = giai đoạn ĐỢT VẢI theo `dotStageCase` (lệnh của đợt chọn như
//     `stage.dotSource`), SL = SL vải đợt. Chỉ xét đợt chưa có lệnh hoặc lệnh còn ở RELEASE_1 (các giai đoạn khác không thuộc 4 cột).
//   · Tồn in = lệnh đã Release 2 mà chưa chạy hoàn tất (Chờ chạy · đang chạy · gia công chưa nhận): SL release − SL tem gốc đã in
//     (lệnh gộp nhiều phần in chia theo tỷ lệ SL release).
//   · Chờ khô = còn KCS của tem đang phơi (IN / DANG_PHOI); Chờ kiểm = còn KCS (`docFinish.con_kcs`) − chờ khô; Sửa / OQC = còn sửa /
//     còn OQC của `docFinish`; Chờ vào kho = SL qua OQC của tem chưa tích giao (GN tích).
//   · Chờ duyệt thiếu SL = đủ 6 điều kiện, chỉ thiếu SL đạt ≥ SLĐH (được "Chuyển finish") — SL = SLĐH − SL đạt.
//   · Chờ vải = SL nhận vải < SLĐH (SL = phần thiếu) · Thiếu dữ liệu = SLĐH trống / 0.
// Điều phối (Nguyên nhân / điểm vướng · Owner · Hạn xử lý) nhập ngay trên bảng chi tiết: lưu `audit_log` `ten_bang='finish_dieu_phoi'`,
//   `id_ban_ghi` = phần in, dòng MỚI NHẤT thắng (giữ cả lịch sử). Không bảng mới.
// Gửi 1 dòng (IPS), không `--` trong chuỗi SQL.

const { query } = require('../../config/db');
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const { nhoDoc, xoaNhom } = require('../../utils/cacheDoc');
const { dotStageCase, STAGE_LABEL } = require('../../utils/stage');
const { thuTuLenhDotSql } = require('../../utils/luongSanXuat');
const { ghiChuThieu } = require('../../utils/dieuKienFinish');
const { laNgay } = require('../../utils/khoangNgay');
const { docFinish, idsUngVien } = require('../quality/finishPhanIn');
const { boTruocOqc } = require('../../utils/oqc100'); // ẩn phần in có OQC trước mốc OQC 100% (01/12/2026)
const { PIN_CUA_TEM, LENH_DOT } = require('../quality/danhSachFinish');
const { conKcsSql, CON_OQC, notCancelledQc } = require('../quality/quality.repository');

const AUDIT_DIEU_PHOI = 'finish_dieu_phoi';
const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const so = (v) => (v == null || v === '' ? 0 : Number(v) || 0);

// 'YYYY-MM-DD' + n ngày (lịch) — tính theo UTC để không lệch múi giờ.
const SO_NGAY_HOAN_TAT = 2;
const congNgay = (iso, n) => {
  if (!iso) return null;
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

// Khóa tổ từ mã tổ in + loại chuyền: chuyền gia công ⇒ 'GC' · bỏ hậu tố CTV (gộp về tổ gốc) · trống ⇒ 'C0'.
const TO_SQL = (maTo, maLoai) => `(CASE WHEN upper(COALESCE(${maLoai}, '')) = 'GIA_CONG' THEN 'GC'
  ELSE COALESCE(NULLIF(regexp_replace(upper(btrim(COALESCE(${maTo}, ''))), 'CTV$', ''), ''), 'C0') END)`;

// Số "kẹt ở trạm nào" + tổ / chuyền / điều phối — 1 câu cho cả tập.
// TỔ ĐI THEO ĐỢT / LỆNH (11/12/2026, người dùng chốt): đợt chưa có lệnh (Ready · KH tạm · chờ Release 1) ⇒ C0; từ Release 1:
//   lệnh đã chạy ⇒ tổ của phiếu (chuyền thực tế; số trạm của lệnh theo phiếu MỚI NHẤT, của tem theo phiếu của tem), chưa chạy ⇒
//   tổ chuyền kế hoạch. 1 phần in có thể thuộc nhiều tổ (`to_ds`) — đếm ở mọi tổ đó; số trạm tách theo tổ (`theo_to`).
// ⚠ HIỆU NĂNG (12/12/2026, đo prod 15,8 s → xem `pm` / `dl`): Postgres đoán mọi CTE ~200 dòng (thật ~7.500) ⇒ chọn vòng lặp lồng.
//   KHÔNG viết LATERAL / JOIN lồng vào 1 CTE bên trong vòng lặp theo dòng (mỗi dòng quét lại cả CTE): tính 1 lần thành CTE riêng
//   (`pm` = phiếu mới nhất mỗi lệnh, `dl` = đợt đã chọn lệnh) rồi nối bằng khóa.
function sqlPhu() {
  const STAGE = dotStageCase('s');
  const CHUA_IN_XONG = "(lenh.trang_thai IN ('RELEASE_2','GIA_CONG') OR (lenh.trang_thai IN ('SAN_XUAT','HOAN_TAT') AND NOT ph.xong))";
  return `WITH ung AS MATERIALIZED (SELECT DISTINCT u AS phan_in_id FROM unnest($1::uuid[]) u),
    dot AS MATERIALIZED (SELECT dv.id, dv.phan_in_id, dv.tg_chuyen_ready, dv.created_date, COALESCE(dv.so_luong_vai_ve, 0) AS sl
      FROM dot_vai_ve dv WHERE dv.phan_in_id IN (SELECT phan_in_id FROM ung) AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')),
    lenh AS MATERIALIZED (SELECT dot.phan_in_id, ls.id, ls.trang_thai, ls.chuyen_id, ls.tg_kt_kh, ls.ngay_ke_hoach,
        sum(COALESCE(l.so_luong, 0)) AS sl_rel
      FROM dot JOIN lenh_sx_dot_vai l ON l.dot_vai_ve_id = dot.id JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
      GROUP BY dot.phan_in_id, ls.id),
    ph AS MATERIALIZED (SELECT x.id, a.xong, b.da_in, c.rel, d.tg_kiem FROM (SELECT DISTINCT id, trang_thai FROM lenh) x
      CROSS JOIN LATERAL (SELECT (x.trang_thai IN ('SAN_XUAT','HOAN_TAT') AND bool_or(p.trang_thai = 'HOAN_TAT') IS TRUE
          AND NOT COALESCE(bool_or(p.trang_thai = 'DANG_CHAY'), false)) AS xong FROM phieu_san_xuat p WHERE p.lenh_san_xuat_id = x.id) a
      CROSS JOIN LATERAL (SELECT COALESCE(sum(t.so_luong), 0) AS da_in FROM phieu_san_xuat p JOIN tem t ON t.phieu_san_xuat_id = p.id
          WHERE p.lenh_san_xuat_id = x.id AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY') b
      CROSS JOIN LATERAL (SELECT COALESCE(sum(l2.so_luong), 0) AS rel FROM lenh_sx_dot_vai l2 JOIN dot_vai_ve d2 ON d2.id = l2.dot_vai_ve_id
          WHERE l2.lenh_san_xuat_id = x.id AND d2.trang_thai NOT IN ('DA_GOP','DA_HUY')) c
      CROSS JOIN LATERAL (SELECT max(k.created_date) AS tg_kiem FROM phieu_san_xuat p JOIN tem t ON t.phieu_san_xuat_id = p.id
          JOIN kcs k ON k.tem_id = t.id WHERE p.lenh_san_xuat_id = x.id AND t.tem_goc_id IS NULL AND ${notCancelledQc('k', 'kcs')}) d),
    pq AS MATERIALIZED (SELECT ps.id, ${LENH_DOT} AS lenh_id, ps.tg_bd, cs.ma_chuyen, lc.ma_loai,
        ${TO_SQL('COALESCE(ti.ma_to, tc.ma_to)', 'lc.ma_loai')} AS to_k
      FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id LEFT JOIN to_in ti ON ti.id = ps.to_in_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, ls.chuyen_id) LEFT JOIN to_in tc ON tc.id = cs.to_in_id
      LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      WHERE ps.trang_thai <> 'HUY' AND ${LENH_DOT} IN (SELECT id FROM lenh) OFFSET 0),
    pm AS MATERIALIZED (SELECT DISTINCT ON (pq.lenh_id) pq.lenh_id, pq.to_k FROM pq ORDER BY pq.lenh_id, pq.tg_bd DESC NULLS LAST, pq.id),
    lto AS MATERIALIZED (SELECT x.id, COALESCE(pm.to_k, ${TO_SQL('tc.ma_to', 'lc.ma_loai')}) AS to_k
      FROM (SELECT DISTINCT id, chuyen_id FROM lenh) x LEFT JOIN pm ON pm.lenh_id = x.id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = x.chuyen_id LEFT JOIN to_in tc ON tc.id = cs.to_in_id
      LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id),
    lg AS (SELECT lenh.phan_in_id, max(ph.tg_kiem) AS tg_kiem FROM lenh JOIN ph ON ph.id = lenh.id GROUP BY lenh.phan_in_id),
    li AS (SELECT lenh.phan_in_id, lto.to_k, count(*)::int AS so_lenh_in,
        sum(GREATEST(0, lenh.sl_rel - ph.da_in * lenh.sl_rel / NULLIF(ph.rel, 0))) AS ton_in
      FROM lenh JOIN ph ON ph.id = lenh.id JOIN lto ON lto.id = lenh.id WHERE ${CHUA_IN_XONG} GROUP BY 1, 2),
    dl AS MATERIALIZED (SELECT dot.id, dot.phan_in_id, dot.tg_chuyen_ready, dot.created_date, dot.sl, lx.id AS lenh_id, lx.trang_thai AS lenh_tt
      FROM dot LEFT JOIN LATERAL (SELECT ls.id, ls.trang_thai FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
          WHERE lsd.dot_vai_ve_id = dot.id AND ls.trang_thai <> 'HUY' ORDER BY ${thuTuLenhDotSql('ls', 'dot.phan_in_id')} LIMIT 1) lx ON true
      WHERE lx.id IS NULL OR lx.trang_thai = 'RELEASE_1'),
    st AS (SELECT s.phan_in_id, s.sl, (${STAGE}) AS stage, COALESCE(lto.to_k, 'C0') AS to_k FROM dl s LEFT JOIN lto ON lto.id = s.lenh_id),
    sg AS (SELECT phan_in_id, to_k,
        sum(sl) FILTER (WHERE stage IN ('CHO_CHUYEN','READY_KT','READY_QA')) AS sl_ready,
        sum(sl) FILTER (WHERE stage = 'RELEASE_1') AS sl_r1,
        sum(sl) FILTER (WHERE stage IN ('TESTRUN_CNSP','TESTRUN_QA')) AS sl_test,
        sum(sl) FILTER (WHERE stage = 'RELEASE_2') AS sl_r2,
        bool_or(stage IN ('CHO_CHUYEN','READY_KT','READY_QA')) AS co_ready, bool_or(stage = 'RELEASE_1') AS co_r1,
        bool_or(stage IN ('TESTRUN_CNSP','TESTRUN_QA')) AS co_test, bool_or(stage = 'RELEASE_2') AS co_r2
      FROM st GROUP BY 1, 2),
    tk AS (SELECT z.phan_in_id, z.to_k, sum(z.kho) AS sl_kho, sum(z.vk) AS sl_vao_kho, sum(z.ck) AS con_kcs, sum(z.cs) AS con_sua,
        sum(z.co) AS con_oqc FROM (
        SELECT ${PIN_CUA_TEM} AS phan_in_id, COALESCE(pq.to_k, lt.to_k, 'C0') AS to_k,
          CASE WHEN t.trang_thai IN ('IN','DANG_PHOI') THEN GREATEST(${conKcsSql('t.')}, 0) ELSE 0 END AS kho,
          CASE WHEN NOT t.da_tich_giao THEN COALESCE(t.sl_oqc_dat, 0) ELSE 0 END AS vk,
          GREATEST(${conKcsSql('t.')}, 0) AS ck, GREATEST(t.sl_kcs_sua - t.sl_sua_dat - t.sl_sua_huy, 0) AS cs, GREATEST(${CON_OQC}, 0) AS co
        FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
        LEFT JOIN pq ON pq.id = ps.id LEFT JOIN lto lt ON lt.id = ${LENH_DOT}
        WHERE ${LENH_DOT} IN (SELECT id FROM lenh) AND t.trang_thai <> 'HUY'
          AND (t.trang_thai IN ('IN','DANG_PHOI') OR ${conKcsSql('t.')} > 0 OR t.sl_kcs_sua > t.sl_sua_dat + t.sl_sua_huy
            OR ${CON_OQC} > 0 OR (COALESCE(t.sl_oqc_dat, 0) > 0 AND NOT t.da_tich_giao)) OFFSET 0) z
      WHERE z.phan_in_id IN (SELECT phan_in_id FROM ung) GROUP BY 1, 2),
    mt AS (SELECT lenh.phan_in_id, lto.to_k FROM lenh JOIN lto ON lto.id = lenh.id
      UNION SELECT lenh.phan_in_id, pq.to_k FROM lenh JOIN pq ON pq.lenh_id = lenh.id
      UNION SELECT dot.phan_in_id, 'C0' FROM dot WHERE NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls
          ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY' WHERE l.dot_vai_ve_id = dot.id)
      UNION SELECT phan_in_id, to_k FROM st UNION SELECT phan_in_id, to_k FROM tk),
    tt AS (SELECT mt.phan_in_id, json_object_agg(mt.to_k, json_build_object(
        'sl_ready', COALESCE(sg.sl_ready, 0), 'sl_r1', COALESCE(sg.sl_r1, 0), 'sl_test', COALESCE(sg.sl_test, 0),
        'sl_r2', COALESCE(sg.sl_r2, 0), 'co_ready', COALESCE(sg.co_ready, false), 'co_r1', COALESCE(sg.co_r1, false),
        'co_test', COALESCE(sg.co_test, false), 'co_r2', COALESCE(sg.co_r2, false),
        'so_lenh_in', COALESCE(li.so_lenh_in, 0), 'ton_in', round(COALESCE(li.ton_in, 0)),
        'sl_kho', COALESCE(tk.sl_kho, 0), 'sl_vao_kho', COALESCE(tk.sl_vao_kho, 0), 'con_kcs', COALESCE(tk.con_kcs, 0),
        'con_sua', COALESCE(tk.con_sua, 0), 'con_oqc', COALESCE(tk.con_oqc, 0))) AS theo_to
      FROM mt LEFT JOIN sg ON sg.phan_in_id = mt.phan_in_id AND sg.to_k = mt.to_k
      LEFT JOIN li ON li.phan_in_id = mt.phan_in_id AND li.to_k = mt.to_k
      LEFT JOIN tk ON tk.phan_in_id = mt.phan_in_id AND tk.to_k = mt.to_k
      GROUP BY mt.phan_in_id),
    tp AS (SELECT DISTINCT ON (lenh.phan_in_id) lenh.phan_in_id, pq.ma_chuyen, pq.ma_loai
      FROM lenh JOIN pq ON pq.lenh_id = lenh.id ORDER BY lenh.phan_in_id, pq.tg_bd DESC NULLS LAST, pq.id),
    kh AS (SELECT DISTINCT ON (lenh.phan_in_id) lenh.phan_in_id, cs.ma_chuyen, lc.ma_loai
      FROM lenh JOIN chuyen_san_xuat cs ON cs.id = lenh.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      ORDER BY lenh.phan_in_id, lenh.ngay_ke_hoach DESC NULLS LAST, lenh.id),
    dp AS (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.gia_tri_moi, a.thoi_gian, nd.ho_ten
      FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
      WHERE a.ten_bang = '${AUDIT_DIEU_PHOI}' AND a.id_ban_ghi IN (SELECT phan_in_id::text FROM ung)
      ORDER BY a.id_ban_ghi, a.thoi_gian DESC, a.id DESC)
    SELECT ung.phan_in_id, pin.mau_in, tt.theo_to,
      COALESCE(tp.ma_chuyen, kh.ma_chuyen) AS ma_chuyen_khu, COALESCE(tp.ma_loai, kh.ma_loai) AS ma_loai_khu,
      to_char((lg.tg_kiem ${VN})::date, 'YYYY-MM-DD') AS ngay_kiem_cuoi,
      dp.gia_tri_moi AS dieu_phoi, dp.thoi_gian AS dieu_phoi_tg, dp.ho_ten AS dieu_phoi_nguoi
    FROM ung JOIN phan_in pin ON pin.id = ung.phan_in_id
    LEFT JOIN lg ON lg.phan_in_id = ung.phan_in_id LEFT JOIN tt ON tt.phan_in_id = ung.phan_in_id
    LEFT JOIN tp ON tp.phan_in_id = ung.phan_in_id LEFT JOIN kh ON kh.phan_in_id = ung.phan_in_id
    LEFT JOIN dp ON dp.id_ban_ghi = ung.phan_in_id::text`;
}

// Số trạm của 1 tổ (từ `theo_to` SQL). `conKcsTong` (tùy chọn) = còn KCS dùng để kẹp chờ khô.
const TRAM_TRONG = {
  sl_ready: 0, sl_r1: 0, sl_test: 0, sl_r2: 0, co_ready: false, co_r1: false, co_test: false, co_r2: false,
  so_lenh_in: 0, ton_in: 0, sl_kho: 0, sl_vao_kho: 0, con_kcs: 0, con_sua: 0, con_oqc: 0,
};
function tramCuaTo(v) {
  const x = { ...TRAM_TRONG, ...(v || {}) };
  const conKcs = so(x.con_kcs);
  const kho = Math.min(so(x.sl_kho), conKcs);
  return {
    co_ready: !!x.co_ready, sl_ready: so(x.sl_ready), co_r1: !!x.co_r1, sl_r1: so(x.sl_r1),
    co_test: !!x.co_test, sl_test: so(x.sl_test), co_r2: !!x.co_r2, sl_r2: so(x.sl_r2),
    co_in: so(x.so_lenh_in) > 0, ton_in: so(x.ton_in),
    sl_cho_kho: kho, sl_cho_kiem: Math.max(0, conKcs - kho),
    sl_sua: so(x.con_sua), sl_oqc: so(x.con_oqc), sl_vao_kho: so(x.sl_vao_kho),
  };
}
const THU_TU_TO = ['C0', 'C1', 'C2', 'C3'];
const hangTo = (x) => (x === 'GC' ? 999 : THU_TU_TO.includes(x) ? THU_TU_TO.indexOf(x) : 100);
const sapTo = (a, b) => hangTo(a) - hangTo(b) || String(a).localeCompare(String(b));

function dongBaoCao(f, p) {
  const sldh = so(f.so_luong_don_hang);
  const slnv = so(f.slnv);
  const slDat = so(f.sl_dat);
  const conKcs = so(f.con_kcs);
  // Số trạm THEO TỔ (từ SQL) + tổng cả phần in = cộng các tổ (mỗi đợt / lệnh / tem thuộc đúng 1 tổ); còn KCS / sửa / OQC cả
  //   phần in lấy của `docFinish` (đúng luật finish).
  const raw = p?.theo_to && Object.keys(p.theo_to).length ? p.theo_to : { C0: {} };
  const toDs = Object.keys(raw).sort(sapTo);
  const theoTo = Object.fromEntries(toDs.map((k) => [k, tramCuaTo(raw[k])]));
  const cong = (k) => toDs.reduce((s2, t) => s2 + so(raw[t]?.[k]), 0);
  const co = (k) => toDs.some((t) => !!raw[t]?.[k]);
  const kho = Math.min(cong('sl_kho'), conKcs);
  const chiThieuSl = !f.finish && f.thieu?.length === 1 && f.thieu[0] === 'SL' && sldh > 0;
  const dp = p?.dieu_phoi || null;
  // Đã đóng in + kiểm hết ⇒ có ngày cuối kiểm xong ⇒ hạn hoàn tất = + 2 ngày.
  const kiemXong = !!(f.dk?.CHAY && f.dk?.KIEM);
  const ngayKiemCuoi = kiemXong ? (p?.ngay_kiem_cuoi || null) : null;
  return {
    phan_in_id: f.phan_in_id,
    ten_khach_hang: f.ten_khach_hang, ma_don_hang: f.ma_don_hang, ma_hang: f.ma_hang, ma_phan: f.ma_phan,
    mau_vai: f.mau_vai, kich_vai: f.kich_vai, kich_phim: f.kich_phim, mau_in: p?.mau_in || null, barcode: f.barcode,
    to_ds: toDs, theo_to: theoTo,
    ma_chuyen: p?.ma_chuyen_khu || null, ma_loai_chuyen: p?.ma_loai_khu || null,
    han_finish: f.han_giao_hang || null,
    ngay_kiem_cuoi: ngayKiemCuoi,
    han_hoan_tat: congNgay(ngayKiemCuoi, SO_NGAY_HOAN_TAT),
    finish: !!f.finish, loai_finish: f.loai_finish, ngay_finish: f.ngay_finish,
    sldh, slnv, sl_dat: slDat,
    // SL giao qua kho = SL đạt đã GN tích tem giao · SL dư = phần vượt SLĐH.
    sl_giao_kho: slDat,
    sl_du: sldh > 0 ? Math.max(0, slDat - sldh) : 0,
    // Số phần tồn theo trạm (chỉ có nghĩa với phần in chưa finish — FE chỉ đếm dòng chưa finish).
    co_ready: co('co_ready'), sl_ready: cong('sl_ready'),
    co_r1: co('co_r1'), sl_r1: cong('sl_r1'),
    co_test: co('co_test'), sl_test: cong('sl_test'),
    co_r2: co('co_r2'), sl_r2: cong('sl_r2'),
    co_in: cong('so_lenh_in') > 0, ton_in: cong('ton_in'),
    sl_cho_kho: kho,
    sl_cho_kiem: Math.max(0, conKcs - kho),
    sl_sua: so(f.con_sua),
    sl_oqc: so(f.con_oqc),
    sl_vao_kho: cong('sl_vao_kho'),
    sl_thieu_sldh: sldh > 0 ? Math.max(0, sldh - slDat) : 0,
    cho_duyet_thieu: chiThieuSl,
    sl_cho_duyet_thieu: chiThieuSl ? Math.max(0, sldh - slDat) : 0,
    cho_vai: sldh > 0 && slnv < sldh,
    sl_cho_vai: sldh > 0 ? Math.max(0, sldh - slnv) : 0,
    thieu_du_lieu: sldh <= 0,
    thieu: f.thieu || [],
    ghi_chu_thieu: f.finish ? '' : ghiChuThieu(f, f),
    dieu_phoi: dp ? {
      nguyen_nhan: dp.nguyen_nhan || '', owner: dp.owner || '', han_xu_ly: dp.han_xu_ly || null,
      nguoi: p.dieu_phoi_nguoi || null, tg: p.dieu_phoi_tg || null,
    } : null,
  };
}

// Báo cáo NẶNG (~5.000 phần in) ⇒ giữ kết quả 90 s, KHÔNG xóa theo mỗi thao tác ghi ở xưởng (`cacheDoc` `boQuaPhienBan`);
//   lưu điều phối xóa ngay (`xoaNhom`). Dùng chung với Báo cáo tổng DONE.
const TTL_BAO_CAO = 90000;
const NHOM_CACHE = ['bao-cao-tong-finish', 'bao-cao-tong-done', 'bao-cao-tong-finish-lo', 'bao-cao-tong-done-lo'];
// 2 tập (11/12/2026, FE chọn xem): CỘNG DỒN = chưa finish có hạn finish ≤ ngày cuối (tồn chuyển tiếp) + đã finish có ngày
//   finish trong khoảng · THEO NGÀY CHỌN = hạn finish trong khoảng (đã / chưa finish theo tình trạng hiện tại).
//   Dùng chung Báo cáo điều phối (`dieuphoi/baoCaoDieuPhoi.js` — mục FINISH "mục tiêu hôm nay" = tập cộng dồn của ngày đó).
const tapFinish = (f, tu, den) => ({
  cong_don: f.finish ? (!!f.ngay_finish && f.ngay_finish >= tu && f.ngay_finish <= den) : (!!f.han_giao_hang && f.han_giao_hang <= den),
  trong_ky: !!f.han_giao_hang && f.han_giao_hang >= tu && f.han_giao_hang <= den,
});

function baoCaoTongFinish(tu, den) {
  return nhoDoc('bao-cao-tong-finish', { tu, den }, async () => {
    // Ứng viên `BAO_CAO` (đợt sống hạn ≤ ngày cuối + finish trong khoảng) đã chứa đủ cả 2 tập của `tapFinish`.
    const coCo = (f) => tapFinish(f, tu, den);
    const ds = (await boTruocOqc(await docFinish({ cheDo: 'BAO_CAO', tuNgay: tu, denNgay: den })))
      .map((f) => ({ f, c: coCo(f) })).filter((x) => x.c.cong_don || x.c.trong_ky);
    const items = await dongTuFinish(ds.map((x) => x.f), (f, i) => ds[i].c);
    return { tu_ngay: tu, den_ngay: den, items };
  }, TTL_BAO_CAO, { boQuaPhienBan: true });
}

// ─── TẢI DẦN THEO LƯỢT (17/12/2026, người dùng: "mới vào xoay lâu — lấy dữ liệu rồi hiện ra từ từ giống Theo dõi PO") ─────
// Tập ứng viên = DANH SÁCH MÃ phần in đã xếp (khách → đơn → code phần), chụp 1 lần (`stamp`) rồi chia lượt `coLo` phần in;
//   FE gọi lượt 0, 1, … kèm `stamp` ⇒ mọi lượt cắt trên CÙNG 1 danh sách (không trùng / sót khi tập đổi giữa chừng). Mỗi lượt =
//   đúng hàm dựng dòng của bản 1 lần (`dung(ids)`) trên phần in của lượt ⇒ cộng các lượt = kết quả bản 1 lần (FE tự gom số).
//   Danh sách mã + từng lượt giữ `TTL_BAO_CAO` (mở lại trang trong 90 s là có ngay); bản chụp theo `stamp` giữ 10 phút.
// Lượt ĐẦU nhỏ (hiện nhanh), các lượt sau lớn (mỗi lượt tốn ~0,9 s cố định — đo prod 17/12: 300 phần in 1,1 s · 1.500 phần in 1,9 s).
const LO_DAU = 400;
const LO_MAC_DINH = 2500;
const SONG_TAP = 10 * 60 * 1000;
const _tap = new Map(); // stamp → { ids, at }
function chupTap(ids) {
  const now = Date.now();
  [..._tap.entries()].forEach(([k, v]) => { if (now - v.at > SONG_TAP) _tap.delete(k); });
  const stamp = `${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  _tap.set(stamp, { ids, at: now });
  return stamp;
}
//   `ttl` / `boQuaPhienBan` (22/12/2026): danh sách làm việc (chưa DONE / chưa finish) truyền `boQuaPhienBan: false` + ttl ngắn ⇒
//   thao tác ghi (duyệt ngoại lệ, chuyển finish…) tải lại là thấy ngay; báo cáo giữ mặc định 90 s không xóa theo phiên bản.
async function theoLo({ nhom, tu, den, lo, coLo, stamp, docIds, dung, ttl = TTL_BAO_CAO, boQuaPhienBan = true }) {
  const tap = stamp && _tap.has(stamp) ? { stamp, ids: _tap.get(stamp).ids }
    : await nhoDoc(`${nhom}-tap`, { tu, den }, async () => { const ids = await docIds(); return { ids, stamp: chupTap(ids) }; },
      ttl, { boQuaPhienBan });
  const n = Math.min(Math.max(Number(coLo) || LO_MAC_DINH, 200), 5000);
  const dau = Math.min(LO_DAU, n);
  const soLo = tap.ids.length <= dau ? 1 : 1 + Math.ceil((tap.ids.length - dau) / n);
  const i = Math.min(Math.max(0, Number(lo) || 0), soLo - 1);
  const tuViTri = i === 0 ? 0 : dau + (i - 1) * n;
  const denViTri = i === 0 ? dau : tuViTri + n;
  const items = await nhoDoc(`${nhom}-lo`, { stamp: tap.stamp, i, n }, () => dung(tap.ids.slice(tuViTri, denViTri)),
    ttl, { boQuaPhienBan });
  return { tu_ngay: tu, den_ngay: den, items, lo: i, so_lo: soLo, stamp: tap.stamp, so_ung_vien: tap.ids.length };
}

// Báo cáo tổng finish theo lượt — cùng tập + cùng dòng với `baoCaoTongFinish`.
function baoCaoTongFinishLo(tu, den, { lo, coLo, stamp } = {}) {
  return theoLo({
    nhom: 'bao-cao-tong-finish', tu, den, lo, coLo, stamp,
    docIds: async () => boTruocOqc(await idsUngVien('BAO_CAO', tu, den)),
    dung: async (ids) => {
      if (!ids.length) return [];
      const ds = (await docFinish({ cheDo: 'IDS', ids })).map((f) => ({ f, c: tapFinish(f, tu, den) }))
        .filter((x) => x.c.cong_don || x.c.trong_ky);
      return dongTuFinish(ds.map((x) => x.f), (f, i) => ds[i].c);
    },
  });
}

const sapDong = (a, b) => String(a.ten_khach_hang || '').localeCompare(String(b.ten_khach_hang || ''), 'vi')
  || String(a.ma_don_hang || '').localeCompare(String(b.ma_don_hang || ''), 'vi')
  || String(a.ma_phan || '').localeCompare(String(b.ma_phan || ''), 'vi');

// Dòng báo cáo (tổ · chuyền · số trạm · hạn hoàn tất · điều phối finish) cho 1 tập dòng `docFinish` — DÙNG CHUNG với Báo cáo
//   tổng DONE (`delivery/baoCaoTongDone.js`, 11/12/2026). `them(f, i)` (tùy chọn) = trường gắn thêm vào dòng thứ i.
async function dongTuFinish(fs, them = () => ({})) {
  if (!fs.length) return [];
  const { rows: phu } = await query(sqlPhu().replace(/\s+/g, ' '), [fs.map((f) => f.phan_in_id)]);
  const theoId = new Map(phu.map((p) => [p.phan_in_id, p]));
  return fs.map((f, i) => ({ ...dongBaoCao(f, theoId.get(f.phan_in_id)), ...them(f, i) })).sort(sapDong);
}

// ─── ĐIỀU PHỐI (ghi) ────────────────────────────────────────────────────────────────────────────────────────────────
const chuoi = (v, max, ten) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new AppError(`${ten} tối đa ${max} ký tự`, { status: 422, errorCode: 'QUA_DAI' });
  return s;
};

// `o.audit` / `o.suKien` (10/12/2026): DÙNG CHUNG cho điều phối CHƯA DONE (`doneDelivery.AUDIT_DIEU_PHOI_DONE`) — cùng 3 ô,
//   cùng luật, khác `ten_bang` audit + sự kiện socket.
async function luuDieuPhoi(phanInId, body, actorId, o = {}) {
  const audit = o.audit || AUDIT_DIEU_PHOI;
  const nguyenNhan = chuoi(body?.nguyenNhan, 1000, 'Nguyên nhân / điểm vướng');
  const owner = chuoi(body?.owner, 200, 'Owner');
  const han = String(body?.hanXuLy ?? '').trim();
  if (han && !laNgay(han)) throw new AppError('Hạn xử lý không hợp lệ', { status: 422, errorCode: 'HAN_SAI' });
  const { rows } = await query('SELECT id, ma_phan FROM phan_in WHERE id = $1::uuid', [phanInId]);
  if (!rows.length) throw new AppError('Không tìm thấy phần in', { status: 404, errorCode: 'NOT_FOUND' });
  // Ô thứ 4 "Bằng chứng / ghi chú" (11/12/2026, Báo cáo tổng DONE): chỗ nhập không có ô này (Chưa DONE ở Giao hàng, chưa finish)
  //   KHÔNG gửi khóa ⇒ giữ ghi chú của lần lưu trước (dòng mới nhất thắng — không được xóa mất ghi chú người khác đã nhập).
  let ghiChu = '';
  if (body?.ghiChu !== undefined) ghiChu = chuoi(body.ghiChu, 1000, 'Bằng chứng / ghi chú');
  else {
    const { rows: c } = await query(`SELECT gia_tri_moi->>'ghi_chu' AS g FROM audit_log WHERE ten_bang = $1 AND id_ban_ghi = $2
      ORDER BY thoi_gian DESC, id DESC LIMIT 1`.replace(/\s+/g, ' '), [audit, String(phanInId)]);
    ghiChu = (c[0] && c[0].g) || '';
  }
  const giaTri = { nguyen_nhan: nguyenNhan, owner, han_xu_ly: han || null, ...(ghiChu ? { ghi_chu: ghiChu } : {}), ma_phan: rows[0].ma_phan };
  // ⚠ `clock_timestamp()`: dòng MỚI NHẤT theo `thoi_gian` thắng — 2 lần lưu liền nhau vẫn phân được thứ tự.
  await query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    VALUES ($1, $2, 'LUU', $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
  [audit, String(phanInId), JSON.stringify(giaTri), actorId]);
  NHOM_CACHE.forEach(xoaNhom);
  sockets.emit(o.suKien || 'finish:dieu-phoi', { phan_in_id: phanInId });
  return { phan_in_id: phanInId, ...giaTri };
}

async function lichSuDieuPhoi(phanInId, audit = AUDIT_DIEU_PHOI) {
  const { rows } = await query(`SELECT a.thoi_gian AS tg, a.gia_tri_moi->>'nguyen_nhan' AS nguyen_nhan, a.gia_tri_moi->>'owner' AS owner,
      a.gia_tri_moi->>'han_xu_ly' AS han_xu_ly, a.gia_tri_moi->>'ghi_chu' AS ghi_chu, nd.ho_ten AS nguoi
    FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
    WHERE a.ten_bang = $1 AND a.id_ban_ghi = $2 ORDER BY a.thoi_gian DESC, a.id DESC LIMIT 100`.replace(/\s+/g, ' '),
  [audit, String(phanInId)]);
  return rows;
}

// ─── ĐỢT VẢI CỦA 1 PHẦN IN (bấm phần in ở bảng chi tiết) ─────────────────────────────────────────────────────────────
// Mọi đợt (cả đợt gộp / hủy — xếp cuối) + giai đoạn hiện tại của đợt sống (`dotStageCase`, lệnh của đợt chọn như
//   `stage.dotSource`) + các lệnh của đợt (SL release của đợt, chuyền kế hoạch, phiếu MỚI NHẤT: tổ / chuyền thực tế / giờ chạy).
function sqlDotVai() {
  const lenhCot = (col) => `(SELECT ls.${col} FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
    WHERE lsd.dot_vai_ve_id = d.id AND ls.trang_thai <> 'HUY' ORDER BY ${thuTuLenhDotSql('ls', 'd.phan_in_id')} LIMIT 1)`;
  return `SELECT s.id, s.ma_dot_vai, s.barcode, s.trang_thai, ld.ma_loai, ld.ten_loai, s.so_luong_vai_ve,
      to_char(s.ngay_vai_ve, 'YYYY-MM-DD') AS ngay_vai_ve, to_char(s.han_giao_hang, 'YYYY-MM-DD') AS han_giao_hang,
      CASE WHEN s.trang_thai IN ('DA_GOP','DA_HUY') OR s.tg_chuyen_ready IS NULL THEN NULL ELSE (${dotStageCase('s')}) END AS stage,
      COALESCE((SELECT json_agg(json_build_object('ma_lenh', ls.ma_lenh_san_xuat, 'trang_thai', ls.trang_thai, 'giai_doan', ls.giai_doan,
          'sl_release', l.so_luong, 'chuyen_kh', ck.ma_chuyen, 'ngay_kh', to_char(ls.ngay_ke_hoach, 'YYYY-MM-DD'),
          'phieu_tt', pp.trang_thai, 'tg_bd', pp.tg_bd, 'tg_kt', pp.tg_kt, 'to_in', pp.ma_to, 'chuyen_tt', pp.ma_chuyen,
          'da_in', (SELECT COALESCE(sum(t.so_luong), 0) FROM phieu_san_xuat p2 JOIN tem t ON t.phieu_san_xuat_id = p2.id
            WHERE p2.lenh_san_xuat_id = ls.id AND t.tem_goc_id IS NULL AND t.trang_thai <> 'HUY'))
          ORDER BY ls.created_date)
        FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
        LEFT JOIN chuyen_san_xuat ck ON ck.id = ls.chuyen_id
        LEFT JOIN LATERAL (SELECT p.trang_thai, p.tg_bd, p.tg_kt, COALESCE(ti.ma_to, tc.ma_to) AS ma_to, cs.ma_chuyen
            FROM phieu_san_xuat p LEFT JOIN to_in ti ON ti.id = p.to_in_id
            LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(p.chuyen_id, ls.chuyen_id) LEFT JOIN to_in tc ON tc.id = cs.to_in_id
           WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai <> 'HUY' ORDER BY p.tg_bd DESC NULLS LAST LIMIT 1) pp ON true
       WHERE l.dot_vai_ve_id = s.id), '[]') AS lenh
    FROM (SELECT d.*, ${lenhCot('id')} AS lenh_id, ${lenhCot('trang_thai')} AS lenh_tt FROM dot_vai_ve d WHERE d.phan_in_id = $1::uuid) s
    LEFT JOIN loai_dot_vai ld ON ld.id = s.loai_dot_vai_id
    ORDER BY (s.trang_thai IN ('DA_GOP','DA_HUY')), s.ngay_vai_ve NULLS LAST, s.ma_dot_vai`;
}

async function dotVaiPhanIn(phanInId) {
  const { rows } = await query(sqlDotVai().replace(/\s+/g, ' '), [phanInId]);
  return rows.map((r) => ({ ...r, ten_giai_doan: r.stage ? (STAGE_LABEL[r.stage] || r.stage) : null }));
}

module.exports = { baoCaoTongFinish, baoCaoTongFinishLo, theoLo, tapFinish, dongTuFinish, TTL_BAO_CAO, luuDieuPhoi, lichSuDieuPhoi, dotVaiPhanIn, AUDIT_DIEU_PHOI };

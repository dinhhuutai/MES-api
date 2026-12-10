'use strict';

// ─── BÁO CÁO TỔNG FINISH (10/12/2026, mig 140 — trang đầu module Finish) ───────────────────────────────────────────────
// Tập phần in = phần in còn hoạt động có ÍT NHẤT 1 đợt vải sống (≠ DA_GOP/DA_HUY) HẠN GIAO trong [tuNgay, denNgay] (gương khối
//   MỤC TIÊU của Danh sách finish). Finish / chưa finish = ĐÚNG luật 7 điều kiện (`finishPhanIn.docFinish` → `utils/dieuKienFinish`),
//   KHÔNG tính lại ở đây. Hạn finish = hạn giao SỚM NHẤT các đợt sống (cùng cột "Thời gian giao hàng" của Danh sách finish).
// Câu đọc phụ (1 lần cho cả tập) lấy số "kẹt ở trạm nào":
//   · TỔ = tổ in ghi ở phiếu sản xuất MỚI NHẤT (giờ bắt đầu) của các lệnh sống; phiếu trống tổ ⇒ tổ của chuyền; tổ CTV gộp về tổ
//     gốc (C1CTV ⇒ C1); chuyền gia công ⇒ 'GC'; chưa có phiếu nào (chưa chạy) ⇒ 'C0'.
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
const { nhoDoc } = require('../../utils/cacheDoc');
const { dotStageCase } = require('../../utils/stage');
const { ghiChuThieu } = require('../../utils/dieuKienFinish');
const { laNgay } = require('../../utils/khoangNgay');
const { docFinish } = require('../quality/finishPhanIn');
const { PIN_CUA_TEM, LENH_DOT } = require('../quality/danhSachFinish');
const { conKcsSql, notCancelledQc } = require('../quality/quality.repository');

const AUDIT_DIEU_PHOI = 'finish_dieu_phoi';
const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const so = (v) => (v == null || v === '' ? 0 : Number(v) || 0);

// Tổ in chuẩn: bỏ hậu tố CTV (tổ cộng tác viên tính vào tổ gốc).
const chuanTo = (ma) => String(ma || '').trim().toUpperCase().replace(/CTV$/, '');

async function docTapPhanIn(tu, den) {
  const { rows } = await query(`SELECT DISTINCT v.phan_in_id FROM dot_vai_ve v JOIN phan_in p ON p.id = v.phan_in_id AND p.dang_hoat_dong
    WHERE v.trang_thai NOT IN ('DA_GOP','DA_HUY') AND v.han_giao_hang BETWEEN $1::date AND $2::date`.replace(/\s+/g, ' '), [tu, den]);
  return rows.map((r) => r.phan_in_id);
}

// Số "kẹt ở trạm nào" + tổ / chuyền / điều phối — 1 câu cho cả tập.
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
          JOIN kcs k ON k.tem_id = t.id WHERE p.lenh_san_xuat_id = x.id AND ${notCancelledQc('k', 'kcs')}) d),
    lg AS (SELECT lenh.phan_in_id,
        max(COALESCE((lenh.tg_kt_kh ${VN})::date, lenh.ngay_ke_hoach)) AS han_ht, max(ph.tg_kiem) AS tg_kiem,
        count(*) FILTER (WHERE ${CHUA_IN_XONG})::int AS so_lenh_in,
        sum(CASE WHEN ${CHUA_IN_XONG} THEN GREATEST(0, lenh.sl_rel - ph.da_in * lenh.sl_rel / NULLIF(ph.rel, 0)) ELSE 0 END) AS ton_in
      FROM lenh JOIN ph ON ph.id = lenh.id GROUP BY lenh.phan_in_id),
    st AS (SELECT s.phan_in_id, s.sl, (${STAGE}) AS stage FROM (
        SELECT dot.id, dot.phan_in_id, dot.tg_chuyen_ready, dot.created_date, dot.sl, lx.id AS lenh_id, lx.trang_thai AS lenh_tt
          FROM dot LEFT JOIN LATERAL (SELECT ls.id, ls.trang_thai FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
              WHERE lsd.dot_vai_ve_id = dot.id AND ls.trang_thai <> 'HUY' ORDER BY ls.la_cong_doan_dau, ls.created_date DESC LIMIT 1) lx ON true
         WHERE lx.id IS NULL OR lx.trang_thai = 'RELEASE_1') s),
    sg AS (SELECT phan_in_id,
        sum(sl) FILTER (WHERE stage IN ('CHO_CHUYEN','READY_KT','READY_QA')) AS sl_ready,
        sum(sl) FILTER (WHERE stage = 'RELEASE_1') AS sl_r1,
        sum(sl) FILTER (WHERE stage IN ('TESTRUN_CNSP','TESTRUN_QA')) AS sl_test,
        sum(sl) FILTER (WHERE stage = 'RELEASE_2') AS sl_r2,
        bool_or(stage IN ('CHO_CHUYEN','READY_KT','READY_QA')) AS co_ready, bool_or(stage = 'RELEASE_1') AS co_r1,
        bool_or(stage IN ('TESTRUN_CNSP','TESTRUN_QA')) AS co_test, bool_or(stage = 'RELEASE_2') AS co_r2
      FROM st GROUP BY phan_in_id),
    tk AS (SELECT z.phan_in_id, sum(z.kho) AS sl_kho, sum(z.vk) AS sl_vao_kho FROM (
        SELECT ${PIN_CUA_TEM} AS phan_in_id,
          CASE WHEN t.trang_thai IN ('IN','DANG_PHOI') THEN GREATEST(${conKcsSql('t.')}, 0) ELSE 0 END AS kho,
          CASE WHEN NOT t.da_tich_giao THEN COALESCE(t.sl_oqc_dat, 0) ELSE 0 END AS vk
        FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
        WHERE ${LENH_DOT} IN (SELECT id FROM lenh) AND t.trang_thai <> 'HUY'
          AND (t.trang_thai IN ('IN','DANG_PHOI') OR (COALESCE(t.sl_oqc_dat, 0) > 0 AND NOT t.da_tich_giao)) OFFSET 0) z
      WHERE z.phan_in_id IN (SELECT phan_in_id FROM ung) GROUP BY z.phan_in_id),
    tp AS (SELECT DISTINCT ON (lenh.phan_in_id) lenh.phan_in_id, COALESCE(ti.ma_to, tc.ma_to) AS ma_to, cs.ma_chuyen, lc.ma_loai
      FROM lenh JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lenh.id LEFT JOIN to_in ti ON ti.id = ps.to_in_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = COALESCE(ps.chuyen_id, lenh.chuyen_id) LEFT JOIN to_in tc ON tc.id = cs.to_in_id
      LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      ORDER BY lenh.phan_in_id, ps.tg_bd DESC NULLS LAST),
    kh AS (SELECT DISTINCT ON (lenh.phan_in_id) lenh.phan_in_id, cs.ma_chuyen, lc.ma_loai
      FROM lenh JOIN chuyen_san_xuat cs ON cs.id = lenh.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
      ORDER BY lenh.phan_in_id, lenh.ngay_ke_hoach DESC NULLS LAST),
    dp AS (SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.gia_tri_moi, a.thoi_gian, nd.ho_ten
      FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
      WHERE a.ten_bang = '${AUDIT_DIEU_PHOI}' AND a.id_ban_ghi IN (SELECT phan_in_id::text FROM ung)
      ORDER BY a.id_ban_ghi, a.thoi_gian DESC, a.id DESC)
    SELECT ung.phan_in_id, pin.mau_in, tp.ma_to, (tp.phan_in_id IS NOT NULL) AS da_chay,
      COALESCE(tp.ma_chuyen, kh.ma_chuyen) AS ma_chuyen_khu, COALESCE(tp.ma_loai, kh.ma_loai) AS ma_loai_khu,
      to_char(lg.han_ht, 'YYYY-MM-DD') AS han_hoan_tat, to_char((lg.tg_kiem ${VN})::date, 'YYYY-MM-DD') AS ngay_kiem_cuoi,
      COALESCE(lg.so_lenh_in, 0) AS so_lenh_in, round(COALESCE(lg.ton_in, 0))::int AS ton_in,
      COALESCE(sg.sl_ready, 0)::int AS sl_ready, COALESCE(sg.sl_r1, 0)::int AS sl_r1, COALESCE(sg.sl_test, 0)::int AS sl_test,
      COALESCE(sg.sl_r2, 0)::int AS sl_r2, COALESCE(sg.co_ready, false) AS co_ready, COALESCE(sg.co_r1, false) AS co_r1,
      COALESCE(sg.co_test, false) AS co_test, COALESCE(sg.co_r2, false) AS co_r2,
      COALESCE(tk.sl_kho, 0)::int AS sl_kho, COALESCE(tk.sl_vao_kho, 0)::int AS sl_vao_kho,
      dp.gia_tri_moi AS dieu_phoi, dp.thoi_gian AS dieu_phoi_tg, dp.ho_ten AS dieu_phoi_nguoi
    FROM ung JOIN phan_in pin ON pin.id = ung.phan_in_id
    LEFT JOIN lg ON lg.phan_in_id = ung.phan_in_id LEFT JOIN sg ON sg.phan_in_id = ung.phan_in_id
    LEFT JOIN tk ON tk.phan_in_id = ung.phan_in_id LEFT JOIN tp ON tp.phan_in_id = ung.phan_in_id
    LEFT JOIN kh ON kh.phan_in_id = ung.phan_in_id LEFT JOIN dp ON dp.id_ban_ghi = ung.phan_in_id::text`;
}

// Tổ của 1 phần in: chuyền (thực tế, chưa chạy thì kế hoạch) gia công ⇒ GC · chưa chạy ⇒ C0 · còn lại tổ in (bỏ CTV).
function toCua(p) {
  if (String(p.ma_loai_khu || '').toUpperCase() === 'GIA_CONG') return 'GC';
  if (!p.da_chay) return 'C0';
  return chuanTo(p.ma_to) || 'C0';
}

function dongBaoCao(f, p) {
  const sldh = so(f.so_luong_don_hang);
  const slnv = so(f.slnv);
  const slDat = so(f.sl_dat);
  const conKcs = so(f.con_kcs);
  const kho = Math.min(so(p?.sl_kho), conKcs);
  const chiThieuSl = !f.finish && f.thieu?.length === 1 && f.thieu[0] === 'SL' && sldh > 0;
  const dp = p?.dieu_phoi || null;
  return {
    phan_in_id: f.phan_in_id,
    ten_khach_hang: f.ten_khach_hang, ma_don_hang: f.ma_don_hang, ma_hang: f.ma_hang, ma_phan: f.ma_phan,
    mau_vai: f.mau_vai, kich_vai: f.kich_vai, kich_phim: f.kich_phim, mau_in: p?.mau_in || null, barcode: f.barcode,
    to: p ? toCua(p) : 'C0',
    ma_chuyen: p?.ma_chuyen_khu || null, ma_loai_chuyen: p?.ma_loai_khu || null,
    han_finish: f.han_giao_hang || null,
    ngay_kiem_cuoi: p?.ngay_kiem_cuoi || null,
    han_hoan_tat: p?.han_hoan_tat || null,
    finish: !!f.finish, loai_finish: f.loai_finish, ngay_finish: f.ngay_finish,
    sldh, slnv, sl_dat: slDat,
    // Số phần tồn theo trạm (chỉ có nghĩa với phần in chưa finish — FE chỉ đếm dòng chưa finish).
    co_ready: !!p?.co_ready, sl_ready: so(p?.sl_ready),
    co_r1: !!p?.co_r1, sl_r1: so(p?.sl_r1),
    co_test: !!p?.co_test, sl_test: so(p?.sl_test),
    co_r2: !!p?.co_r2, sl_r2: so(p?.sl_r2),
    co_in: so(p?.so_lenh_in) > 0, ton_in: so(p?.ton_in),
    sl_cho_kho: kho,
    sl_cho_kiem: Math.max(0, conKcs - kho),
    sl_sua: so(f.con_sua),
    sl_oqc: so(f.con_oqc),
    sl_vao_kho: so(p?.sl_vao_kho),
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

function baoCaoTongFinish(tu, den) {
  return nhoDoc('bao-cao-tong-finish', { tu, den }, async () => {
    const ids = await docTapPhanIn(tu, den);
    if (!ids.length) return { tu_ngay: tu, den_ngay: den, items: [] };
    const [ds, { rows: phu }] = await Promise.all([
      docFinish({ cheDo: 'IDS', ids }),
      query(sqlPhu().replace(/\s+/g, ' '), [ids]),
    ]);
    const theoId = new Map(phu.map((p) => [p.phan_in_id, p]));
    const items = ds.map((f) => dongBaoCao(f, theoId.get(f.phan_in_id)));
    items.sort((a, b) => String(a.ten_khach_hang || '').localeCompare(String(b.ten_khach_hang || ''), 'vi')
      || String(a.ma_don_hang || '').localeCompare(String(b.ma_don_hang || ''), 'vi')
      || String(a.ma_phan || '').localeCompare(String(b.ma_phan || ''), 'vi'));
    return { tu_ngay: tu, den_ngay: den, items };
  }, 30000);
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
  const giaTri = { nguyen_nhan: nguyenNhan, owner, han_xu_ly: han || null, ma_phan: rows[0].ma_phan };
  // ⚠ `clock_timestamp()`: dòng MỚI NHẤT theo `thoi_gian` thắng — 2 lần lưu liền nhau vẫn phân được thứ tự.
  await query(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    VALUES ($1, $2, 'LUU', $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
  [audit, String(phanInId), JSON.stringify(giaTri), actorId]);
  sockets.emit(o.suKien || 'finish:dieu-phoi', { phan_in_id: phanInId });
  return { phan_in_id: phanInId, ...giaTri };
}

async function lichSuDieuPhoi(phanInId, audit = AUDIT_DIEU_PHOI) {
  const { rows } = await query(`SELECT a.thoi_gian AS tg, a.gia_tri_moi->>'nguyen_nhan' AS nguyen_nhan, a.gia_tri_moi->>'owner' AS owner,
      a.gia_tri_moi->>'han_xu_ly' AS han_xu_ly, nd.ho_ten AS nguoi
    FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
    WHERE a.ten_bang = $1 AND a.id_ban_ghi = $2 ORDER BY a.thoi_gian DESC, a.id DESC LIMIT 100`.replace(/\s+/g, ' '),
  [audit, String(phanInId)]);
  return rows;
}

module.exports = { baoCaoTongFinish, luuDieuPhoi, lichSuDieuPhoi, AUDIT_DIEU_PHOI };

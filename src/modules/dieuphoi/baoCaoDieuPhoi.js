'use strict';

// ─── BÁO CÁO ĐIỀU PHỐI NHÀ MÁY (OPEN – READY – RELEASE) — 16/12/2026, module Kế hoạch (`/ke-hoach/bao-cao-dieu-phoi`) ──
// Khuôn tờ "PKH-OPEN_READY_RELEASE_REPORT — BÁO CÁO ĐIỀU PHỐI" của Phòng Kế hoạch. Luật chi tiết: docs/luat/06-4-ke-hoach.md.
//   · Báo cáo có 2 loại số:
//     (1) TỒN TẠI NHÀ MÁY (Snapshot + 2.1 OPEN + 2.2 READY): vải đã về (đợt sống đã lên READY) còn nằm trong nhà máy, của
//         phần in CHƯA DONE (`doneDelivery.danhGiaDone`). Đợt chia 3 (theo `dotStageCase`, đợt chưa có lệnh hoặc lệnh còn
//         RELEASE_1 chưa phiếu mới phải tính stage): OPEN = READY_KT / READY_QA · READY = QC xong, chưa có lệnh sống ·
//         ĐÃ RELEASE = đợt đã xác nhận Release 1 (có lệnh sống) của phần in CHƯA FINISH, tính ĐỦ Σ SL vải các đợt (không trừ
//         SL đã giao — từ Release 1 tới finish); phần in đã finish ra khỏi khối. Số tồn là số HIỆN TẠI — ngày đã qua xem số đã chốt.
//     (2) PHÁT SINH TRONG NGÀY báo cáo (giờ VN): 2.3 RELEASE 1 = đợt được gắn vào lệnh (`lenh_sx_dot_vai.created_date`, lệnh
//         ≠ HUY) theo loại chuyền KẾ HOẠCH (Máy · In tay = Bàn · Robot · Ép = Ép + Logo · Gia công), SL = SL của đợt trong
//         lệnh; đợt ở 2 nhóm đếm cả 2 (TOTAL cộng thẳng, "không trùng" đếm 1 lần) · 2.4 TEST RUN = lệnh có lần test ĐẠT trong
//         ngày · TEST RUN FAILED = lệnh có lần test CO_LOI / KHONG_DAT_CHO_IN trong ngày · 2.5 RELEASE 2 = lệnh chuyển Release 2
//         trong ngày (`audit_log` lenh_san_xuat · RELEASE_2) · 2.6 CẤM RELEASE = lần test CO_LOI trong ngày · 2.7 VI PHẠM HỆ =
//         lần test "In không đạt" mà owner cho IN trong ngày (`test_run.created_date`, owner `OWNER_CHO_IN_SQL`).
//   · Nhóm OPEN: lý do Kế hoạch gắn cho đợt (Chờ in mẫu / duyệt mẫu / thông tin / khác — `audit_log` `dieu_phoi_ly_do_open`,
//     dòng MỚI NHẤT thắng, lý do '' = bỏ) THẮNG nhóm tự tính; không gắn ⇒ READY_KT = "Chờ <mục KT còn thiếu>" (mục cần theo
//     `tech.ktCan` của đợt, đã xác nhận theo `tech.dotMucDatSql`), READY_QA = "Chờ QC". Số ngày tồn = ngày báo cáo − ngày đơn
//     (`don_hang.ngay_dat_hang`, ERP chưa gửi ⇒ ngày đơn lên MES).
//   · FINISH / DONE "mục tiêu hôm nay" = tập CỘNG DỒN của ngày báo cáo (`finish.tapFinish` / `delivery.tapDone` — cùng luật
//     Báo cáo tổng finish / DONE), xét trên MỌI phần in có đợt sống (không chỉ phạm vi). SL = Σ SLĐH.
//   · Ô nhập tay (người lập, nhận xét, điều phối finish/done, nghẽn, quyết định, top 3…) lưu theo NGÀY ở `audit_log`
//     `bao_cao_dieu_phoi` (`id_ban_ghi` = 'YYYY-MM-DD', dòng mới nhất thắng; chốt = kèm ảnh chụp số liệu `so_lieu`).
// Không migration. SQL gửi 1 dòng, không `--` trong chuỗi.

const { query } = require('../../config/db');
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const { nhoDoc, xoaNhom } = require('../../utils/cacheDoc');
const { laNgay } = require('../../utils/khoangNgay');
const { dotStageCase, dotSourceDk } = require('../../utils/stage');
const { dotMucDatSql, ktYcSql, ktEpSql, ktHsktSql, dotEpSql, ktCan, MA_HSKT } = require('../../utils/tech');
const { docFinish } = require('../quality/finishPhanIn');
const { docGiao, danhGiaDone } = require('../delivery/doneDelivery');
const { tapFinish } = require('../finish/baoCaoTongFinish');
const { tapDone } = require('../delivery/baoCaoTongDone');
const { OWNER_CHO_IN_SQL, KET_QUA_IN_KHONG_DAT } = require('../planning/planning.repository');

const AUDIT_BC = 'bao_cao_dieu_phoi';
const AUDIT_LY_DO = 'dieu_phoi_ly_do_open';
const NHOM_CACHE = 'bao-cao-dieu-phoi';
const TTL = 60000;
const LO = 1500; // số phần in mỗi lượt đọc finish / giao
const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";
const so = (v) => (v == null || v === '' ? 0 : Number(v) || 0);
const mot = (s) => s.replace(/\s+/g, ' ').trim();

const BP_BH = 'P. Bán Hàng | 영업부';
const BP_KT = 'P. Kỹ thuật | 기술부';
const BP_QA = 'P. QA | 품질보증부';

// Lý do OPEN Kế hoạch gắn tay (gương FE lấy từ API — không khai lại ở FE).
const LY_DO_OPEN = [
  { ma: 'CHO_IN_MAU', ten: 'Chờ in mẫu', ten_kr: '인쇄 대기', nguyen_nhan: 'Chờ in mẫu | 인쇄 대기', bp: BP_BH },
  { ma: 'CHO_DUYET_MAU', ten: 'Chờ khách hàng duyệt mẫu', ten_kr: '고객 샘플 승인 대기',
    nguyen_nhan: 'Chờ khách hàng duyệt mẫu | 고객 샘플 승인 대기', bp: BP_BH },
  { ma: 'CHO_THONG_TIN', ten: 'Chờ thông tin', ten_kr: '정보 대기',
    nguyen_nhan: 'Chờ thông tin khách hàng (rập + mẫu) | 고객 정보 대기 (패턴 + 샘플)', bp: BP_BH },
  { ma: 'KHAC', ten: 'Khác', ten_kr: '기타', nguyen_nhan: '', bp: '' },
];
const LY_DO_MAP = new Map(LY_DO_OPEN.map((l) => [l.ma, l]));

const MUC_KT = [
  { ma: 'FILM', vi: 'film', kr: '필름' },
  { ma: 'KHUON', vi: 'khuôn', kr: '금형' },
  { ma: 'MUC', vi: 'mực', kr: '잉크' },
  { ma: MA_HSKT, vi: 'HSKT', kr: '기술문서' },
];
function nhomKt(thieu) {
  const ds = MUC_KT.filter((m) => thieu.includes(m.ma));
  if (!ds.length) return { ma: 'KT', ten: 'Chờ kỹ thuật', ten_kr: '기술 대기', nguyen_nhan: 'Chờ kỹ thuật từ PKT | 기술 대기 (기술부)', bp: BP_KT, thu_tu: 50 };
  const vi = ds.map((m) => m.vi).join(' ');
  const kr = ds.map((m) => `${m.kr} 대기`).join(' / ');
  return {
    ma: `KT_${ds.map((m) => m.ma).join('_')}`, ten: `Chờ ${vi}`, ten_kr: kr,
    nguyen_nhan: `Chờ ${vi} từ PKT | ${kr} (기술부)`, bp: BP_KT, thu_tu: 50 - ds.length,
  };
}
const NHOM_QC = { ma: 'QC', ten: 'Chờ QC READY', ten_kr: 'QC 대기', nguyen_nhan: 'Kỹ thuật xong, chờ QC xác nhận READY | QC 확인 대기', bp: BP_QA, thu_tu: 90 };

// Nhóm chuyền của mục RELEASE 1 — theo `loai_chuyen.ma_loai` của chuyền KẾ HOẠCH.
const NHOM_CHUYEN = [
  { ma: 'MAY', ten: 'Máy tự động', ten_kr: '자동 설비', loai: ['MAY'] },
  { ma: 'BAN', ten: 'In tay', ten_kr: '수동 인쇄', loai: ['BAN'] },
  { ma: 'ROBOT', ten: 'Robot', ten_kr: '로봇', loai: ['ROBOT'] },
  { ma: 'EP', ten: 'Ép', ten_kr: '열압착팀', loai: ['EP', 'LOGO'] },
  { ma: 'GIA_CONG', ten: 'Gia công', ten_kr: '외주 가공', loai: ['GIA_CONG'] },
  { ma: 'KHAC', ten: 'Chưa có chuyền', ten_kr: '라인 미지정', loai: [] },
];
const nhomChuyen = (maLoai, lenhTt) => {
  if (lenhTt === 'GIA_CONG') return 'GIA_CONG';
  const n = NHOM_CHUYEN.find((x) => x.loai.includes(String(maLoai || '').toUpperCase()));
  return n ? n.ma : 'KHAC';
};

const soNgayGiua = (tu, den) => (tu && den ? Math.round((Date.parse(`${den}T00:00:00Z`) - Date.parse(`${tu}T00:00:00Z`)) / 86400000) : null);
const lo = (ds, n) => { const kq = []; for (let i = 0; i < ds.length; i += n) kq.push(ds.slice(i, i + n)); return kq; };

// Đếm Số đơn · Mã · Phần · SL trên 1 tập dòng ĐỢT (SL vải mỗi đợt tính 1 lần).
function dem(dots) {
  const don = new Set(); const ma = new Set(); const phan = new Set(); const dot = new Map();
  dots.forEach((d) => { don.add(d.don_hang_id); ma.add(d.ma_hang_id); phan.add(d.phan_in_id); dot.set(d.id, so(d.sl)); });
  return { don: don.size, ma: ma.size, phan: phan.size, sl: [...dot.values()].reduce((a, b) => a + b, 0) };
}
// Đếm PO · Mã · Phần · SL (SLĐH) trên 1 tập phần in (mục FINISH / DONE).
function demPin(ps) {
  const don = new Set(); const ma = new Set();
  ps.forEach((p) => { don.add(p.don); ma.add(p.ma); });
  return { po: don.size, ma: ma.size, phan: ps.length, sl: ps.reduce((a, p) => a + so(p.sldh), 0) };
}

// ── 1. Finish + DONE của MỌI phần in có đợt sống (nặng — chia lượt) ─────────────────────────────────────────────────
async function docTrangThaiPhanIn() {
  const { rows } = await query(mot(`SELECT DISTINCT dv.phan_in_id FROM dot_vai_ve dv JOIN phan_in p ON p.id = dv.phan_in_id AND p.dang_hoat_dong
    WHERE dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND dv.tg_chuyen_ready IS NOT NULL`));
  const ids = rows.map((r) => r.phan_in_id);
  const kq = [];
  for (const ds of lo(ids, LO)) {
    // eslint-disable-next-line no-await-in-loop
    const [fin, giao] = await Promise.all([docFinish({ cheDo: 'IDS', ids: ds }), docGiao(ds)]);
    fin.forEach((f) => {
      const d = danhGiaDone(f, giao.get(String(f.phan_in_id)) || null);
      kq.push({
        id: String(f.phan_in_id), don: f.ma_don_hang || '', ma: `${f.ma_don_hang || ''}|${f.ma_hang || ''}`,
        sldh: so(f.so_luong_don_hang), han_giao_hang: f.han_giao_hang || null,
        finish: !!f.finish, ngay_finish: f.ngay_finish || null, sl_giao: so((giao.get(String(f.phan_in_id)) || {}).sl_giao), done: !!d.done, ngay_done: d.ngay_done || null, kq_done: d,
      });
    });
  }
  return kq;
}

// ── 2. Đợt vải sống của phạm vi + lệnh + stage ─────────────────────────────────────────────────────────────────────
const SQL_DOT = mot(`SELECT dv.id, dv.phan_in_id, COALESCE(dv.so_luong_vai_ve, 0)::int AS sl, dv.ma_dot_vai, dv.barcode,
    to_char(dv.han_giao_hang, 'YYYY-MM-DD') AS han_giao_hang, p.ma_phan, p.mau_vai, p.kich_vai, p.kich_phim,
    mh.id AS ma_hang_id, COALESCE(NULLIF(mh.ten_ma_hang, ''), mh.ma_hang) AS ma_hang, dh.id AS don_hang_id, dh.ma_don_hang,
    to_char(COALESCE(dh.ngay_dat_hang, (dh.created_date ${VN})::date), 'YYYY-MM-DD') AS ngay_don, kh.ten_khach_hang
  FROM dot_vai_ve dv JOIN phan_in p ON p.id = dv.phan_in_id JOIN ma_hang mh ON mh.id = p.ma_hang_id
  JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
  WHERE dv.phan_in_id = ANY($1::uuid[]) AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND dv.tg_chuyen_ready IS NOT NULL`);
const SQL_LENH = mot(`SELECT l.dot_vai_ve_id, ls.id AS lenh_id, ls.trang_thai, ls.ma_lenh_san_xuat, lc.ma_loai,
    EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id) AS co_phieu
  FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
  LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
  WHERE l.dot_vai_ve_id = ANY($1::uuid[])`);
const sqlStage = () => mot(`SELECT s.id, (${dotStageCase('s')}) AS stage FROM (${dotSourceDk('d.id = ANY($1::uuid[])')}) s`);
// Mục KT đã xác nhận theo đợt (viết biểu thức `dotMucDatSql` ĐÚNG 1 lần — ngưỡng IPS, xem `bao-cao/datasets.SQL_CHO_MUC`).
const sqlMucDat = () => mot(`SELECT zd.id, zvm.ma, ${dotMucDatSql('zd', 'zd.phan_in_id', 'zvm.ma', true)} AS dat
  FROM dot_vai_ve zd CROSS JOIN (VALUES ('FILM'),('KHUON'),('MUC'),('${MA_HSKT}')) zvm(ma) WHERE zd.id = ANY($1::uuid[])`);
// Yêu cầu KT của công đoạn của đợt (Ép/Logo theo tính chất in, không Film) — để biết mục nào CẦN.
const sqlKtCan = () => mot(`SELECT zd.id, ${ktYcSql('zd.phan_in_id', dotEpSql('zd'))} AS yc,
  ${ktEpSql('zd.phan_in_id', dotEpSql('zd'))} AS ep, ${ktHsktSql('zd.phan_in_id', dotEpSql('zd'))} AS hskt
  FROM dot_vai_ve zd WHERE zd.id = ANY($1::uuid[])`);
const SQL_LY_DO = mot(`SELECT DISTINCT ON (a.id_ban_ghi) a.id_ban_ghi, a.gia_tri_moi->>'ly_do' AS ly_do,
    a.gia_tri_moi->>'ghi_chu' AS ghi_chu, a.thoi_gian, nd.ho_ten
  FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
  WHERE a.ten_bang = '${AUDIT_LY_DO}' AND a.id_ban_ghi = ANY($1::text[])
  ORDER BY a.id_ban_ghi, a.thoi_gian DESC, a.created_date DESC`);
// ── Phát sinh trong NGÀY (giờ VN) — $1 = 'YYYY-MM-DD' ──
const TRONG_NGAY = (cot) => `${cot} >= ($1::date::timestamp ${VN}) AND ${cot} < (($1::date + 1)::timestamp ${VN})`;
const COT_DOT = `dv.id AS dot_id, dv.phan_in_id, p.ma_phan, p.mau_vai, p.kich_vai, p.kich_phim, mh.id AS ma_hang_id,
    COALESCE(NULLIF(mh.ten_ma_hang, ''), mh.ma_hang) AS ma_hang, dh.id AS don_hang_id, dh.ma_don_hang`;
const TU_DOT = `JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id JOIN phan_in p ON p.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = p.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id`;
// Đợt được gắn vào lệnh trong ngày (Release 1 · xác nhận KH tạm · gia công …).
const SQL_R1_NGAY = mot(`SELECT ${COT_DOT}, l.lenh_san_xuat_id AS lenh_id, COALESCE(l.so_luong, dv.so_luong_vai_ve, 0)::int AS sl,
    ls.trang_thai, lc.ma_loai
  FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY' ${TU_DOT}
  LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
  WHERE ${TRONG_NGAY('l.created_date')}`);
// Lần test trong ngày (≠ HUY) + owner cho IN của lần "In không đạt".
const SQL_TEST_NGAY = mot(`SELECT tr.id AS tr_id, tr.lenh_san_xuat_id AS lenh_id, tr.ket_qua, tr.ghi_chu, ls.ma_lenh_san_xuat,
    ${OWNER_CHO_IN_SQL('tr')}
  FROM test_run tr JOIN lenh_san_xuat ls ON ls.id = tr.lenh_san_xuat_id
  WHERE tr.ket_qua IS DISTINCT FROM 'HUY' AND ${TRONG_NGAY('tr.created_date')}`);
const SQL_R2_NGAY = mot(`SELECT DISTINCT a.id_ban_ghi AS lenh_id FROM audit_log a
  WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2' AND ${TRONG_NGAY('a.thoi_gian')}`);
// Đợt của các lệnh (SL = SL của đợt trong lệnh) + lệnh từng "In không đạt cho in".
const SQL_DOT_CUA_LENH = mot(`SELECT ${COT_DOT}, l.lenh_san_xuat_id AS lenh_id, COALESCE(l.so_luong, dv.so_luong_vai_ve, 0)::int AS sl,
    ls.trang_thai, ls.ma_lenh_san_xuat,
    EXISTS (SELECT 1 FROM test_run t WHERE t.lenh_san_xuat_id = ls.id AND t.ket_qua = '${KET_QUA_IN_KHONG_DAT}') AS kd_cho_in
  FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id ${TU_DOT}
  WHERE l.lenh_san_xuat_id = ANY($1::uuid[])`);

// Chạy 1 câu `= ANY($1)` theo từng lượt 4.000 mã (mảng tham số quá lớn làm câu chậm / dễ rớt).
async function docMap(sql, ids) {
  if (!ids.length) return [];
  const kq = [];
  for (const ds of lo(ids, 4000)) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await query(sql, [ds]);
    kq.push(...rows);
  }
  return kq;
}

// Dòng danh sách (cấm release / vi phạm / chọn top 3) theo LỆNH × PHẦN IN — SL = Σ SL vải các đợt của phần in trong lệnh.
function dongTheoPhanIn(dots) {
  const m = new Map();
  dots.forEach((d) => {
    const k = d.phan_in_id;
    if (!m.has(k)) {
      m.set(k, { phan_in_id: d.phan_in_id, po: d.ma_don_hang, ma_hang: d.ma_hang, ma_phan: d.ma_phan, mau_vai: d.mau_vai,
        kich_vai: d.kich_vai, kich_phim: d.kich_phim, sl: 0, don_hang_id: d.don_hang_id });
    }
    m.get(k).sl += so(d.sl);
  });
  return [...m.values()];
}

// ⚠ TẢI 2 PHẦN (17/12/2026 — người dùng: "mới vào xoay lâu, lấy dữ liệu rồi hiện ra từ từ"): PHÁT SINH TRONG NGÀY (nhẹ —
//   `tinhPhatSinh`) trả trước, TỒN NHÀ MÁY + FINISH / DONE (nặng — `tinhTon`, đọc finish + giao của mọi phần in) trả sau; FE gọi
//   `?phan=nhanh` rồi `?phan=ton`. `ghepSoLieu` = ghép 2 phần thành đúng 1 bộ số như bản 1 lần (`tinhSoLieu`, bản chốt / xuất file).
async function tinhTon(ngay) {
  const pins = await docTrangThaiPhanIn();
  const phamVi = pins.filter((p) => !p.done).map((p) => p.id);
  const dots = (await docMap(SQL_DOT, phamVi)).map((d) => ({ ...d, sl: so(d.sl) }));
  const dotIds = dots.map((d) => d.id);
  const lenhRows = await docMap(SQL_LENH, dotIds);
  const lenhCuaDot = new Map();
  lenhRows.forEach((l) => {
    if (!lenhCuaDot.has(l.dot_vai_ve_id)) lenhCuaDot.set(l.dot_vai_ve_id, []);
    lenhCuaDot.get(l.dot_vai_ve_id).push(l);
  });
  // Chỉ đợt chưa có lệnh / lệnh còn RELEASE_1 chưa phiếu mới có thể ở READY ⇒ chỉ tính stage cho tập đó.
  const canStage = dots.filter((d) => {
    const ls = lenhCuaDot.get(d.id) || [];
    return !ls.length || ls.some((l) => l.trang_thai === 'RELEASE_1' && !l.co_phieu);
  }).map((d) => d.id);
  const stage = new Map((await docMap(sqlStage(), canStage)).map((r) => [r.id, r.stage]));

  const open = []; const ready = []; const release = [];
  dots.forEach((d) => {
    const st = stage.get(d.id);
    const coLenh = (lenhCuaDot.get(d.id) || []).length > 0;
    if (st === 'READY_KT' || st === 'READY_QA') open.push({ ...d, stage: st });
    else if (!coLenh) ready.push(d);
    else release.push(d);
  });

  // ── OPEN: nhóm theo lý do gắn tay, không có ⇒ mục KT còn thiếu / chờ QC ──
  const openIds = open.map((d) => d.id);
  const ktIds = open.filter((d) => d.stage === 'READY_KT').map((d) => d.id);
  const [lyDoRows, datRows, canRows] = await Promise.all([
    docMap(SQL_LY_DO, openIds.map(String)),
    docMap(sqlMucDat(), ktIds),
    docMap(sqlKtCan(), ktIds),
  ]);
  const lyDo = new Map(lyDoRows.filter((r) => r.ly_do && LY_DO_MAP.has(r.ly_do)).map((r) => [r.id_ban_ghi, r]));
  const dat = new Set(datRows.filter((r) => r.dat).map((r) => `${r.id}|${r.ma}`));
  const can = new Map(canRows.map((r) => [r.id, r]));
  const nhomOpen = new Map();
  const dsOpen = open.map((d) => {
    let nhomTuDong = NHOM_QC;
    if (d.stage === 'READY_KT') {
      const c = can.get(d.id) || {};
      const yc = ktCan(d.ten_khach_hang, c.yc, !!c.hskt, !!c.ep);
      const canMa = [yc.film && 'FILM', yc.khuon && 'KHUON', yc.muc && 'MUC', yc.hskt && MA_HSKT].filter(Boolean);
      nhomTuDong = nhomKt(canMa.filter((ma) => !dat.has(`${d.id}|${ma}`)));
    }
    const ld = lyDo.get(String(d.id));
    const tay = ld ? { ...LY_DO_MAP.get(ld.ly_do), thu_tu: LY_DO_OPEN.findIndex((x) => x.ma === ld.ly_do) } : null;
    const nhom = tay || nhomTuDong;
    const soNgay = soNgayGiua(d.ngay_don, ngay);
    if (!nhomOpen.has(nhom.ma)) nhomOpen.set(nhom.ma, { ...nhom, dots: [] });
    const ghiChu = ld && ld.ghi_chu ? ld.ghi_chu : '';
    nhomOpen.get(nhom.ma).dots.push({ ...d, so_ngay: soNgay, ghi_chu: ghiChu });
    return {
      dot_id: d.id, ma_dot: d.barcode || d.ma_dot_vai, po: d.ma_don_hang, ma_hang: d.ma_hang, ma_phan: d.ma_phan,
      mau_vai: d.mau_vai, kich_vai: d.kich_vai, kich_phim: d.kich_phim, sl: d.sl, ngay_don: d.ngay_don, so_ngay: soNgay,
      khach: d.ten_khach_hang, nhom_tu_dong: nhomTuDong.ten, ly_do: ld ? ld.ly_do : '', ghi_chu: ghiChu,
      ly_do_luc: ld ? ld.thoi_gian : null, ly_do_nguoi: ld ? ld.ho_ten : null,
    };
  });
  const nhomOpenDs = [...nhomOpen.values()].sort((a, b) => a.thu_tu - b.thu_tu).map((n) => {
    // "Nhận xét": tách theo số ngày tồn (giảm dần) — nguyên nhân = ghi chú các đợt (không có ⇒ nguyên nhân của nhóm).
    const theoNgay = new Map();
    n.dots.forEach((d) => {
      const k = d.so_ngay == null ? -1 : d.so_ngay;
      if (!theoNgay.has(k)) theoNgay.set(k, []);
      theoNgay.get(k).push(d);
    });
    const dong = [...theoNgay.entries()].sort((a, b) => b[0] - a[0]).map(([k, ds]) => ({
      so_ngay: k < 0 ? null : k, ...dem(ds),
      nguyen_nhan: [...new Set(ds.map((d) => d.ghi_chu).filter(Boolean))].join('; '),
    }));
    return { khoa: n.ma, ten: n.ten, ten_kr: n.ten_kr, nguyen_nhan: n.nguyen_nhan, bp: n.bp, ...dem(n.dots), theo_ngay: dong };
  });

  // ── ĐÃ RELEASE (17/12/2026, người dùng: "đã release tức là đã xác nhận Release 1", tính từ Release 1 tới finish) — theo
  //   phần in CHƯA FINISH: đủ Σ SL vải các đợt đã release (không trừ SL đã giao); phần in đã finish không tính. ──
  const daFinish = new Set(pins.filter((p) => p.finish).map((p) => p.id));
  const releaseTheoPin = new Map();
  release.forEach((d) => {
    const k = String(d.phan_in_id);
    if (daFinish.has(k)) return;
    if (!releaseTheoPin.has(k)) releaseTheoPin.set(k, { ...d, id: `pin:${k}`, sl: 0 });
    releaseTheoPin.get(k).sl += so(d.sl);
  });
  const releaseTon = [...releaseTheoPin.values()].filter((r) => r.sl > 0);

  // ── FINISH / DONE của ngày báo cáo (mọi phần in có đợt sống) ──
  const mtFinish = pins.filter((p) => tapFinish(p, ngay, ngay).cong_don);
  const kqFinish = mtFinish.filter((p) => p.finish);
  const mtDone = pins.filter((p) => tapDone(p.kq_done, p.han_giao_hang, ngay, ngay).cong_don);
  const daDone = mtDone.filter((p) => p.done);
  const tru = (a, b) => ({ po: a.po - b.po, ma: a.ma - b.ma, phan: a.phan - b.phan, sl: a.sl - b.sl });

  const tong = dem([...open, ...ready, ...releaseTon]);
  const khoi = (ds) => { const c = dem(ds); return { ...c, pt_sl: ptCua(c.sl, tong.sl), pt_don: ptCua(c.don, tong.don) }; };
  const mtF = demPin(mtFinish); const kqF = demPin(kqFinish);
  const mtD = demPin(mtDone); const daD = demPin(daDone);
  return {
    tong,
    open: { ...khoi(open), nhom: nhomOpenDs },
    ready: khoi(ready),
    release: khoi(releaseTon),
    finish: { muc_tieu: mtF, ket_qua: kqF, chua_dat: tru(mtF, kqF) },
    done: { muc_tieu: mtD, da_xac_nhan: daD, cho_xac_nhan: tru(mtD, daD) },
    ds_open: dsOpen,
    ds_ready: ready.map((d) => ({
      dot_id: d.id, ma_dot: d.barcode || d.ma_dot_vai, po: d.ma_don_hang, ma_hang: d.ma_hang, ma_phan: d.ma_phan,
      mau_vai: d.mau_vai, kich_vai: d.kich_vai, kich_phim: d.kich_phim, sl: d.sl, han_giao_hang: d.han_giao_hang, khach: d.ten_khach_hang,
    })),
  };
}

const ptCua = (x, y) => (y ? Math.round((x / y) * 10000) / 100 : 0);

async function tinhPhatSinh(ngay) {
  // ── PHÁT SINH TRONG NGÀY ──
  const [r1Rows, testRows, r2Rows] = await Promise.all([
    query(SQL_R1_NGAY, [ngay]), query(SQL_TEST_NGAY, [ngay]), query(SQL_R2_NGAY, [ngay]),
  ]).then((kq) => kq.map((r) => r.rows));
  const lenhR2 = r2Rows.map((r) => r.lenh_id);
  const lenhTest = [...new Set(testRows.map((t) => t.lenh_id))];
  const dotLenh = await docMap(SQL_DOT_CUA_LENH, [...new Set([...lenhR2, ...lenhTest])]);
  const dotCuaLenh = new Map();
  dotLenh.forEach((r) => {
    if (!dotCuaLenh.has(r.lenh_id)) dotCuaLenh.set(r.lenh_id, []);
    dotCuaLenh.get(r.lenh_id).push({ ...r, id: `${r.lenh_id}|${r.dot_id}`, sl: so(r.sl) });
  });
  const dotCua = (ids) => [...new Set(ids)].flatMap((id) => dotCuaLenh.get(id) || []);

  const camTest = testRows.filter((t) => t.ket_qua === 'CO_LOI');
  const viPhamTest = testRows.filter((t) => t.ket_qua === KET_QUA_IN_KHONG_DAT);
  const lenhLoi = new Set([...camTest, ...viPhamTest].map((t) => t.lenh_id));
  const lenhDat = testRows.filter((t) => t.ket_qua === 'DAT').map((t) => t.lenh_id);

  const r1 = r1Rows.map((r) => ({ ...r, id: `${r.lenh_id}|${r.dot_id}`, sl: so(r.sl) }));
  const nhomRelease = NHOM_CHUYEN.map((n) => {
    const ds = r1.filter((r) => nhomChuyen(r.ma_loai, r.trang_thai) === n.ma);
    return { khoa: n.ma, ten: n.ten, ten_kr: n.ten_kr, ...dem(ds), loi: ds.some((r) => lenhLoi.has(r.lenh_id)) };
  }).filter((n) => n.phan > 0 || ['MAY', 'BAN', 'ROBOT', 'EP'].includes(n.khoa));
  const tongRelease = nhomRelease.reduce((a, n) => ({ don: a.don + n.don, ma: a.ma + n.ma, phan: a.phan + n.phan, sl: a.sl + n.sl }),
    { don: 0, ma: 0, phan: 0, sl: 0 });
  // "Không trùng": mỗi đợt 1 lần — cộng các lệnh CÙNG nhóm (1 đợt release theo số lượng ra nhiều lệnh), lấy nhóm lớn nhất
  // (cùng vải ở 2 nhóm, vd In + Ép, chỉ đếm 1 lần).
  const theoDotNhom = new Map();
  r1.forEach((r) => {
    const k = `${r.dot_id}|${nhomChuyen(r.ma_loai, r.trang_thai)}`;
    const c = theoDotNhom.get(k);
    theoDotNhom.set(k, c ? { ...c, sl: c.sl + r.sl } : { ...r, id: r.dot_id });
  });
  const khongTrung = new Map();
  theoDotNhom.forEach((r) => { const c = khongTrung.get(r.dot_id); if (!c || r.sl > c.sl) khongTrung.set(r.dot_id, r); });

  const dongLoi = (ts, ganThem) => ts.flatMap((t) => dongTheoPhanIn(dotCuaLenh.get(t.lenh_id) || [])
    .map((r) => ({ ...r, ma_lenh: t.ma_lenh_san_xuat, ...ganThem(t) })));
  const camRelease = dongLoi(camTest, (t) => ({ nguyen_nhan: `Test run lỗi${t.ghi_chu ? ` — ${t.ghi_chu}` : ''}` }));
  const viPham = dongLoi(viPhamTest, (t) => ({
    owner: t.owner_cho_in || '', nguyen_nhan: `Test run failed${t.ghi_chu ? ` — ${t.ghi_chu}` : ''}`, muc_do: 'Vi phạm nghiêm trọng',
  }));
  const soDon = (rows) => new Set(rows.map((r) => r.don_hang_id)).size;
  const r2Dot = dotCua(lenhR2).filter((r) => r.trang_thai !== 'HUY');

  return {
    // `khong_trung` chưa có % — % tính theo TỔNG tồn (phần nặng) ở `ghepSoLieu`.
    release1: { nhom: nhomRelease, tong: tongRelease, khong_trung: dem([...khongTrung.values()]) },
    test_run: { ...dem(dotCua(lenhDat)) },
    test_fail: { ...dem(dotCua([...lenhLoi])) },
    release2: { ...dem(r2Dot), loi: r2Dot.some((r) => r.kd_cho_in) },
    cam_release: camRelease, cam_don: soDon(camRelease),
    vi_pham: viPham, vi_pham_don: soDon(viPham),
  };
}

// `ton` = null ⇒ bộ số CHƯA có phần tồn (`dang_tinh_ton: true` — FE hiện "đang tính" ở các mục tồn, khóa xuất / chốt).
function ghepSoLieu(ngay, ps, ton) {
  const kt = ps.release1.khong_trung;
  return {
    ngay,
    tinh_luc: new Date().toISOString(),
    ...(ton || { dang_tinh_ton: true }),
    ...ps,
    release1: {
      ...ps.release1,
      khong_trung: ton ? { ...kt, pt_sl: ptCua(kt.sl, ton.tong.sl), pt_don: ptCua(kt.don, ton.tong.don) } : kt,
    },
  };
}

async function tinhSoLieu(ngay) {
  const [ps, ton] = await Promise.all([tinhPhatSinh(ngay), tinhTon(ngay)]);
  return ghepSoLieu(ngay, ps, ton);
}

// 2 phần cache riêng, CÙNG nhóm `NHOM_CACHE` (`xoaNhom` xóa cả hai).
const phatSinh = (ngay) => nhoDoc(NHOM_CACHE, { ngay, phan: 'ps' }, () => tinhPhatSinh(ngay), TTL, { boQuaPhienBan: true });
const ton = (ngay) => nhoDoc(NHOM_CACHE, { ngay, phan: 'ton' }, () => tinhTon(ngay), TTL, { boQuaPhienBan: true });
const soLieu = async (ngay) => { const [ps, t] = await Promise.all([phatSinh(ngay), ton(ngay)]); return ghepSoLieu(ngay, ps, t); };

// ── 3. Ô nhập tay theo ngày ──────────────────────────────────────────────────────────────────────────────────────────
const SQL_NHAP = mot(`SELECT a.id, a.hanh_dong, a.gia_tri_moi, a.thoi_gian, nd.ho_ten FROM audit_log a
  LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
  WHERE a.ten_bang = '${AUDIT_BC}' AND a.id_ban_ghi = $1 AND ($2::text IS NULL OR a.hanh_dong = $2)
  ORDER BY a.thoi_gian DESC, a.created_date DESC LIMIT 1`);
async function docNhap(ngay, hanhDong = null) {
  const { rows } = await query(SQL_NHAP, [ngay, hanhDong]);
  return rows[0] || null;
}

function kiemNgay(ngay) {
  if (!laNgay(String(ngay || ''))) throw new AppError('Ngày báo cáo không hợp lệ', { status: 400, errorCode: 'NGAY_SAI' });
  return String(ngay);
}

// `phan` (17/12/2026): 'nhanh' = chỉ phần phát sinh trong ngày (+ ô tay, bản chốt) · 'ton' = CHỈ bộ số đầy đủ (FE thay `so_lieu`)
//   · không truyền = đầy đủ 1 lần như cũ.
async function xem(ngayVao, phan = null) {
  const ngay = kiemNgay(ngayVao);
  if (phan === 'ton') return { ngay, so_lieu: await soLieu(ngay) };
  const laySo = phan === 'nhanh' ? phatSinh(ngay).then((ps) => ghepSoLieu(ngay, ps, null)) : soLieu(ngay);
  const [sl, nhap, chot] = await Promise.all([laySo, docNhap(ngay), docNhap(ngay, 'CHOT')]);
  return {
    ngay,
    so_lieu: sl,
    nhap: nhap ? { id: nhap.id, luc: nhap.thoi_gian, nguoi: nhap.ho_ten, du_lieu: (nhap.gia_tri_moi || {}).nhap || {} } : null,
    chot: chot ? { id: chot.id, luc: chot.thoi_gian, nguoi: chot.ho_ten, so_lieu: (chot.gia_tri_moi || {}).so_lieu || null } : null,
    ly_do_open: LY_DO_OPEN,
  };
}

const TOI_DA_NHAP = 100000;
async function luu(ngayVao, body, actorId) {
  const ngay = kiemNgay(ngayVao);
  const nhap = body && body.nhap;
  if (!nhap || typeof nhap !== 'object' || Array.isArray(nhap)) {
    throw new AppError('Thiếu nội dung báo cáo', { status: 422, errorCode: 'THIEU_NHAP' });
  }
  const chuoi = JSON.stringify(nhap);
  if (chuoi.length > TOI_DA_NHAP) throw new AppError('Nội dung báo cáo quá dài', { status: 422, errorCode: 'QUA_DAI' });
  // Người khác vừa lưu cùng ngày (bản đang sửa cũ hơn) ⇒ báo xung đột, không ghi đè.
  const moiNhat = await docNhap(ngay);
  const base = body.base || null;
  if ((moiNhat ? moiNhat.id : null) !== base) {
    throw new AppError(`${moiNhat && moiNhat.ho_ten ? moiNhat.ho_ten : 'Người khác'} vừa lưu báo cáo ngày này — tải lại rồi sửa tiếp`,
      { status: 409, errorCode: 'XUNG_DOT' });
  }
  const chot = !!body.chot;
  let giaTri = { nhap };
  if (chot) {
    xoaNhom(NHOM_CACHE);
    const { ds_open: _a, ds_ready: _b, ...gon } = await soLieu(ngay);
    giaTri = { nhap, so_lieu: gon };
  }
  const { rows } = await query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    VALUES ($1, $2, $3, $4::jsonb, $5, CURRENT_TIMESTAMP, $5) RETURNING id, thoi_gian`),
  [AUDIT_BC, ngay, chot ? 'CHOT' : 'LUU', JSON.stringify(giaTri), actorId]);
  sockets.emit('dieu-phoi:updated', { ngay });
  return { id: rows[0].id, luc: rows[0].thoi_gian, chot };
}

// ── 4. Gắn lý do OPEN cho đợt vải ────────────────────────────────────────────────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function ganLyDoOpen(body, actorId) {
  const ids = [...new Set((Array.isArray(body && body.dotVaiIds) ? body.dotVaiIds : []).map(String))];
  if (!ids.length) throw new AppError('Chưa chọn đợt vải', { status: 422, errorCode: 'THIEU_DOT' });
  if (ids.length > 1000) throw new AppError('Tối đa 1.000 đợt mỗi lần', { status: 422, errorCode: 'QUA_NHIEU' });
  if (ids.some((id) => !UUID_RE.test(id))) throw new AppError('Mã đợt vải không hợp lệ', { status: 400, errorCode: 'INVALID_ID' });
  const lyDo = String((body && body.lyDo) || '').trim();
  if (lyDo && !LY_DO_MAP.has(lyDo)) throw new AppError('Lý do không hợp lệ', { status: 422, errorCode: 'LY_DO_SAI' });
  const ghiChu = String((body && body.ghiChu) || '').trim();
  if (ghiChu.length > 300) throw new AppError('Ghi chú tối đa 300 ký tự', { status: 422, errorCode: 'QUA_DAI' });
  if (lyDo === 'KHAC' && !ghiChu) throw new AppError('Lý do "Khác" phải ghi rõ nguyên nhân', { status: 422, errorCode: 'THIEU_GHI_CHU' });
  const { rowCount } = await query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
    SELECT $1, dv.id::text, $2, $3::jsonb, $4, CURRENT_TIMESTAMP, $4 FROM dot_vai_ve dv WHERE dv.id = ANY($5::uuid[])`),
  [AUDIT_LY_DO, lyDo ? 'DAT_LY_DO' : 'BO_LY_DO', JSON.stringify({ ly_do: lyDo, ghi_chu: lyDo ? ghiChu : '' }), actorId, ids]);
  xoaNhom(NHOM_CACHE);
  sockets.emit('dieu-phoi:updated', {});
  return { so_dot: rowCount };
}

module.exports = { xem, luu, ganLyDoOpen, LY_DO_OPEN, tinhSoLieu };

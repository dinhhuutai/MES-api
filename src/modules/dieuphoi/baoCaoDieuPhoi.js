'use strict';

// ─── BÁO CÁO ĐIỀU PHỐI NHÀ MÁY (OPEN – READY – RELEASE) — 16/12/2026, module Kế hoạch (`/ke-hoach/bao-cao-dieu-phoi`) ──
// Khuôn tờ "PKH-OPEN_READY_RELEASE_REPORT — BÁO CÁO ĐIỀU PHỐI" của Phòng Kế hoạch. Luật chi tiết: docs/luat/06-4-ke-hoach.md.
//   · Báo cáo có 2 loại số:
//     (1) TỒN TẠI NHÀ MÁY (Snapshot + 2.1 OPEN + 2.2 READY): vải đã về (đợt sống đã lên READY) còn nằm trong nhà máy, của
//         phần in CHƯA DONE (`doneDelivery.danhGiaDone`). Đợt chia 3 (theo `dotStageCase`, đợt chưa có lệnh hoặc lệnh còn
//         RELEASE_1 chưa phiếu mới phải tính stage): OPEN = READY_KT / READY_QA · READY = QC xong, chưa có lệnh sống ·
//         ĐÃ RELEASE = Release 1 TRONG NGÀY báo cáo (tập 2.3) − SL đã in của chính các lệnh đó tới hết ngày. Tổng = OPEN + READY +
//         đã release. Số tồn là số HIỆN TẠI — ngày đã qua xem số đã chốt.
//         + 4.5 ĐƠN PHẢI RELEASE NGÀY MAI (`ds_release_mai`): đợt chưa Release 1 của khách VIP, hạn giao đã qua, chưa giao đủ.
//     (2) PHÁT SINH TRONG NGÀY báo cáo (giờ VN): 2.3 RELEASE 1 = đợt được gắn vào lệnh (`lenh_sx_dot_vai.created_date`, lệnh
//         ≠ HUY) theo loại chuyền KẾ HOẠCH (Máy · In tay = Bàn · Robot · Ép = Ép + Logo · Gia công), SL = SL của đợt trong
//         lệnh; đợt ở 2 nhóm đếm cả 2 (TOTAL cộng thẳng, "không trùng" đếm 1 lần) · 2.4 TEST RUN = lệnh có lần test ĐẠT trong
//         ngày · TEST RUN FAILED = lệnh QA bấm Không test run + lệnh "In không đạt" vẫn cho in trong ngày · 2.5 RELEASE 2 = lệnh chuyển Release 2
//         trong ngày (`audit_log` lenh_san_xuat · RELEASE_2) · 2.6 CẤM RELEASE = lần test CO_LOI trong ngày · 2.7 VI PHẠM HỆ =
//         lần test "In không đạt" mà owner cho IN trong ngày (`test_run.created_date`, owner `OWNER_CHO_IN_SQL`) · 4.6 HOLD
//         (`ds_hold`) = lượt QC READY / Test Run / OQC trả về trong ngày (`qc_tra_ve`).
//   · Nhóm OPEN: lý do Kế hoạch gắn cho đợt (Chờ in mẫu / duyệt mẫu / thông tin / khác — `audit_log` `dieu_phoi_ly_do_open`,
//     dòng MỚI NHẤT thắng, lý do '' = bỏ) THẮNG nhóm tự tính; không gắn ⇒ READY_KT = "Chờ <mục KT còn thiếu>" (mục cần theo
//     `tech.ktCan` của đợt, đã xác nhận theo `tech.dotMucDatSql`), READY_QA = "Chờ QC". Số ngày tồn = ngày báo cáo − ngày đơn
//     (`don_hang.ngay_dat_hang`, ERP chưa gửi ⇒ ngày đơn lên MES).
//   · ĐÃ RELEASE (I) = SL đợt bấm Release 1 trong ngày (giờ bấm), bỏ gia công, không trừ đã in.
//   · 2.8 FINISH = SỬA HÀNG của ngày (`finishTuSua` — tồn đầu + phát sinh / đã sửa / còn lại, số của Báo cáo sửa hàng).
//     2.9 DONE mục tiêu = phần in finish ĐÚNG ngày báo cáo, xác nhận = trong số đó đã DONE. SL = Σ SLĐH.
//   · 2.1: 3 nhóm Chờ in mẫu / duyệt mẫu / thông tin có thể lấy từ file Check list Sale (FE đọc file, lưu trong ô tay `nhap.sale_open`).
//   · OPEN: phần in đang TRẢ VỀ GIAO NHẬN ⇒ nhóm "Trả về Giao nhận" (không tính vào Chờ KT / Chờ QC).
//   · Ô nhập tay (người lập, nhận xét, điều phối finish/done, nghẽn, quyết định, ô tay 4.5 / 4.6…) lưu theo NGÀY ở `audit_log`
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
const { baoCaoSuaHang } = require('../production/baoCaoSuaHang');
const { boTruocOqc } = require('../../utils/oqc100');
const { CHO_GN_SQL } = require('../../utils/traVeGn');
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
const BP_KH = 'P. Kế hoạch | 기획부';
const BP_SX = 'Sản xuất | 생산부';

// Khách VIP của mục 4.5 (17/12/2026, người dùng: SL, SL-GLOVIS, KN, VN, SG — lấy cả mã con VN-CO, VN-CA, SG-CB).
const KHACH_VIP = /^(SL|KN|VN|SG)(-|$)/;
const laKhachVip = (ten) => KHACH_VIP.test(String(ten || '').trim().toUpperCase());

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
// Phần in đang bị TRẢ VỀ GIAO NHẬN sửa thông tin (`utils/traVeGn.CHO_GN_SQL`, 21/12/2026): đợt của nó nằm ở stage READY_KT / READY_QA
//   nhưng đang chờ GN xác nhận lại — KHÔNG phải chờ KT / QC ⇒ nhóm riêng (lý do Kế hoạch gắn tay vẫn thắng).
const NHOM_GN = { ma: 'GN', ten: 'Trả về Giao nhận', ten_kr: '납품팀 반환',
  nguyen_nhan: 'Trả về Giao nhận sửa thông tin, chờ GN xác nhận lại | 납품팀 정보 수정 후 재확인 대기', bp: BP_BH, thu_tu: 95 };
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

// 2.8 FINISH (23/12/2026, người dùng chốt: lấy dữ liệu từ SỬA HÀNG) — MỤC TIÊU = tồn sửa đầu ngày + phát sinh sửa trong ngày ·
//   KẾT QUẢ = đã sửa xong trong ngày · CHƯA ĐẠT = còn lại. Số lấy thẳng từ Báo cáo sửa hàng của ngày đó (`baoCaoSuaHang`, ngày SX
//   06:00 → 06:00, SL = pcs phải sửa) ⇒ khớp trang đó. PO / Mã / Phần: chỉ tính là ĐẠT khi không còn hàng chờ sửa.
function finishTuSua(bc) {
  const tems = bc.chi_tiet.filter((t) => t.ton_dau + t.nhan !== 0 || t.da_sua || t.chua_sua);
  const con = { po: new Map(), ma: new Map(), phan: new Map() }; // khóa → SL còn chờ sửa
  const cong = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  const khu = new Map();
  tems.forEach((t) => {
    cong(con.po, t.po || '', t.chua_sua);
    cong(con.ma, `${t.po || ''}|${t.ma_hang || ''}`, t.chua_sua);
    t.pin_ids.forEach((id) => {
      cong(con.phan, id, t.chua_sua);
      if (t.chua_sua > 0) { if (!khu.has(t.ten_nhom)) khu.set(t.ten_nhom, new Set()); khu.get(t.ten_nhom).add(id); }
    });
  });
  const dem3 = (loc) => Object.fromEntries(Object.entries(con).map(([k, m]) => [k, [...m.values()].filter(loc).length]));
  const { ton_dau: tonDau, nhan, da_sua: daSua, chua_sua: chuaSua } = bc.tong;
  return {
    muc_tieu: { ...dem3(() => true), sl: tonDau + nhan }, ket_qua: { ...dem3((v) => v <= 0), sl: daSua },
    chua_dat: { ...dem3((v) => v > 0), sl: chuaSua }, ton_dau: tonDau, phat_sinh: nhan,
    nguyen_nhan: khu.size ? `Còn chờ sửa: ${[...khu].map(([ten, ids]) => `${ten} ${ids.size}`).join(' · ')} phần` : '',
  };
}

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
    COALESCE(l.so_luong, dv.so_luong_vai_ve, 0)::int AS sl_lenh, COALESCE(ls.giai_doan, 'IN') AS giai_doan,
    EXISTS (SELECT 1 FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id) AS co_phieu
  FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
  JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
  WHERE l.dot_vai_ve_id = ANY($1::uuid[])`);
const sqlChoGn = () => mot(`SELECT zd.id FROM dot_vai_ve zd WHERE zd.id = ANY($1::uuid[]) AND ${CHO_GN_SQL('zd.phan_in_id')}`);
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
    ls.trang_thai, lc.ma_loai, COALESCE(ls.giai_doan, 'IN') AS giai_doan
  FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY' ${TU_DOT}
  LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
  WHERE ${TRONG_NGAY('l.created_date')}`);
// Lần test trong ngày (≠ HUY) + owner cho IN của lần "In không đạt".
const SQL_TEST_NGAY = mot(`SELECT tr.id AS tr_id, tr.lenh_san_xuat_id AS lenh_id, tr.ket_qua, tr.ghi_chu, ls.ma_lenh_san_xuat,
    ${OWNER_CHO_IN_SQL('tr')}
  FROM test_run tr JOIN lenh_san_xuat ls ON ls.id = tr.lenh_san_xuat_id
  WHERE tr.ket_qua IS DISTINCT FROM 'HUY' AND ${TRONG_NGAY('tr.created_date')}`);
// "Không test run" trong ngày (QA bấm, lý do bắt buộc — vết RELEASE_2 mang `bo_test_run`). Lệnh cộng thẳng vào lệnh đang chạy (cùng phần
//   in) thì đợt đã dời sang lệnh đích ⇒ đọc đợt theo `dich_id`.
const SQL_BO_TEST_NGAY = mot(`SELECT DISTINCT a.id_ban_ghi AS lenh_id, a.gia_tri_moi->>'cong_vao_lenh_id' AS dich_id FROM audit_log a
  WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2' AND a.gia_tri_moi->>'bo_test_run' = 'true' AND ${TRONG_NGAY('a.thoi_gian')}`);
const SQL_R2_NGAY = mot(`SELECT DISTINCT a.id_ban_ghi AS lenh_id FROM audit_log a
  WHERE a.ten_bang = 'lenh_san_xuat' AND a.hanh_dong = 'RELEASE_2' AND ${TRONG_NGAY('a.thoi_gian')}`);
// Đợt của các lệnh (SL = SL của đợt trong lệnh) + lệnh từng "In không đạt cho in".
const SQL_DOT_CUA_LENH = mot(`SELECT ${COT_DOT}, l.lenh_san_xuat_id AS lenh_id, COALESCE(l.so_luong, dv.so_luong_vai_ve, 0)::int AS sl,
    ls.trang_thai, ls.ma_lenh_san_xuat,
    EXISTS (SELECT 1 FROM test_run t WHERE t.lenh_san_xuat_id = ls.id AND t.ket_qua = '${KET_QUA_IN_KHONG_DAT}') AS kd_cho_in
  FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id ${TU_DOT}
  WHERE l.lenh_san_xuat_id = ANY($1::uuid[])`);
// 4.6 HOLD (17/12/2026): lượt QC READY · Test Run · OQC TRẢ VỀ trong ngày (`qc_tra_ve`, kể cả đã xử lý). Đối tượng quy về 1 phần in
//   như modal "Danh sách trả về" (`quality.repository listTraVeChiTiet`): tem ⇒ đợt của tem, không có thì phần in đại diện của lệnh.
//   SL: tem ⇒ SL tem · lệnh ⇒ SL các đợt của phần in trong lệnh · đợt ⇒ SL đợt · phần in ⇒ SL vải đang chờ release (đã lên READY).
//   Không lấy 'OQC_PLL' (chép cờ khi KCS kiểm lại) và 'OQC_GHI_NHAN' (chỉ ghi nhận, hàng không bị giữ).
const LOAI_HOLD = {
  READY: { nguon: 'QC READY', dieu_kien: 'Kỹ thuật làm lại, QC xác nhận READY', bp: BP_KT },
  TEST_RUN: { nguon: 'Test Run', dieu_kien: 'Kỹ thuật làm lại, Test Run đạt', bp: BP_KT },
  TEST_RUN_KT: { nguon: 'Test Run', dieu_kien: 'Kỹ thuật làm lại, Test Run đạt', bp: BP_KT },
  TEST_RUN_KH: { nguon: 'Test Run', dieu_kien: 'Kế hoạch xác nhận lại, Test Run đạt', bp: BP_KH },
  OQC: { nguon: 'OQC', dieu_kien: 'KCS kiểm lại, OQC đạt', bp: BP_SX },
  OQC_SUA: { nguon: 'OQC', dieu_kien: 'Sửa lại, OQC đạt', bp: BP_SX },
  OQC_GIA_CONG: { nguon: 'OQC', dieu_kien: 'Gia công làm lại, OQC đạt', bp: BP_KH },
};
const SQL_HOLD_NGAY = mot(`SELECT q.loai, q.ly_do, q.checklist_list, q.da_xu_ly, q.created_date AS tg, nd.ho_ten AS nguoi,
    x.pin_id AS phan_in_id, x.lenh_id, q.tem_id, t.ma_tem, ls.ma_lenh_san_xuat, p.ma_phan, p.mau_vai, p.kich_vai, p.kich_phim,
    COALESCE(NULLIF(mh.ten_ma_hang, ''), mh.ma_hang) AS ma_hang, dh.id AS don_hang_id, dh.ma_don_hang, kh.ten_khach_hang,
    (CASE WHEN q.tem_id IS NOT NULL THEN COALESCE(t.so_luong, 0)
      WHEN x.lenh_id IS NOT NULL THEN (SELECT COALESCE(sum(COALESCE(l2.so_luong, d2.so_luong_vai_ve, 0)), 0) FROM lenh_sx_dot_vai l2
        JOIN dot_vai_ve d2 ON d2.id = l2.dot_vai_ve_id WHERE l2.lenh_san_xuat_id = x.lenh_id AND d2.phan_in_id = x.pin_id)
      WHEN q.dot_vai_ve_id IS NOT NULL THEN COALESCE(dv.so_luong_vai_ve, 0)
      ELSE (SELECT COALESCE(sum(d3.so_luong_vai_ve), 0) FROM dot_vai_ve d3 WHERE d3.phan_in_id = x.pin_id
        AND d3.trang_thai NOT IN ('DA_GOP','DA_HUY') AND d3.tg_chuyen_ready IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l3
        JOIN lenh_san_xuat s3 ON s3.id = l3.lenh_san_xuat_id AND s3.trang_thai <> 'HUY' WHERE l3.dot_vai_ve_id = d3.id)) END)::int AS sl
  FROM qc_tra_ve q LEFT JOIN nguoi_dung nd ON nd.id = q.created_by LEFT JOIN tem t ON t.id = q.tem_id
  LEFT JOIN phieu_san_xuat pst ON pst.id = t.phieu_san_xuat_id LEFT JOIN dot_vai_ve dv ON dv.id = COALESCE(q.dot_vai_ve_id, t.dot_vai_ve_id)
  CROSS JOIN LATERAL (SELECT COALESCE(q.lenh_san_xuat_id, pst.lenh_san_xuat_id) AS lenh_id) l0
  CROSS JOIN LATERAL (SELECT COALESCE(q.phan_in_id, dv.phan_in_id, (SELECT d4.phan_in_id FROM lenh_sx_dot_vai l4
    JOIN dot_vai_ve d4 ON d4.id = l4.dot_vai_ve_id JOIN phan_in p4 ON p4.id = d4.phan_in_id
    WHERE l4.lenh_san_xuat_id = l0.lenh_id ORDER BY p4.ma_phan LIMIT 1)) AS pin_id, l0.lenh_id) x
  LEFT JOIN lenh_san_xuat ls ON ls.id = x.lenh_id JOIN phan_in p ON p.id = x.pin_id JOIN ma_hang mh ON mh.id = p.ma_hang_id
  JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
  WHERE q.loai IN (${Object.keys(LOAI_HOLD).map((l) => `'${l}'`).join(',')}) AND ${TRONG_NGAY('q.created_date')}
  ORDER BY q.created_date`);

// Gộp lượt trả về thành dòng HOLD: 1 dòng / nguồn × phần in × đối tượng (Test Run ghi 2 cờ cho 1 lần trả ⇒ 1 dòng).
function dongHold(rows) {
  const m = new Map();
  rows.forEach((r) => {
    const cfg = LOAI_HOLD[r.loai];
    const khoa = `${cfg.nguon}_${r.phan_in_id}_${r.tem_id || r.lenh_id || ''}`.replace(/[^\w-]/g, '_');
    const tg = new Date(r.tg).getTime();
    const gio = new Date(tg).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });
    if (!m.has(khoa)) {
      m.set(khoa, {
        khoa, nguon: cfg.nguon, po: r.ma_don_hang, ma_hang: r.ma_hang, ma_phan: r.ma_phan, mau_vai: r.mau_vai, kich_vai: r.kich_vai,
        kich_phim: r.kich_phim, sl: so(r.sl), khach: r.ten_khach_hang, don_hang_id: r.don_hang_id, doi_tuong: r.ma_tem || r.ma_lenh_san_xuat || '',
        dieu_kien: cfg.dieu_kien, bp: cfg.bp, luot: [], da_xu_ly: true,
      });
    }
    const d = m.get(khoa);
    if (r.loai === 'TEST_RUN_KT' || r.loai === 'TEST_RUN') { d.dieu_kien = cfg.dieu_kien; d.bp = cfg.bp; }
    d.da_xu_ly = d.da_xu_ly && !!r.da_xu_ly;
    const lyDo = [r.ly_do, r.checklist_list].map((x) => String(x || '').trim()).filter(Boolean).join(' — ');
    const cu = d.luot.find((l) => Math.abs(l.tg - tg) < 60000); // 2 cờ của cùng 1 lần trả (cách nhau vài ms)
    if (cu) { if (lyDo && !cu.ly_do) cu.ly_do = lyDo; } else d.luot.push({ tg, gio, nguoi: r.nguoi || '', ly_do: lyDo });
  });
  return [...m.values()].map(({ luot, ...d }) => ({
    ...d,
    so_lan: luot.length,
    ly_do: `${d.nguon} trả về${d.doi_tuong ? ` (${d.doi_tuong})` : ''}${luot.length > 1 ? ` ×${luot.length}` : ''}: `
      + luot.map((l) => `${l.gio}${l.nguoi ? ` ${l.nguoi}` : ''}${l.ly_do ? ` – ${l.ly_do}` : ''}`).join('; ')
      + (d.da_xu_ly ? ' · đã xử lý' : ' · chưa xử lý'),
  }));
}

// Chạy 1 câu `= ANY($1)` theo từng lượt 4.000 mã (mảng tham số quá lớn làm câu chậm / dễ rớt).
async function docMap(sql, ids, them = []) {
  if (!ids.length) return [];
  const kq = [];
  for (const ds of lo(ids, 4000)) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await query(sql, [ds, ...them]);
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
  const [lyDoRows, datRows, canRows, gnRows] = await Promise.all([
    docMap(SQL_LY_DO, openIds.map(String)),
    docMap(sqlMucDat(), ktIds),
    docMap(sqlKtCan(), ktIds),
    docMap(sqlChoGn(), openIds),
  ]);
  const choGn = new Set(gnRows.map((r) => String(r.id)));
  const lyDo = new Map(lyDoRows.filter((r) => r.ly_do && LY_DO_MAP.has(r.ly_do)).map((r) => [r.id_ban_ghi, r]));
  const dat = new Set(datRows.filter((r) => r.dat).map((r) => `${r.id}|${r.ma}`));
  const can = new Map(canRows.map((r) => [r.id, r]));
  const nhomOpen = new Map();
  const dsOpen = open.map((d) => {
    let nhomTuDong = NHOM_QC;
    if (choGn.has(String(d.id))) nhomTuDong = NHOM_GN;
    else if (d.stage === 'READY_KT') {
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

  // ── ĐÃ RELEASE (21/12/2026, người dùng: "là số đã bấm Release 1 trong ngày — theo ngày bấm, không phải ngày kế hoạch; không lấy gia
  //   công") — đợt gắn vào lệnh TRONG NGÀY báo cáo theo giờ bấm (cùng tập 2.3 `SQL_R1_NGAY`), BỎ lệnh gia công (`nhomChuyen` =
  //   GIA_CONG), SL = nguyên SL đợt trong lệnh (KHÔNG trừ số đã in). Cộng các lệnh CÙNG công đoạn của đợt; phần in 2 công đoạn lấy
  //   công đoạn nhiều nhất (1 tấm vải). ──
  const r1Ngay = (await query(SQL_R1_NGAY, [ngay])).rows.filter((r) => nhomChuyen(r.ma_loai, r.trang_thai) !== 'GIA_CONG');
  const releaseTheoDot = new Map();
  r1Ngay.forEach((r) => {
    if (!releaseTheoDot.has(r.dot_id)) releaseTheoDot.set(r.dot_id, { ...r, id: r.dot_id, theoGd: new Map() });
    const d = releaseTheoDot.get(r.dot_id);
    d.theoGd.set(r.giai_doan, (d.theoGd.get(r.giai_doan) || 0) + so(r.sl));
  });
  const releaseNgay = [...releaseTheoDot.values()].map(({ theoGd, ...d }) => ({ ...d, sl: Math.round(Math.max(0, ...theoGd.values())) }))
    .filter((d) => d.sl > 0);

  // ── 4.5 ĐƠN PHẢI RELEASE NGÀY MAI (17/12/2026): đợt CHƯA Release 1 (OPEN + READY) của khách VIP (`laKhachVip`) có hạn giao
  //   TRƯỚC ngày báo cáo ("hôm qua đã đến hạn") mà phần in chưa giao đủ SLĐH. Trễ lâu nhất lên đầu. ──
  const pinCua = new Map(pins.map((p) => [p.id, p]));
  const chuaGiaoDu = (d) => { const p = pinCua.get(String(d.phan_in_id)); return !p || so(p.sl_giao) < so(p.sldh); };
  const nhomOpenCua = new Map();
  nhomOpen.forEach((n) => n.dots.forEach((d) => nhomOpenCua.set(d.id, n)));
  const dsReleaseMai = [...open, ...ready]
    .filter((d) => laKhachVip(d.ten_khach_hang) && d.han_giao_hang && d.han_giao_hang < ngay && chuaGiaoDu(d))
    .map((d) => {
      const n = nhomOpenCua.get(d.id);
      return {
        khoa: String(d.id), po: d.ma_don_hang, ma_hang: d.ma_hang, ma_phan: d.ma_phan, mau_vai: d.mau_vai, kich_vai: d.kich_vai,
        kich_phim: d.kich_phim, sl: d.sl, khach: d.ten_khach_hang, han_giao_hang: d.han_giao_hang,
        tre_ngay: soNgayGiua(d.han_giao_hang, ngay), tinh_trang: n ? `OPEN – ${n.ten}` : 'READY', bp: n ? n.bp : BP_KH,
      };
    })
    .sort((a, b) => a.han_giao_hang.localeCompare(b.han_giao_hang) || String(a.khach).localeCompare(String(b.khach))
      || String(a.po).localeCompare(String(b.po)) || String(a.ma_phan).localeCompare(String(b.ma_phan)));

  // ── 2.8 FINISH = sửa hàng trong ngày (`finishTuSua`) · 2.9 DONE (23/12/2026, người dùng chốt): MỤC TIÊU = phần in FINISH đúng ngày báo
  //   cáo (= Danh sách đã finish của ngày đó, cùng luật ẩn OQC trước 01/12) · ĐÃ XÁC NHẬN = trong số đó đã DONE · còn lại = đang chờ. ──
  const finish = finishTuSua(await baoCaoSuaHang(ngay, ngay));
  const mtDone = await boTruocOqc(pins.filter((p) => p.finish && p.ngay_finish === ngay), 'id');
  const daDone = mtDone.filter((p) => p.done);
  const tru = (a, b) => ({ po: a.po - b.po, ma: a.ma - b.ma, phan: a.phan - b.phan, sl: a.sl - b.sl });

  const tong = dem([...open, ...ready, ...releaseNgay]);
  const khoi = (ds) => { const c = dem(ds); return { ...c, pt_sl: ptCua(c.sl, tong.sl), pt_don: ptCua(c.don, tong.don) }; };
  const mtD = demPin(mtDone); const daD = demPin(daDone);
  return {
    tong,
    open: { ...khoi(open), nhom: nhomOpenDs },
    ready: khoi(ready),
    release: khoi(releaseNgay),
    finish,
    done: { muc_tieu: mtD, da_xac_nhan: daD, cho_xac_nhan: tru(mtD, daD) },
    ds_open: dsOpen,
    ds_release_mai: dsReleaseMai,
    ds_ready: ready.map((d) => ({
      dot_id: d.id, ma_dot: d.barcode || d.ma_dot_vai, po: d.ma_don_hang, ma_hang: d.ma_hang, ma_phan: d.ma_phan,
      mau_vai: d.mau_vai, kich_vai: d.kich_vai, kich_phim: d.kich_phim, sl: d.sl, han_giao_hang: d.han_giao_hang, khach: d.ten_khach_hang,
    })),
  };
}

const ptCua = (x, y) => (y ? Math.round((x / y) * 10000) / 100 : 0);

async function tinhPhatSinh(ngay) {
  // ── PHÁT SINH TRONG NGÀY ──
  const [r1Rows, testRows, r2Rows, holdRows, boTestRows] = await Promise.all([
    query(SQL_R1_NGAY, [ngay]), query(SQL_TEST_NGAY, [ngay]), query(SQL_R2_NGAY, [ngay]), query(SQL_HOLD_NGAY, [ngay]),
    query(SQL_BO_TEST_NGAY, [ngay]),
  ]).then((kq) => kq.map((r) => r.rows));
  const lenhR2 = r2Rows.map((r) => r.lenh_id);
  const lenhTest = [...new Set(testRows.map((t) => t.lenh_id))];
  const dotLenh = await docMap(SQL_DOT_CUA_LENH, [...new Set([...lenhR2, ...lenhTest, ...boTestRows.flatMap((b) => [b.lenh_id, b.dich_id]).filter(Boolean)])]);
  const dotCuaLenh = new Map();
  dotLenh.forEach((r) => {
    if (!dotCuaLenh.has(r.lenh_id)) dotCuaLenh.set(r.lenh_id, []);
    dotCuaLenh.get(r.lenh_id).push({ ...r, id: `${r.lenh_id}|${r.dot_id}`, sl: so(r.sl) });
  });
  const dotCua = (ids) => [...new Set(ids)].flatMap((id) => dotCuaLenh.get(id) || []);

  const camTest = testRows.filter((t) => t.ket_qua === 'CO_LOI');
  const viPhamTest = testRows.filter((t) => t.ket_qua === KET_QUA_IN_KHONG_DAT);
  const lenhLoi = new Set([...camTest, ...viPhamTest].map((t) => t.lenh_id));
  // TEST RUN FAILED (23/12/2026, người dùng chốt) = "không test hoặc test lỗi vẫn cho in": lệnh QA bấm Không test run + lệnh "In không
  //   đạt" mà owner cho in. KHÔNG tính lần test Có lỗi (chưa cho in — đã nằm ở 2.6 Cấm release).
  const lenhBoTest = boTestRows.map((b) => (dotCuaLenh.has(b.lenh_id) || !b.dich_id ? b.lenh_id : b.dich_id));
  const lenhFail = [...viPhamTest.map((t) => t.lenh_id), ...lenhBoTest];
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
    test_fail: { ...dem(dotCua(lenhFail)), khong_test: dem(dotCua(lenhBoTest)).phan, loi_cho_in: dem(dotCua(viPhamTest.map((t) => t.lenh_id))).phan },
    release2: { ...dem(r2Dot), loi: r2Dot.some((r) => r.kd_cho_in) },
    cam_release: camRelease, cam_don: soDon(camRelease),
    vi_pham: viPham, vi_pham_don: soDon(viPham),
    ds_hold: dongHold(holdRows),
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

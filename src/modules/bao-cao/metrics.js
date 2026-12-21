'use strict';
const { slaPhutTheoMaSql } = require('../../utils/slaTheoGio'); // giờ hành chánh (Lead time V.1)

// =====================================================================
// Catalog dữ liệu có sẵn cho báo cáo tự thiết kế (metric registry).
// MỖI METRIC TỰ MANG MỐC THỜI GIAN RIÊNG (không còn "Kỳ" chung):
//   - nhóm "… hôm nay"  : lọc theo NGÀY HÔM NAY (giờ VN).
//   - nhóm "… (hiện tại)"/"tổng": trạng thái hiện tại hoặc lũy kế, KHÔNG lọc thời gian.
// Giá trị luôn được tính REALTIME tại thời điểm Xem trước / Xuất.
// Thêm metric mới = thêm 1 phần tử vào MẢNG DEFS. compute(maList) không nhận tham số kỳ.
// =====================================================================

const { query } = require('../../config/db');
const dashboardRepo = require('../dashboard/dashboard.repository');
const { dominantStageScalar } = require('../../utils/stage');
const { techDoneSql, techDoneSqlByPin, KHUON_OPT_SQL_LIST, khongReadyTuDongSql, dotMucDatSql, ktYcSql } = require('../../utils/tech');
const { nguonPhanIn } = require('../../utils/siSoTram');

// ─── CACHE 3 TRUY VẤN NẶNG DÙNG CHUNG NHIỀU METRIC ──────────────────────────
// ⚠⚠ TTL NÂNG 2s → 30s (21/08/2026, người dùng báo "xem trước / tải Excel bị chậm").
//   Đo prod trên báo cáo BC0010 *Open Kỹ Thuật*: `metrics.compute` **8,2 giây** trong khi khối danh
//   sách chỉ 147ms. Thủ phạm là 3 truy vấn dưới đây — mỗi cái quét TOÀN BỘ phần in rồi suy
//   `dominantStageScalar` (2,9s + 2,1s + 1,2s) và còn tranh CPU của DB khi chạy song song.
//   Với TTL 2s thì **xem trước xong bấm tải Excel là tính lại từ đầu** (lượt render nào cũng > 2s
//   nên cache CHẮC CHẮN đã hết hạn) ⇒ người dùng chờ 2 lần. 30s đủ phủ thao tác "xem rồi tải".
// ⚠ Đánh đổi: số trên báo cáo có thể cũ tối đa 30 giây. Chấp nhận được vì đây là KPI tổng hợp,
//   không phải màn thao tác. Muốn tươi tuyệt đối thì hạ `TTL_NANG_MS`, KHÔNG bỏ cache.
// ⚠⚠ PHẢI XÓA CACHE KHI LỖI (`nhoNang` tự `catch`): cache lưu PROMISE, mà promise bị reject được
//   giữ lại thì MỌI lượt render trong 30s kế tiếp cùng hỏng theo. Với TTL 2s cũ thì lỗi này thoáng
//   qua nên không ai để ý; nâng lên 30s là nó thành sự cố thật.
const TTL_NANG_MS = 30 * 1000;
const _nho = new Map(); // ten -> { promise, at }
function nhoNang(ten, chay) {
  const c = _nho.get(ten);
  if (c && Date.now() - c.at < TTL_NANG_MS) return c.promise;
  const promise = Promise.resolve()
    .then(chay)
    .catch((e) => { _nho.delete(ten); throw e; });
  _nho.set(ten, { promise, at: Date.now() });
  return promise;
}

// stageCounts (đếm phần in theo giai đoạn — nguồn tin cậy như dashboard): nhiều metric
// "phần in đang ở trạm" dùng chung 1 lần chạy.
// ⚠ Dùng CHUNG cache 30s của Dashboard (`dashboardRepo.stageCountsCached`, 01/10/2026) — báo cáo và
//   Dashboard mở cùng lúc thì câu dominant (~6 s prod) chỉ chạy 1 lần thay vì 2.
const stageCountsCached = () => nhoNang('stageCounts', () => dashboardRepo.stageCountsCached());
// Số PHẦN IN đang ở giai đoạn (gộp nhiều stage key). PHẦN IN rời rạc theo dominant nên CỘNG được.
const pinAtStage = (keys) => async () => {
  const sc = await stageCountsCached();
  return keys.reduce((a, k) => a + ((sc.stages && sc.stages[k] && sc.stages[k].phan_in) || 0), 0);
};

// TỔNG SL ĐẶT (SLĐH = phan_in.so_luong_don_hang) theo GIAI ĐOẠN DOMINANT — CÙNG membership & dominant với
// stageCounts (mỗi phần in 1 trạm) ⇒ Σ mọi trạm = tổng SLĐH active, khớp ô giai đoạn dashboard. Cache 2s
// (query nặng: dominant per phần in) dùng chung cho mọi metric SLDON_O_*.
function slDonByStageCached() {
  return nhoNang('slDonByStage', async () => {
  const sql = `SELECT (${dominantStageScalar('pin.id')}) AS stage, COALESCE(sum(pin.so_luong_don_hang),0)::numeric AS sl
    FROM phan_in pin
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id AND dh.trang_thai IS DISTINCT FROM 'CLOSED_FINANCE'
    WHERE pin.dang_hoat_dong
      AND (EXISTS (SELECT 1 FROM dot_vai_ve dr WHERE dr.phan_in_id=pin.id AND dr.trang_thai NOT IN ('DA_GOP','DA_HUY') AND dr.tg_chuyen_ready IS NOT NULL)
           OR NOT EXISTS (SELECT 1 FROM dot_vai_ve da WHERE da.phan_in_id=pin.id AND da.trang_thai NOT IN ('DA_GOP','DA_HUY')))
    GROUP BY 1`;
    const r = await query(sql.replace(/\s+/g, ' '));
    const m = {};
    r.rows.forEach((x) => { m[x.stage] = Number(x.sl) || 0; });
    return m;
  });
}
const slDonAtStage = (keys) => async () => {
  const m = await slDonByStageCached();
  return keys.reduce((a, k) => a + (m[k] || 0), 0);
};

// Đếm ĐANG Ở checkpoint theo ĐƠN / MÃ (không cộng dồn per-substage vì 1 mã/đơn có thể trải nhiều substage
// READY_KT/READY_QA... → phải DISTINCT theo NHÓM checkpoint). Dùng dominant stage (khớp dashboard) nhóm về
// CP_FLOW rồi count distinct — 1 query cache dùng chung mọi metric CP_*_DANG_O_MA/_DON.
const CP_GROUP_CASE = `CASE (${dominantStageScalar('pin.id')})
    WHEN 'READY_KT' THEN 'READY' WHEN 'READY_QA' THEN 'READY'
    WHEN 'RELEASE_1' THEN 'RELEASE_1'
    WHEN 'TESTRUN_CNSP' THEN 'TEST_RUN' WHEN 'TESTRUN_QA' THEN 'TEST_RUN'
    WHEN 'RELEASE_2' THEN 'RELEASE_2'
    WHEN 'CHO_SAN_XUAT' THEN 'SAN_XUAT' WHEN 'SAN_XUAT' THEN 'SAN_XUAT'
    WHEN 'CHO_KHO' THEN 'CHO_KHO' WHEN 'KCS' THEN 'KIEM'
    WHEN 'SUA' THEN 'SUA' WHEN 'OQC' THEN 'OQC' WHEN 'DANG_GIAO' THEN 'FINISH'
    ELSE NULL END`;
function cpGroupCounts() {
  return nhoNang('cpGroupCounts', async () => {
    // ⚠⚠⚠ `AS MATERIALIZED` LÀ BẮT BUỘC, KHÔNG PHẢI CHO ĐẸP (fix 21/08/2026, đo bằng EXPLAIN):
    //   viết subquery thường thì Postgres ĐẨY điều kiện `grp IS NOT NULL` xuống Seq Scan ⇒ cái CASE
    //   `dominantStageScalar` khổng lồ bị tính **HAI LẦN cho MỖI dòng** (1 lần ở Filter, 1 lần ở
    //   SELECT) — plan cũ: `Buffers: shared hit=604969` cho vỏn vẹn 2090 phần in.
    //   `MATERIALIZED` chặn đẩy điều kiện ⇒ tính đúng 1 lần/dòng. Đo prod: **2383ms → 1078ms**,
    //   kết quả GIỐNG HỆT (đã đối chiếu từng nhóm). ĐỪNG gỡ từ khóa này.
    const sql = `WITH x AS MATERIALIZED (
        SELECT pin.id AS phan_in_id, mh.id AS ma_hang_id, dh.id AS don_hang_id, ${CP_GROUP_CASE} AS grp
          FROM phan_in pin JOIN ma_hang mh ON mh.id = pin.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id
         WHERE pin.dang_hoat_dong)
      SELECT grp, count(DISTINCT phan_in_id)::int AS phan, count(DISTINCT ma_hang_id)::int AS ma, count(DISTINCT don_hang_id)::int AS don
        FROM x WHERE grp IS NOT NULL GROUP BY grp`;
    const { rows } = await query(sql.replace(/\s+/g, ' ').trim());
    return Object.fromEntries(rows.map((r) => [r.grp, r]));
  });
}
const cpGroupAt = (cpMa, level) => async () => {
  const g = await cpGroupCounts();
  return (g[cpMa] && g[cpMa][level]) || 0;
};

// Helper: lấy 1 số vô hướng từ 1 câu SQL trả về cột `v`.
async function scalar(sql) {
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim());
  const v = rows[0] ? rows[0].v : 0;
  return v == null ? 0 : Number(v);
}

// Helper: lấy 1 CHUỖI (text) từ SQL trả cột `v` — cho metric kiểu ngày/giờ/văn bản.
async function scalarText(sql) {
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim());
  return rows[0] && rows[0].v != null ? String(rows[0].v) : '';
}

// Ngày hôm nay theo giờ VN (dùng chung cho mọi lọc "hôm nay").
const VN_TODAY = "(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date";
// Lọc "hôm nay" cho cột TIMESTAMPTZ.
const TODAY_TS = (col) => `(${col} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = ${VN_TODAY}`;
// Lọc "hôm nay" cho cột DATE.
const TODAY_DT = (col) => `${col} = ${VN_TODAY}`;
// Ngày cụ thể của ô metric `theo_ngay` (xem `khoaMetric`); 'HOM_NAY' / trống ⇒ hôm nay.
const NGAY_METRIC_RE = /^\d{4}-\d{2}-\d{2}$/;

// Đếm ket_qua_checkpoint DAT hôm nay cho 1 mã checkpoint (mức phần in).
// ⚠⚠ LOẠI phần in do HỆ THỐNG tự xác nhận READY (ERP `KTCankiemtra=0`) — người dùng chốt 19/08/2026.
//   CHỈ áp cho 4 checkpoint của trạm READY; các trạm khác không liên quan. Xem `utils/tech.js`.
const CP_READY = ['KHUON', 'FILM', 'MUC', 'QC_XAC_NHAN'];
const cpDoneToday = (maCp) => {
  const locTuDong = CP_READY.includes(maCp) ? ` AND ${khongReadyTuDongSql('kq.phan_in_id')}` : '';
  return `SELECT count(*)::numeric AS v FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id = kq.checkpoint_id
   WHERE cp.ma_checkpoint = '${maCp}' AND kq.trang_thai = 'DAT' AND ${TODAY_TS('kq.tg_xac_nhan')}${locTuDong}`;
};

// Đếm phần in đang HOẠT ĐỘNG, CHƯA QC-READY và CHƯA xác nhận mã checkpoint `maCp` (đang chờ mục đó).
// KHUON: bỏ khách II/AD (Khuôn không bắt buộc nên không tính là "chờ khuôn").
const readyChoCp = (maCp) => {
  // 16/11/2026: + yêu cầu KT của công đoạn Ép/Logo theo tính chất in (`tech.ktYcSql`) — mục không bắt buộc thì không "chờ".
  const yc = ktYcSql('pin.id');
  const khuonExtra = (maCp === 'KHUON' || maCp === 'FILM') // khách gia công II/AD miễn cả Khuôn lẫn Film
    ? ` AND (SELECT kh.ten_khach_hang FROM ma_hang mh JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id WHERE mh.id = pin.ma_hang_id) NOT IN (${KHUON_OPT_SQL_LIST})
        AND ${yc} NOT IN ('MUC','KHONG')${maCp === 'FILM' ? " AND pin.luong_sx IS DISTINCT FROM 'LOGO'" : ''}`
    : (maCp === 'MUC' ? ` AND ${yc} NOT IN ('KHUON','KHONG')` : '');
  // ⚠⚠ THEO ĐỢT VẢI (25/09/2026): phần in CÒN ĐỢT ĐANG CHỜ ở READY (đã lên READY, chưa release) mà
  //   đợt đó chưa xác nhận mục — ĐÚNG luật `dotMucDatSql` của màn READY + nguồn "Open chờ <mục>".
  //   Bản cũ đọc dòng TỔNG ⇒ đợt 1 đã xác nhận thì đợt 2 mới về không được đếm là "chờ".
  return `SELECT count(*)::numeric AS v FROM phan_in pin WHERE pin.dang_hoat_dong
     AND EXISTS (SELECT 1 FROM dot_vai_ve zdm WHERE zdm.phan_in_id = pin.id
       AND zdm.trang_thai NOT IN ('DA_GOP','DA_HUY') AND zdm.tg_chuyen_ready IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai zlm JOIN lenh_san_xuat zlsm ON zlsm.id = zlm.lenh_san_xuat_id
                       WHERE zlm.dot_vai_ve_id = zdm.id AND zlsm.trang_thai <> 'HUY')
       AND NOT ${dotMucDatSql('zdm', 'pin.id', maCp)})
     AND ${khongReadyTuDongSql('pin.id')}${khuonExtra}`;
};

// Đếm đợt vải đang ở 1 trạm hiện tại (ton_tram) theo mã trạm (cần migration 029 mới có dữ liệu).
const tonTram = (maTram) =>
  `SELECT count(*)::numeric AS v FROM ton_tram tt JOIN tram tr ON tr.id = tt.tram_id
   WHERE tt.dot_vai_ve_id IS NOT NULL AND tr.ma_tram = '${maTram}'`;

// mỗi def: { ma, ten, mo_ta, nhom, don_vi, kieu?, run() }
const DEFS = [
  // ---------- THỜI GIAN HIỆN TẠI (text — tự cập nhật mỗi lần render) ----------
  { ma: 'NGAY_GIO_HIEN_TAI', ten: 'Ngày giờ hiện tại', nhom: 'Thời gian hiện tại', don_vi: 'giờ VN', kieu: 'text',
    mo_ta: 'Ngày giờ hiện tại (giờ VN), dạng DD/MM/YYYY HH:mm. Tự cập nhật mỗi lần Xem trước / Xuất.',
    run: () => scalarText(`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI') AS v`) },
  { ma: 'NGAY_HIEN_TAI', ten: 'Ngày hiện tại', nhom: 'Thời gian hiện tại', don_vi: 'giờ VN', kieu: 'text',
    mo_ta: 'Ngày hiện tại (giờ VN), dạng DD/MM/YYYY. Tự cập nhật mỗi lần Xem trước / Xuất.',
    run: () => scalarText(`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS v`) },
  { ma: 'GIO_HIEN_TAI', ten: 'Giờ hiện tại', nhom: 'Thời gian hiện tại', don_vi: 'giờ VN', kieu: 'text',
    mo_ta: 'Giờ:phút hiện tại (giờ VN), dạng HH:mm. Tự cập nhật mỗi lần Xem trước / Xuất.',
    run: () => scalarText(`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'HH24:MI') AS v`) },

  // ---------- ĐƠN HÀNG (hôm nay) ----------
  { ma: 'SO_DON_HOM_NAY', ten: 'Số đơn hàng hôm nay', nhom: 'Đơn hàng (hôm nay)', don_vi: 'đơn',
    mo_ta: 'Số đơn hàng tạo trong hôm nay (giờ VN).',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM don_hang WHERE ${TODAY_TS('created_date')}`) },
  { ma: 'SO_MA_HANG_HOM_NAY', ten: 'Số mã hàng hôm nay', nhom: 'Đơn hàng (hôm nay)', don_vi: 'mã',
    mo_ta: 'Số mã hàng tạo trong hôm nay (giờ VN).',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM ma_hang WHERE ${TODAY_TS('created_date')}`) },
  { ma: 'SO_PHAN_IN_HOM_NAY', ten: 'Số phần in hôm nay', nhom: 'Đơn hàng (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in tạo trong hôm nay (giờ VN).',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM phan_in WHERE ${TODAY_TS('created_date')}`) },
  { ma: 'TONG_SL_DON_HOM_NAY', ten: 'Tổng SL đặt (phần in hôm nay)', nhom: 'Đơn hàng (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL đặt của phần in tạo hôm nay (sum phan_in.so_luong_don_hang).',
    run: () => scalar(`SELECT COALESCE(sum(so_luong_don_hang),0)::numeric AS v FROM phan_in WHERE ${TODAY_TS('created_date')}`) },

  // ---------- ĐƠN HÀNG (tổng) ----------
  { ma: 'SO_DON_TONG', ten: 'Tổng số đơn hàng', nhom: 'Đơn hàng (tổng)', don_vi: 'đơn',
    mo_ta: 'Tổng số đơn hàng hiện có (lũy kế, không theo thời gian).',
    run: () => scalar('SELECT count(*)::numeric AS v FROM don_hang') },
  { ma: 'SO_MA_HANG_TONG', ten: 'Tổng số mã hàng', nhom: 'Đơn hàng (tổng)', don_vi: 'mã',
    mo_ta: 'Tổng số mã hàng hiện có (lũy kế).',
    run: () => scalar('SELECT count(*)::numeric AS v FROM ma_hang') },
  { ma: 'SO_PHAN_IN_TONG', ten: 'Tổng số phần in', nhom: 'Đơn hàng (tổng)', don_vi: 'phần',
    mo_ta: 'Tổng số phần in hiện có (lũy kế).',
    run: () => scalar('SELECT count(*)::numeric AS v FROM phan_in') },
  { ma: 'TONG_SL_DON_TONG', ten: 'Tổng SL đơn hàng (SLĐH lũy kế)', nhom: 'Đơn hàng (tổng)', don_vi: 'pcs',
    mo_ta: 'Tổng SL đặt của các phần in đang hoạt động (sum phan_in.so_luong_don_hang) — lũy kế, không theo thời gian.',
    run: () => scalar('SELECT COALESCE(sum(so_luong_don_hang),0)::numeric AS v FROM phan_in WHERE dang_hoat_dong') },

  // ---------- VẢI VỀ (hôm nay) ----------
  { ma: 'SO_DOT_VAI_HOM_NAY', ten: 'Số đợt vải về hôm nay', nhom: 'Vải về (hôm nay)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải về theo ngày vải về = hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM dot_vai_ve WHERE ${TODAY_DT('ngay_vai_ve')}`) },
  { ma: 'TONG_SL_VAI_VE_HOM_NAY', ten: 'Tổng SL vải về hôm nay', nhom: 'Vải về (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL vải về (sum so_luong_vai_ve) theo ngày vải về = hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(so_luong_vai_ve),0)::numeric AS v FROM dot_vai_ve WHERE ${TODAY_DT('ngay_vai_ve')}`) },

  // ---------- KỸ THUẬT (hôm nay) ----------
  { ma: 'KHUON_HOM_NAY', ten: 'Khuôn hoàn thành hôm nay', nhom: 'Kỹ thuật (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in được xác nhận KHUÔN (DAT) trong hôm nay.',
    run: () => scalar(cpDoneToday('KHUON')) },
  { ma: 'FILM_HOM_NAY', ten: 'Film hoàn thành hôm nay', nhom: 'Kỹ thuật (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in được xác nhận FILM (DAT) trong hôm nay.',
    run: () => scalar(cpDoneToday('FILM')) },
  { ma: 'MUC_HOM_NAY', ten: 'Mực hoàn thành hôm nay', nhom: 'Kỹ thuật (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in được xác nhận MỰC (DAT) trong hôm nay.',
    run: () => scalar(cpDoneToday('MUC')) },
  { ma: 'HSKT_HOM_NAY', ten: 'HSKT hoàn thành hôm nay', nhom: 'Kỹ thuật (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in được xác nhận HSKT (DAT) trong hôm nay.',
    run: () => scalar(cpDoneToday('HSKT')) },
  { ma: 'READY_KT_DU_HOM_NAY', ten: 'Phần in đủ mục KT hôm nay', nhom: 'Kỹ thuật (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in hoàn tất đủ 3 mục kỹ thuật, với mốc xác nhận mục cuối cùng trong hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM (
      SELECT kq.phan_in_id, max(kq.tg_xac_nhan) AS tgmax,
             bool_or(cp.ma_checkpoint='KHUON') AS hk, bool_or(cp.ma_checkpoint='FILM') AS hf, bool_or(cp.ma_checkpoint='MUC') AS hm
      FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id = kq.checkpoint_id
      WHERE cp.ma_checkpoint IN ('KHUON','FILM','MUC') AND kq.trang_thai = 'DAT'
      GROUP BY kq.phan_in_id
    ) t JOIN phan_in pin ON pin.id = t.phan_in_id JOIN ma_hang mh ON mh.id = pin.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE ${TODAY_TS('t.tgmax')} AND ${techDoneSql('kh.ten_khach_hang', 't.hk', 't.hf', 't.hm', 't.phan_in_id')}`) },
  { ma: 'QC_READY_HOM_NAY', ten: 'Phần in QC-READY hôm nay', nhom: 'Kỹ thuật (hôm nay)', don_vi: 'phần',
    mo_ta: 'Số phần in được QC xác nhận READY (QC_XAC_NHAN=DAT) trong hôm nay.',
    run: () => scalar(cpDoneToday('QC_XAC_NHAN')) },

  // ---------- KỸ THUẬT (hiện tại) — số phần in ĐANG CHỜ từng mục (chưa xác nhận, chưa QC-READY) ----------
  { ma: 'KHUON_CHO', ten: 'Phần in chờ làm khuôn', nhom: 'Kỹ thuật (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in đang hoạt động, chưa QC-READY và CHƯA xác nhận KHUÔN (đang cần làm khuôn).',
    run: () => scalar(readyChoCp('KHUON')) },
  { ma: 'FILM_CHO', ten: 'Phần in chờ làm film', nhom: 'Kỹ thuật (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in đang hoạt động, chưa QC-READY và CHƯA xác nhận FILM (đang cần làm film).',
    run: () => scalar(readyChoCp('FILM')) },
  { ma: 'MUC_CHO', ten: 'Phần in chờ pha mực', nhom: 'Kỹ thuật (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in đang hoạt động, chưa QC-READY và CHƯA xác nhận MỰC (đang cần pha mực).',
    run: () => scalar(readyChoCp('MUC')) },

  // ---------- QA READY (hiện tại) — trạng thái ở bước QC/QA xác nhận READY ----------
  { ma: 'QA_DANG_CHO', ten: 'Đang ở QA (chờ QC xác nhận READY)', nhom: 'QA READY (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in đã ĐỦ mục kỹ thuật (Film/Mực + Khuôn, khách II/AD bỏ Khuôn) nhưng CHƯA được QC/QA xác nhận '
      + 'READY — đang chờ QA ở màn QC READY.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM phan_in pin WHERE pin.dang_hoat_dong
      AND NOT EXISTS (SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id = kq.checkpoint_id
        WHERE kq.phan_in_id = pin.id AND cp.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT')
      AND ${techDoneSqlByPin('pin.id')}`) },
  { ma: 'QA_DA_READY', ten: 'Đã QA xác nhận READY (hiện tại)', nhom: 'QA READY (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in đã được QC/QA xác nhận READY (QC_XAC_NHAN=DAT). Hiện tại (đồng nghĩa "Phần in đã READY"). '
      + 'KHÔNG tính phần in do hệ thống tự xác nhận (ERP KTCankiemtra=0).',
    run: () => scalar(`SELECT count(DISTINCT kq.phan_in_id)::numeric AS v FROM ket_qua_checkpoint kq
      JOIN checkpoint cp ON cp.id = kq.checkpoint_id WHERE cp.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT'
      AND ${khongReadyTuDongSql('kq.phan_in_id')}`) },
  { ma: 'QA_DA_READY_HOM_NAY', ten: 'Đã QA xác nhận READY hôm nay', nhom: 'QA READY (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in được QC/QA xác nhận READY (QC_XAC_NHAN=DAT) trong hôm nay.',
    run: () => scalar(cpDoneToday('QC_XAC_NHAN')) },

  // ---------- READY / DÒNG CHẢY (hiện tại) ----------
  { ma: 'PHAN_DA_READY', ten: 'Phần in đã READY', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in đã hoàn tất READY (có QC_XAC_NHAN=DAT). Hiện tại, không theo thời gian. '
      + 'KHÔNG tính phần in do hệ thống tự xác nhận (ERP KTCankiemtra=0).',
    run: () => scalar(`SELECT count(DISTINCT kq.phan_in_id)::numeric AS v FROM ket_qua_checkpoint kq
      JOIN checkpoint cp ON cp.id = kq.checkpoint_id WHERE cp.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT'
      AND ${khongReadyTuDongSql('kq.phan_in_id')}`) },
  { ma: 'PHAN_CHUA_READY', ten: 'Phần in chưa READY', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'phần',
    mo_ta: 'Số phần in CHƯA hoàn tất READY (chưa có QC_XAC_NHAN=DAT). Hiện tại.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM phan_in pin WHERE NOT EXISTS (
      SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id = kq.checkpoint_id
      WHERE kq.phan_in_id = pin.id AND cp.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT')`) },
  { ma: 'DANG_O_READY', ten: 'Đợt vải đang ở READY', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm READY (ton_tram — cần migration 029).',
    run: () => scalar(tonTram('READY')) },
  { ma: 'DANG_O_TEST_RUN', ten: 'Đợt vải đang ở TEST RUN', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm TEST_RUN (ton_tram).',
    run: () => scalar(tonTram('TEST_RUN')) },
  { ma: 'DANG_O_SAN_XUAT', ten: 'Đợt vải đang sản xuất', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm SAN_XUAT (ton_tram).',
    run: () => scalar(tonTram('SAN_XUAT')) },
  { ma: 'DANG_O_CHO_KHO', ten: 'Đợt vải đang chờ khô', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm CHO_KHO (ton_tram).',
    run: () => scalar(tonTram('CHO_KHO')) },
  { ma: 'DANG_O_KIEM', ten: 'Đợt vải đang ở KIỂM (KCS)', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm KIEM (ton_tram).',
    run: () => scalar(tonTram('KIEM')) },
  { ma: 'DANG_O_SUA', ten: 'Đợt vải đang ở SỬA', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm SUA (ton_tram).',
    run: () => scalar(tonTram('SUA')) },
  { ma: 'DANG_O_OQC', ten: 'Đợt vải đang ở OQC', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải hiện đang ở trạm OQC (ton_tram).',
    run: () => scalar(tonTram('OQC')) },
  { ma: 'DANG_NGHEN', ten: 'Đang nghẽn (quá SLA)', nhom: 'READY / dòng chảy (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Số đợt vải đang ở 1 trạm quá thời gian SLA (now - tg_vao > SLA trạm). Cần migration 029 + SLA.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM ton_tram tt JOIN tram tr ON tr.id = tt.tram_id
      WHERE tt.dot_vai_ve_id IS NOT NULL AND tr.thoi_gian_quy_dinh_phut > 0
        AND EXTRACT(EPOCH FROM (now() - tt.tg_vao))/60 > ${slaPhutTheoMaSql('tr.ma_tram', 'tt.tg_vao', 'tr.thoi_gian_quy_dinh_phut')}`) },

  // ---------- SẢN XUẤT (hôm nay) ----------
  { ma: 'SL_IN_HOM_NAY', ten: 'Tổng SL in hôm nay', nhom: 'Sản xuất (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL đã in (sum tem.so_luong, loại tem HUY) theo ngày tạo tem = hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(so_luong),0)::numeric AS v FROM tem WHERE trang_thai <> 'HUY' AND ${TODAY_TS('created_date')}`) },
  { ma: 'SO_TEM_IN_HOM_NAY', ten: 'Số tem in hôm nay', nhom: 'Sản xuất (hôm nay)', don_vi: 'tem',
    mo_ta: 'Số tem đã in (loại HUY) tạo trong hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM tem WHERE trang_thai <> 'HUY' AND ${TODAY_TS('created_date')}`) },
  { ma: 'PHIEU_BAT_DAU_HOM_NAY', ten: 'Phiếu SX bắt đầu hôm nay', nhom: 'Sản xuất (hôm nay)', don_vi: 'phiếu',
    mo_ta: 'Số phiếu sản xuất tạo (bắt đầu chạy) trong hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM phieu_san_xuat WHERE ${TODAY_TS('created_date')}`) },
  { ma: 'PHIEU_HOAN_TAT_HOM_NAY', ten: 'Phiếu SX hoàn tất hôm nay', nhom: 'Sản xuất (hôm nay)', don_vi: 'phiếu',
    mo_ta: 'Số phiếu sản xuất HOÀN TẤT cập nhật trong hôm nay (trang_thai=HOAN_TAT).',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM phieu_san_xuat WHERE trang_thai = 'HOAN_TAT' AND ${TODAY_TS('COALESCE(updated_date, created_date)')}`) },
  { ma: 'PHUT_NGUNG_CHUYEN_HOM_NAY', ten: 'Số phút ngừng chuyền hôm nay', nhom: 'Sản xuất (hôm nay)', don_vi: 'phút',
    mo_ta: 'Tổng số phút ngừng chuyền (sum ngung_chuyen.so_phut) bắt đầu ngừng trong hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(so_phut),0)::numeric AS v FROM ngung_chuyen WHERE trang_thai <> 'HUY' AND ${TODAY_TS('tg_bd_ngung')}`) },

  // ---------- SẢN XUẤT (hiện tại) ----------
  { ma: 'TEM_DANG_PHOI', ten: 'Tem đang phơi', nhom: 'Sản xuất (hiện tại)', don_vi: 'tem',
    mo_ta: 'Số tem đang phơi hiện tại (tem_xe_phoi trang_thai=DANG_PHOI).',
    run: () => scalar("SELECT count(*)::numeric AS v FROM tem_xe_phoi WHERE trang_thai = 'DANG_PHOI'") },
  { ma: 'PHIEU_DANG_CHAY', ten: 'Phiếu SX đang chạy', nhom: 'Sản xuất (hiện tại)', don_vi: 'phiếu',
    mo_ta: 'Số phiếu sản xuất đang chạy hiện tại (trang_thai=DANG_CHAY).',
    run: () => scalar("SELECT count(*)::numeric AS v FROM phieu_san_xuat WHERE trang_thai = 'DANG_CHAY'") },
  { ma: 'LENH_RELEASE_2', ten: 'Lệnh đã Release 2 (chờ SX)', nhom: 'Sản xuất (hiện tại)', don_vi: 'lệnh',
    mo_ta: 'Số lệnh sản xuất đang ở trạng thái RELEASE_2 (sẵn sàng sản xuất).',
    run: () => scalar("SELECT count(*)::numeric AS v FROM lenh_san_xuat WHERE trang_thai = 'RELEASE_2'") },
  { ma: 'LENH_SAN_XUAT', ten: 'Lệnh đang sản xuất', nhom: 'Sản xuất (hiện tại)', don_vi: 'lệnh',
    mo_ta: 'Số lệnh sản xuất đang ở trạng thái SAN_XUAT.',
    run: () => scalar("SELECT count(*)::numeric AS v FROM lenh_san_xuat WHERE trang_thai = 'SAN_XUAT'") },

  // ---------- CHẤT LƯỢNG (hôm nay) ----------
  { ma: 'KCS_DAT_HOM_NAY', ten: 'SL đạt KCS hôm nay', nhom: 'Chất lượng (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL đạt khi KCS (sum kcs.so_luong_dat) trong hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(so_luong_dat),0)::numeric AS v FROM kcs WHERE ${TODAY_TS('created_date')}`) },
  { ma: 'KCS_LOI_HOM_NAY', ten: 'SL lỗi KCS hôm nay', nhom: 'Chất lượng (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL lỗi khi KCS (sum kcs.so_luong_loi) trong hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(so_luong_loi),0)::numeric AS v FROM kcs WHERE ${TODAY_TS('created_date')}`) },
  { ma: 'OQC_DAT_HOM_NAY', ten: 'OQC đạt hôm nay', nhom: 'Chất lượng (hôm nay)', don_vi: 'lần',
    mo_ta: 'Số lần OQC kết quả ĐẠT trong hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM oqc WHERE ket_qua = 'DAT' AND ${TODAY_TS('created_date')}`) },
  { ma: 'OQC_KHONG_DAT_HOM_NAY', ten: 'OQC không đạt hôm nay', nhom: 'Chất lượng (hôm nay)', don_vi: 'lần',
    mo_ta: 'Số lần OQC kết quả KHÔNG ĐẠT trong hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM oqc WHERE ket_qua = 'KHONG_DAT' AND ${TODAY_TS('created_date')}`) },
  { ma: 'LOI_INLINE_HOM_NAY', ten: 'SL lỗi QC in-line hôm nay', nhom: 'Chất lượng (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL lỗi QC in-line (sum qc_in_line.so_luong_loi) trong hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(so_luong_loi),0)::numeric AS v FROM qc_in_line WHERE ${TODAY_TS('created_date')}`) },

  // ---------- GIAO HÀNG (hôm nay) ----------
  { ma: 'PHIEU_GIAO_HOM_NAY', ten: 'Số phiếu giao hôm nay', nhom: 'Giao hàng (hôm nay)', don_vi: 'phiếu',
    mo_ta: 'Số phiếu giao đã giao (DA_GIAO) theo ngày giao = hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM giao_hang WHERE trang_thai = 'DA_GIAO' AND ${TODAY_DT('ngay_giao')}`) },
  { ma: 'SL_GIAO_HOM_NAY', ten: 'Tổng SL giao hôm nay', nhom: 'Giao hàng (hôm nay)', don_vi: 'pcs',
    mo_ta: 'Tổng SL giao (sum giao_hang_tem.so_luong_giao) của phiếu DA_GIAO theo ngày giao = hôm nay.',
    run: () => scalar(`SELECT COALESCE(sum(gt.so_luong_giao),0)::numeric AS v FROM giao_hang_tem gt
      JOIN giao_hang gh ON gh.id = gt.giao_hang_id WHERE gh.trang_thai = 'DA_GIAO' AND ${TODAY_DT('gh.ngay_giao')}`) },
  { ma: 'TEM_GIAO_HOM_NAY', ten: 'Số tem giao hôm nay', nhom: 'Giao hàng (hôm nay)', don_vi: 'tem',
    mo_ta: 'Số tem đã giao (giao_hang_tem của phiếu DA_GIAO) theo ngày giao = hôm nay.',
    run: () => scalar(`SELECT count(*)::numeric AS v FROM giao_hang_tem gt
      JOIN giao_hang gh ON gh.id = gt.giao_hang_id WHERE gh.trang_thai = 'DA_GIAO' AND ${TODAY_DT('gh.ngay_giao')}`) },

  // ---------- TEM (hiện tại, theo trạng thái) ----------
  { ma: 'TEM_CHO_OQC', ten: 'Tem chờ OQC', nhom: 'Tem (hiện tại)', don_vi: 'tem',
    mo_ta: 'Số tem đang ở trạng thái CHO_OQC.',
    run: () => scalar("SELECT count(*)::numeric AS v FROM tem WHERE trang_thai = 'CHO_OQC'") },
  { ma: 'TEM_CHO_SUA', ten: 'Tem chờ sửa', nhom: 'Tem (hiện tại)', don_vi: 'tem',
    mo_ta: 'Số tem đang ở trạng thái CHO_SUA.',
    run: () => scalar("SELECT count(*)::numeric AS v FROM tem WHERE trang_thai = 'CHO_SUA'") },
  { ma: 'TEM_OQC_DAT', ten: 'Tem OQC đạt (chờ giao)', nhom: 'Tem (hiện tại)', don_vi: 'tem',
    mo_ta: 'Số tem đã OQC đạt, sẵn sàng giao (trang_thai=OQC_DAT).',
    run: () => scalar("SELECT count(*)::numeric AS v FROM tem WHERE trang_thai = 'OQC_DAT'") },
  { ma: 'TEM_DA_GIAO', ten: 'Tem đã giao', nhom: 'Tem (hiện tại)', don_vi: 'tem',
    mo_ta: 'Số tem đã giao (trang_thai=DA_GIAO). Lũy kế.',
    run: () => scalar("SELECT count(*)::numeric AS v FROM tem WHERE trang_thai = 'DA_GIAO'") },
];

// ================= HOÀN THÀNH THEO TRẠM & TỔNG THỂ (phần/mã/đơn) =================
// Chuỗi join từ phần in → tem (đợt vải → lệnh → phiếu → tem).
const TEM_CHAIN = `dot_vai_ve dv JOIN lenh_sx_dot_vai lsd ON lsd.dot_vai_ve_id = dv.id
  JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lsd.lenh_san_xuat_id
  JOIN tem t ON t.phieu_san_xuat_id = ps.id`;

// Điều kiện "đã hoàn thành / đi qua" từng trạm (dựa trên trạng thái runtime, KHÔNG cần migration 029).
const PRED = {
  READY: `EXISTS (SELECT 1 FROM ket_qua_checkpoint kq JOIN checkpoint cp ON cp.id = kq.checkpoint_id
            WHERE kq.phan_in_id = pin.id AND cp.ma_checkpoint = 'QC_XAC_NHAN' AND kq.trang_thai = 'DAT')`,
  TEST: `EXISTS (SELECT 1 FROM dot_vai_ve dv JOIN lenh_sx_dot_vai lsd ON lsd.dot_vai_ve_id = dv.id
            JOIN ket_qua_checkpoint kq ON kq.lenh_san_xuat_id = lsd.lenh_san_xuat_id
            JOIN checkpoint cp ON cp.id = kq.checkpoint_id
            WHERE dv.phan_in_id = pin.id AND cp.ma_checkpoint = 'TEST_QA' AND kq.trang_thai = 'DAT')`,
  SANXUAT: `EXISTS (SELECT 1 FROM ${TEM_CHAIN} WHERE dv.phan_in_id = pin.id AND t.trang_thai <> 'HUY')`,
  KCS: `EXISTS (SELECT 1 FROM ${TEM_CHAIN} JOIN kcs k ON k.tem_id = t.id WHERE dv.phan_in_id = pin.id)`,
  OQC: `EXISTS (SELECT 1 FROM ${TEM_CHAIN} WHERE dv.phan_in_id = pin.id AND t.trang_thai IN ('OQC_DAT','DA_GIAO'))`,
  GIAO: `EXISTS (SELECT 1 FROM ${TEM_CHAIN} WHERE dv.phan_in_id = pin.id AND t.trang_thai = 'DA_GIAO')`,
};
// Có phát sinh sản xuất hôm nay (phiếu SX tạo hôm nay).
const PRED_CHAY_HOM_NAY = `EXISTS (SELECT 1 FROM dot_vai_ve dv JOIN lenh_sx_dot_vai lsd ON lsd.dot_vai_ve_id = dv.id
  JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = lsd.lenh_san_xuat_id
  WHERE dv.phan_in_id = pin.id AND ${TODAY_TS('ps.created_date')})`;

const LEVEL_COL = { phan: 'pin.id', ma: 'mh.id', don: 'dh.id' };
// Đếm distinct phần in / mã hàng / đơn hàng thỏa điều kiện.
const countBy = (level, pred) =>
  `SELECT count(DISTINCT ${LEVEL_COL[level]})::numeric AS v
   FROM phan_in pin JOIN ma_hang mh ON mh.id = pin.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id
   WHERE ${pred}`;

const STAGE_LABEL = { READY: 'READY', TEST: 'Test Run', SANXUAT: 'Sản xuất', KCS: 'KCS (kiểm)', OQC: 'OQC', GIAO: 'Giao hàng' };
const LEVELS = [{ k: 'phan', ten: 'phần in', dv: 'phần' }, { k: 'ma', ten: 'mã hàng', dv: 'mã' }, { k: 'don', ten: 'đơn hàng', dv: 'đơn' }];

// Tổng thể HÔM NAY: phần/mã/đơn có phát sinh sản xuất hôm nay.
LEVELS.forEach((lv) => DEFS.push({
  ma: `CHAY_HOM_NAY_${lv.k.toUpperCase()}`,
  ten: `Chạy SX hôm nay — ${lv.ten}`, nhom: 'Tổng thể hôm nay', don_vi: lv.dv,
  mo_ta: `Số ${lv.ten} có phiếu sản xuất tạo trong hôm nay (giờ VN).`,
  run: () => scalar(countBy(lv.k, PRED_CHAY_HOM_NAY)),
}));

// Hoàn thành/đã đi qua từng trạm — theo phần in / mã hàng / đơn hàng.
Object.entries(PRED).forEach(([st, pred]) => LEVELS.forEach((lv) => DEFS.push({
  ma: `HT_${st}_${lv.k.toUpperCase()}`,
  ten: `Đã qua ${STAGE_LABEL[st]} — ${lv.ten}`,
  nhom: `Hoàn thành theo trạm — ${lv.ten}`, don_vi: lv.dv,
  mo_ta: `Số ${lv.ten} đã hoàn thành / đi qua trạm ${STAGE_LABEL[st]} (hiện tại, lũy kế). Chia cho tổng ${lv.ten} (nhóm "Đơn hàng (tổng)") để ra tỉ lệ.`,
  run: () => scalar(countBy(lv.k, pred)),
})));

// ---------- PHẦN IN ĐANG Ở TRẠM (hiện tại) — đếm theo PHẦN IN, nguồn tin cậy như dashboard ----------
const PIN_STAGES = [
  { ma: 'PIN_O_READY', ten: 'Phần in đang ở READY', keys: ['READY_KT', 'READY_QA'] },
  { ma: 'PIN_O_RELEASE_1', ten: 'Phần in đang ở Release 1', keys: ['RELEASE_1'] },
  { ma: 'PIN_O_TEST_RUN', ten: 'Phần in đang ở Test Run', keys: ['TESTRUN_CNSP', 'TESTRUN_QA'] },
  { ma: 'PIN_O_RELEASE_2', ten: 'Phần in đang ở Release 2', keys: ['RELEASE_2'] },
  { ma: 'PIN_O_CHO_SAN_XUAT', ten: 'Phần in chờ sản xuất', keys: ['CHO_SAN_XUAT'] },
  { ma: 'PIN_O_SAN_XUAT', ten: 'Phần in đang sản xuất', keys: ['SAN_XUAT'] },
  { ma: 'PIN_O_CHO_KHO', ten: 'Phần in đang chờ khô', keys: ['CHO_KHO'] },
  { ma: 'PIN_O_KCS', ten: 'Phần in đang ở KCS (kiểm)', keys: ['KCS'] },
  { ma: 'PIN_O_SUA', ten: 'Phần in đang ở Sửa', keys: ['SUA'] },
  { ma: 'PIN_O_OQC', ten: 'Phần in đang ở OQC', keys: ['OQC'] },
  { ma: 'PIN_O_DANG_GIAO', ten: 'Phần in đang chờ giao', keys: ['DANG_GIAO'] },
];
PIN_STAGES.forEach((s) => DEFS.push({
  ma: s.ma, ten: s.ten, nhom: 'Phần in đang ở trạm (hiện tại)', don_vi: 'phần',
  mo_ta: `${s.ten} hiện tại — đếm theo phần in (giai đoạn suy từ trạng thái runtime, khớp dashboard).`,
  run: pinAtStage(s.keys),
}));

// SL ĐƠN HÀNG (SLĐH) đang ở từng trạm — cùng dominant stage với "Phần in đang ở trạm", nhưng CỘNG SL đặt.
PIN_STAGES.forEach((s) => DEFS.push({
  ma: s.ma.replace('PIN_O_', 'SLDON_O_'),
  ten: s.ten.replace('Phần in', 'SL đơn hàng'),
  nhom: 'SL đơn hàng đang ở trạm (hiện tại)', don_vi: 'pcs',
  mo_ta: `Tổng SL đặt (SLĐH = so_luong_don_hang) của phần in đang ở giai đoạn này (dominant stage, khớp ô giai đoạn dashboard).`,
  run: slDonAtStage(s.keys),
}));

// ================= DÒNG CHẢY THEO CHECKPOINT (trả lời: hôm nay vào bao nhiêu, đi tiếp bao nhiêu,
//                    đang đứng bao nhiêu, nghẽn / sắp nghẽn bao nhiêu, kẹt ở đâu) =================
// NGUỒN (cố ý dùng đúng nguồn của dashboard/màn thao tác để KHÔNG ra 2 con số đá nhau):
//   · Vào / Rời hôm nay → **`utils/siSoTram.js` `nguonPhanIn(maTram)`** — mốc SỰ KIỆN nghiệp vụ,
//     cùng nguồn với "sĩ số" hiện ở 11 màn xác nhận.
//   · Đang ở            → `dashboardRepo.stageCounts()` (dominant stage, y hệt ô giai đoạn dashboard).
//   · Nghẽn / sắp nghẽn → `dashboardRepo.flowRows()` + `slaStatus()` (y hệt bản đồ nghẽn dashboard).
// ⚠⚠ **ĐÃ BỎ `lich_su_luan_chuyen` (16/08/2026)** — bảng đó là tracking best-effort và thực tế HỎNG
//   (READY 2038/2038 thiếu mốc vào, OQC/Giao 0 dòng, ghi cuối 14/08) nên "Vào/Rời hôm nay" trả 0 dù
//   xưởng vẫn chạy. Chi tiết đo đạc: DATABASE.md §7. ĐỪNG nối lại vào đây.
const { slaStatus } = require('../../utils/sla');
// flowRows = query nặng → cache dùng chung với datasets.js (1 báo cáo có cả metric nghẽn lẫn khối danh sách).
const { flowRowsCached } = require('./flowCache');

// Đếm đợt vải đang ở trạm `maTram`; `st` = null → đếm hết, 'NGHEN'/'SAP_NGHEN' → lọc theo SLA.
// Cùng 1 nguồn (flowRows) nên LUÔN cộng khớp: Nghẽn + Sắp nghẽn ≤ Đợt đang ở.
const slaCount = (maTram, st) => async () => {
  const rows = await flowRowsCached();
  return rows.filter((r) => r.ma_tram === maTram
    && (st === null || slaStatus(r.phut_da_o, r.sla_phut, r.canh_bao_truoc_phut) === st)).length;
};

// Đếm VÀO/RỜI trạm hôm nay theo mức phần/mã/đơn (1 trạm → không lo cộng dồn substage).
// ⚠⚠⚠ ĐỔI NGUỒN 16/08/2026 — TRƯỚC ĐÂY DÙNG `lich_su_luan_chuyen` VÀ ĐANG TRẢ SỐ RỖNG.
// Đo prod: READY 2038/2038 lượt THIẾU `tg_bd` · SAN_XUAT 14 lượt · KIEM/SUA 2 · OQC+Giao 0 dòng ·
// chỉ 8/14 trạm · lần ghi cuối 14/08 ⇒ mọi metric Vào/Rời hôm nay ra 0 dù xưởng vẫn chạy.
// Nay lấy mốc từ **SỰ KIỆN NGHIỆP VỤ TIN CẬY** qua `utils/siSoTram.js` `nguonPhanIn(maTram)` —
// cùng nguồn với "sĩ số" ở 11 màn xác nhận ⇒ Báo cáo và màn thao tác KHÔNG còn 2 con số đá nhau.
// (Hằng `FLOW_LV`/`FLOW_JOIN` cũ đã gỡ cùng lúc — không còn chỗ dùng.)
const CP_LV = { phan: 'q.phan_in_id', ma: 'mh.id', don: 'dh.id' };
const CP_JOIN = `JOIN phan_in pin ON pin.id = q.phan_in_id
  JOIN ma_hang mh ON mh.id = pin.ma_hang_id JOIN don_hang dh ON dh.id = mh.don_hang_id`;

// Đếm PHẦN/MÃ/ĐƠN theo mốc `tg_vao` (vào trạm) hoặc `tg_ra` (rời trạm) trong hôm nay.
// ⚠ Trạm chưa khai trong `CP_PHAN_IN` → trả 0 tường minh thay vì ném lỗi (metric không được làm sập
//   cả báo cáo); danh sách trạm ở `siSoTram.js`.
const demTheoMoc = (maTram, cot, lv = 'phan') => {
  const src = nguonPhanIn(maTram);
  if (!src) return 'SELECT 0::numeric AS v';
  return `SELECT count(DISTINCT ${CP_LV[lv]})::numeric AS v FROM (${src}) q
    ${lv === 'phan' ? '' : CP_JOIN}
    WHERE q.${cot} IS NOT NULL AND ${TODAY_TS(`q.${cot}`)}`;
};

// Số PHẦN/MÃ/ĐƠN VÀO trạm hôm nay.
const vaoTramHomNay = (maTram, lv = 'phan') => demTheoMoc(maTram, 'tg_vao', lv);

// Số PHẦN/MÃ/ĐƠN RỜI trạm hôm nay (làm xong & đi tiếp).
// ⚠ READY vẫn là mốc `QC_XAC_NHAN` DAT — `CP_PHAN_IN.READY` đã lấy đúng mốc đó, khớp cờ `qc_done`
//   của màn READY và dataset `DS_HOAN_THANH_TRAM`.
const roiTramHomNay = (maTram, lv = 'phan') => demTheoMoc(maTram, 'tg_ra', lv);

// TỔNG SLĐH của phần in RỜI trạm hôm nay — DISTINCT phần in rồi mới sum (1 phần in có thể ra nhiều lượt).
const slDonRoiTramHomNay = (maTram) => {
  const src = nguonPhanIn(maTram);
  if (!src) return 'SELECT 0::numeric AS v';
  return `SELECT COALESCE(sum(x.sldh),0)::numeric AS v FROM (
      SELECT DISTINCT pin.id, pin.so_luong_don_hang AS sldh FROM (${src}) q
      JOIN phan_in pin ON pin.id = q.phan_in_id
      WHERE q.tg_ra IS NOT NULL AND ${TODAY_TS('q.tg_ra')}
    ) x`;
};

// Trạm (checkpoint) đưa vào catalog + map sang key stageCounts (dominant) của dashboard.
// stageCounts tách READY→READY_KT/READY_QA và Test Run→TESTRUN_CNSP/TESTRUN_QA nên phải gộp lại.
const CP_FLOW = [
  { ma: 'READY', ten: 'READY (chuẩn bị KT)', sc: ['READY_KT', 'READY_QA'] },
  { ma: 'RELEASE_1', ten: 'Release 1', sc: ['RELEASE_1'] },
  { ma: 'TEST_RUN', ten: 'Test Run', sc: ['TESTRUN_CNSP', 'TESTRUN_QA'] },
  { ma: 'RELEASE_2', ten: 'Release 2', sc: ['RELEASE_2'] },
  { ma: 'SAN_XUAT', ten: 'Sản xuất', sc: ['CHO_SAN_XUAT', 'SAN_XUAT'] },
  { ma: 'CHO_KHO', ten: 'Chờ khô', sc: ['CHO_KHO'] },
  { ma: 'KIEM', ten: 'KCS (kiểm)', sc: ['KCS'] },
  { ma: 'SUA', ten: 'Sửa', sc: ['SUA'] },
  { ma: 'OQC', ten: 'OQC', sc: ['OQC'] },
  { ma: 'FINISH', ten: 'Hoàn tất', sc: ['DANG_GIAO'] },
];

CP_FLOW.forEach((cp) => {
  const nhom = `Dòng chảy theo checkpoint — ${cp.ten}`;
  DEFS.push(
    { ma: `CP_${cp.ma}_VAO_HOM_NAY`, ten: `${cp.ten}: Vào hôm nay`, nhom, don_vi: 'phần',
      mo_ta: `Số phần in CHUYỂN VÀO checkpoint ${cp.ten} trong hôm nay (giờ VN, theo lịch sử luân chuyển).`,
      run: () => scalar(vaoTramHomNay(cp.ma)) },
    { ma: `CP_${cp.ma}_ROI_HOM_NAY`, ten: `${cp.ten}: Hoàn tất & qua trạm khác hôm nay`, nhom, don_vi: 'phần',
      mo_ta: `Số phần in ĐÃ RỜI checkpoint ${cp.ten} (làm xong, đi tiếp trạm sau) trong hôm nay.`,
      run: () => scalar(roiTramHomNay(cp.ma)) },
    { ma: `CP_${cp.ma}_DANG_O`, ten: `${cp.ten}: Đang ở checkpoint (phần in)`, nhom, don_vi: 'phần',
      mo_ta: `Số PHẦN IN hiện đang ở checkpoint ${cp.ten} — dominant stage, KHỚP ô giai đoạn của dashboard.`
        + ' ⚠ Khác đơn vị với "Nghẽn/Sắp nghẽn" (đếm ĐỢT VẢI): muốn 1 hàng cộng khớp thì dùng'
        + ' "Đang ở checkpoint (đợt vải)" thay cho ô này.',
      run: pinAtStage(cp.sc) },
    { ma: `CP_${cp.ma}_DOT_DANG_O`, ten: `${cp.ten}: Đang ở checkpoint (đợt vải)`, nhom, don_vi: 'đợt',
      mo_ta: `Số ĐỢT VẢI hiện đang ở checkpoint ${cp.ten}. Cùng nguồn với Nghẽn/Sắp nghẽn nên LUÔN cộng khớp:`
        + ' Nghẽn + Sắp nghẽn + đúng hạn = ô này.',
      run: slaCount(cp.ma, null) },
    { ma: `CP_${cp.ma}_NGHEN`, ten: `${cp.ten}: Nghẽn (quá SLA)`, nhom, don_vi: 'đợt',
      mo_ta: `Số ĐỢT VẢI đang kẹt ở ${cp.ten} QUÁ thời gian SLA của trạm (khớp bản đồ nghẽn dashboard).`,
      run: slaCount(cp.ma, 'NGHEN') },
    { ma: `CP_${cp.ma}_SAP_NGHEN`, ten: `${cp.ten}: Sắp nghẽn`, nhom, don_vi: 'đợt',
      mo_ta: `Số ĐỢT VẢI ở ${cp.ten} sắp quá SLA (đã vào ngưỡng cảnh báo trước của trạm).`,
      run: slaCount(cp.ma, 'SAP_NGHEN') },
  );
  // Biến thể theo ĐƠN HÀNG / MÃ HÀNG cho Vào / Rời (hoàn thành) hôm nay + Đang ở (phần in đã có sẵn ở trên).
  [['ma', 'mã hàng', 'mã'], ['don', 'đơn hàng', 'đơn']].forEach(([lv, ten, dv]) => {
    DEFS.push(
      { ma: `CP_${cp.ma}_VAO_HOM_NAY_${lv.toUpperCase()}`, ten: `${cp.ten}: Vào hôm nay (${ten})`, nhom, don_vi: dv,
        mo_ta: `Số ${ten} có phần in CHUYỂN VÀO checkpoint ${cp.ten} trong hôm nay (giờ VN).`,
        run: () => scalar(vaoTramHomNay(cp.ma, lv)) },
      { ma: `CP_${cp.ma}_ROI_HOM_NAY_${lv.toUpperCase()}`, ten: `${cp.ten}: Hoàn tất & qua trạm khác hôm nay (${ten})`, nhom, don_vi: dv,
        mo_ta: `Số ${ten} có phần in ĐÃ RỜI checkpoint ${cp.ten} (làm xong, đi tiếp) trong hôm nay.`,
        run: () => scalar(roiTramHomNay(cp.ma, lv)) },
      { ma: `CP_${cp.ma}_DANG_O_${lv.toUpperCase()}`, ten: `${cp.ten}: Đang ở checkpoint (${ten})`, nhom, don_vi: dv,
        mo_ta: `Số ${ten} có phần in hiện đang ở checkpoint ${cp.ten} (dominant stage, khớp dashboard).`
          + ' Đếm DISTINCT theo nhóm checkpoint (không cộng dồn substage).',
        run: cpGroupAt(cp.ma, lv) },
    );
  });
});

// ---------- TEST RUN HÔM NAY (08/10/2026) — đơn / mã / phần in / lệnh: Tổng · Đã test xong · Còn chờ ----------
// Cùng tập với danh sách `DS_TEST_RUN` (chờ test = hàng đợi màn Test Run + đã QA xác nhận hôm nay) — luật ở
// `./testRunHomNay.js`. Tổng = Đã test xong + Còn chờ ⇒ % = ô "đã test" / ô "tổng" bằng công thức.
// ⚠ `theo_ngay: true` — ô metric chọn được NGÀY (trình thiết kế) + ô Ngày ở "Báo cáo của tôi" đè được; `run({ngay})`
//   nhận 'YYYY-MM-DD' (thiếu ⇒ hôm nay). Ngày cũ dựng lại từ khoảng vào/ra trạm (`testRunHomNay.demTheoNgay`).
const testRunTheoNgayCached = (ngay) => {
  const d = NGAY_METRIC_RE.test(String(ngay || '')) ? String(ngay) : 'HOM_NAY';
  return nhoNang(`testRun:${d}`, () => require('./testRunHomNay').demTheoNgay(d === 'HOM_NAY' ? null : d));
};
[['don', 'đơn hàng', 'đơn'], ['ma', 'mã hàng', 'mã'], ['phan', 'phần in', 'phần'], ['lenh', 'lệnh SX', 'lệnh']]
  .forEach(([k, ten, dv]) => {
    const nhom = 'Test Run hôm nay (chọn được ngày)';
    const ngayNote = ' Ô này chọn được NGÀY: ngày cũ = Tổng là hàng có mặt ở Test Run trong ngày đó, Còn chờ là tồn cuối ngày.';
    DEFS.push(
      { ma: `TR_HN_${k.toUpperCase()}_TONG`, ten: `Test Run: Tổng ${ten}`, nhom, don_vi: dv, theo_ngay: true, nhan_ngay: 'Ngày test',
        mo_ta: `Số ${ten} phải test hôm nay = đang chờ ở màn Test Run + đã QA xác nhận test hôm nay. = Đã test xong + Còn chờ.${ngayNote}`,
        run: async ({ ngay } = {}) => (await testRunTheoNgayCached(ngay))[k].tong },
      { ma: `TR_HN_${k.toUpperCase()}_DA`, ten: `Test Run: ${ten} đã test xong`, nhom, don_vi: dv, theo_ngay: true, nhan_ngay: 'Ngày test',
        mo_ta: `Số ${ten} đã QA xác nhận test hôm nay (Đạt hoặc In không đạt có owner cho IN) và không còn lệnh nào chờ test.${ngayNote}`,
        run: async ({ ngay } = {}) => (await testRunTheoNgayCached(ngay))[k].da },
      { ma: `TR_HN_${k.toUpperCase()}_CHO`, ten: `Test Run: ${ten} còn chờ test`, nhom, don_vi: dv, theo_ngay: true, nhan_ngay: 'Ngày test',
        mo_ta: `Số ${ten} còn ít nhất 1 lệnh đang chờ ở màn Test Run hôm nay (kể cả lệnh test lỗi đang chờ kỹ thuật).${ngayNote}`,
        run: async ({ ngay } = {}) => (await testRunTheoNgayCached(ngay))[k].cho },
    );
  });

// ---------- TEST RUN THEO NGÀY SẢN XUẤT KẾ HOẠCH (08/10/2026) — `testRunHomNay.demTheoNgayKh` ----------
// Ngày của ô = NGÀY SX KẾ HOẠCH của lệnh (không phải ngày test): lệnh ngày D đang chờ ở màn Test Run + lệnh ngày D
//   đã QA xác nhận (test ngày nào cũng được). Tình trạng HIỆN TẠI. Tổng = Đã test xong + Còn chờ.
const testRunKhCached = (ngay) => {
  const d = NGAY_METRIC_RE.test(String(ngay || '')) ? String(ngay) : 'HOM_NAY';
  return nhoNang(`testRunKh:${d}`, () => require('./testRunHomNay').demTheoNgayKh(d === 'HOM_NAY' ? null : d));
};
[['don', 'đơn hàng', 'đơn'], ['ma', 'mã hàng', 'mã'], ['phan', 'phần in', 'phần'], ['lenh', 'lệnh SX', 'lệnh']]
  .forEach(([k, ten, dv]) => {
    const nhom = 'Test Run theo ngày SX kế hoạch (chọn được ngày)';
    const chung = { nhom, don_vi: dv, theo_ngay: true, nhan_ngay: 'Ngày SX kế hoạch' };
    const note = ' Ngày của ô = NGÀY SẢN XUẤT KẾ HOẠCH của lệnh (Hôm nay = lệnh kế hoạch hôm nay); tình trạng hiện tại.'
      + ' Lệnh kế hoạch ngày khác dù đang nằm ở màn Test Run KHÔNG tính.';
    DEFS.push(
      { ...chung, ma: `TR_KH_${k.toUpperCase()}_TONG`, ten: `Test Run theo ngày SX KH: Tổng ${ten}`,
        mo_ta: `Số ${ten} có lệnh kế hoạch ngày đó phải test = đang chờ ở màn Test Run + đã QA xác nhận test. = Đã test xong + Còn chờ.${note}`,
        run: async ({ ngay } = {}) => (await testRunKhCached(ngay))[k].tong },
      { ...chung, ma: `TR_KH_${k.toUpperCase()}_DA`, ten: `Test Run theo ngày SX KH: ${ten} đã test xong`,
        mo_ta: `Số ${ten} có mọi lệnh kế hoạch ngày đó đã QA xác nhận test (Đạt hoặc In không đạt có owner cho IN).${note}`,
        run: async ({ ngay } = {}) => (await testRunKhCached(ngay))[k].da },
      { ...chung, ma: `TR_KH_${k.toUpperCase()}_CHO`, ten: `Test Run theo ngày SX KH: ${ten} còn chờ test`,
        mo_ta: `Số ${ten} còn ít nhất 1 lệnh kế hoạch ngày đó đang chờ ở màn Test Run (kể cả test lỗi chờ kỹ thuật).${note}`,
        run: async ({ ngay } = {}) => (await testRunKhCached(ngay))[k].cho },
    );
  });

// ---------- SL ĐƠN HÀNG XÁC NHẬN HÔM NAY (theo trạm) — Σ SLĐH phần in RỜI/hoàn tất trạm trong ngày ----------
CP_FLOW.forEach((cp) => DEFS.push({
  ma: `SLDON_XN_${cp.ma}`,
  ten: `SL đơn hàng ${cp.ten} — xác nhận hôm nay`,
  nhom: 'SL đơn hàng xác nhận hôm nay (theo trạm)', don_vi: 'pcs',
  mo_ta: `Tổng SL đặt (SLĐH = so_luong_don_hang) của phần in ĐÃ xác nhận/hoàn tất checkpoint ${cp.ten} trong hôm nay (giờ VN). `
    + 'READY dùng mốc QC xác nhận (tin cậy); trạm khác dùng lịch sử luân chuyển (best-effort).',
  run: () => scalar(slDonRoiTramHomNay(cp.ma)),
}));

// ---------- ĐIỂM NGHẼN (text) — "kẹt ở đâu, vì sao" ----------
DEFS.push(
  { ma: 'DIEM_NGHEN_NANG_NHAT', ten: 'Điểm nghẽn nặng nhất', nhom: 'Điểm nghẽn (hiện tại)', don_vi: 'trạm', kieu: 'text',
    mo_ta: 'Checkpoint đang nghẽn nhiều nhất + số đợt đang quá SLA. Không có nghẽn → "OK." (giống cột "Điểm nghẽn" của báo cáo giấy).',
    run: async () => {
      const rows = await flowRowsCached();
      const dem = {};
      rows.forEach((r) => {
        if (slaStatus(r.phut_da_o, r.sla_phut, r.canh_bao_truoc_phut) !== 'NGHEN') return;
        const k = r.ten_tram || r.ma_tram;
        dem[k] = (dem[k] || 0) + 1;
      });
      const top = Object.entries(dem).sort((a, b) => b[1] - a[1])[0];
      return top ? `${top[0]} (${top[1]} đợt quá SLA)` : 'OK.';
    } },
  { ma: 'TONG_NGHEN_MOI_TRAM', ten: 'Tổng nghẽn (mọi checkpoint)', nhom: 'Điểm nghẽn (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Tổng số đợt vải đang quá SLA trên TOÀN BỘ dòng chảy.',
    run: async () => (await flowRowsCached())
      .filter((r) => slaStatus(r.phut_da_o, r.sla_phut, r.canh_bao_truoc_phut) === 'NGHEN').length },
  { ma: 'TONG_SAP_NGHEN_MOI_TRAM', ten: 'Tổng sắp nghẽn (mọi checkpoint)', nhom: 'Điểm nghẽn (hiện tại)', don_vi: 'đợt',
    mo_ta: 'Tổng số đợt vải sắp quá SLA trên TOÀN BỘ dòng chảy.',
    run: async () => (await flowRowsCached())
      .filter((r) => slaStatus(r.phut_da_o, r.sla_phut, r.canh_bao_truoc_phut) === 'SAP_NGHEN').length },
);

const BY_MA = Object.fromEntries(DEFS.map((d) => [d.ma, d]));

// Danh mục cho FE (không kèm hàm run).
function catalog() {
  return DEFS.map(({ run, ...d }) => ({ ...d, kieu: d.kieu || 'so' }));
}

// KHÓA GIÁ TRỊ của 1 ô metric: metric `theo_ngay` + ngày cụ thể 'YYYY-MM-DD' ⇒ `MA@YYYY-MM-DD`; còn lại (hôm nay
//   / metric không theo ngày) ⇒ chính `MA` — báo cáo cũ + biểu đồ nguồn metric đọc khóa cũ, không đổi gì.
function khoaMetric(ma, ngay) {
  return BY_MA[ma] && BY_MA[ma].theo_ngay && NGAY_METRIC_RE.test(String(ngay || '')) ? `${ma}@${ngay}` : ma;
}

// Tính giá trị cho 1 tập metric (chỉ metric được dùng) → { khóa: value }. Giá trị realtime.
// Mỗi phần tử là MÃ (hôm nay/hiện tại) hoặc `{ ma, ngay }` (ô metric có chọn ngày — xem `khoaMetric`).
async function compute(maList) {
  const viec = new Map();
  (maList || []).forEach((x) => {
    const ma = typeof x === 'string' ? x : x && x.ma;
    if (!BY_MA[ma]) return;
    const khoa = khoaMetric(ma, typeof x === 'string' ? null : x.ngay);
    if (!viec.has(khoa)) viec.set(khoa, { ma, ngay: khoa === ma ? null : khoa.slice(ma.length + 1) });
  });
  const results = await Promise.all([...viec].map(async ([khoa, { ma, ngay }]) => {
    try { return [khoa, await BY_MA[ma].run(ngay ? { ngay } : {})]; }
    catch (e) { return [khoa, { loi: e.message }]; }
  }));
  return Object.fromEntries(results);
}

module.exports = { catalog, compute, BY_MA, khoaMetric };

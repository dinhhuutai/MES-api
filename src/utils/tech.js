'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// MỤC KỸ THUẬT READY THEO KHÁCH HÀNG (dùng chung service + các query build SQL).
//
// LUẬT HIỆN HÀNH (16/12/2026 người dùng chốt — thay luật 14/08 "Khuôn kéo theo Film"):
//   · Khách THƯỜNG, công đoạn In → cần **Khuôn + Film + Mực**, mỗi mục xác nhận RIÊNG (Khuôn không còn tự đặt Film).
//   · Khách GIA CÔNG (`KHUON_OPTIONAL_KH`) → chỉ cần **Mực** (miễn Khuôn lẫn Film).
//   · Công đoạn Ép/Logo → theo tính chất in (`kt_yeu_cau`), KHÔNG có Film.
//   Film / Khuôn là 2 điều kiện độc lập ⇒ hủy Khuôn thì đợt chưa đủ KT dù Film còn DAT (không có lỗ hổng "QC duyệt lại khi
//   chưa làm lại khuôn"). Trả về READY chỉ hủy đúng mục được chọn — Film giữ nguyên nếu không chọn.
//   Nhãn PHIM CŨ / PHIM MỚI theo giờ xác nhận Film: `utils/phimCuMoi.js`.
//
// ⚠ KHÔNG dùng "đếm ≥ N" (sẽ sai khi khách gia công có Khuôn+Film mà thiếu Mực).
// SQL trả về gộp 1 dòng được (IPS-safe) — không đặt comment `-- …` trong chuỗi SQL.
// ─────────────────────────────────────────────────────────────────────────────

// Khách hàng HÀNG GIA CÔNG — KHÔNG bắt buộc Khuôn lẫn Film.
// Khớp theo `khach_hang.ten_khach_hang` (ERP set ma=ten).
const KHUON_OPTIONAL_KH = ['II', 'AD'];

// Danh sách literal an toàn cho SQL ('II','AD') — hằng code, không phải input người dùng.
const KHUON_OPT_SQL_LIST = KHUON_OPTIONAL_KH.map((k) => `'${k}'`).join(',');

function isKhuonOptional(tenKhach) {
  return KHUON_OPTIONAL_KH.includes(String(tenKhach || '').trim());
}
// Tên gọi rõ nghĩa hơn cho luật mới (cùng một danh sách khách).
const laHangGiaCong = isKhuonOptional;

// Mục kỹ thuật CẦN thiết theo khách (JS side — cho FE/service dựng nhãn "/N").
// Khách gia công miễn Khuôn + Film. (Luật chung công đoạn In — công đoạn Ép/Logo dùng `ktCan`.)
function requiredTechItems(tenKhach) {
  return isKhuonOptional(tenKhach) ? ['MUC'] : ['KHUON', 'FILM', 'MUC'];
}

// Có hiện mục/cột Film cho khách này không (FE + Excel). Khách gia công: ẩn hẳn.
function hienFilm(tenKhach) {
  return !isKhuonOptional(tenKhach);
}

// ─────────────────────────────────────────────────────────────────────────────
// YÊU CẦU KỸ THUẬT CỦA CÔNG ĐOẠN ÉP/LOGO THEO TÍNH CHẤT IN (mig 133, 16/11/2026 — người dùng chốt).
//   `tinh_chat_in.kt_yeu_cau` = KHUON_MUC (mặc định = luật chung) · KHUON (chỉ Khuôn) · MUC (chỉ Mực) · KHONG (không qua KT:
//   KT coi như xong ngay, đi thẳng hàng đợi QC — QA vẫn xác nhận). Ép/Logo KHÔNG có Film (giao diện ẩn mục Film).
//   Áp cho CÔNG ĐOẠN ÉP/LOGO: phần in luồng LOGO + đợt Ép của phần in kiếng ủi (`ep` / `dotEpSql`) — cùng bộ checklist chung.
//   Công đoạn in / phần in thường giữ luật chung. Khách gia công II/AD vẫn miễn Khuôn ở mọi cấu hình.
//   Chưa chạy mig 133 / tính chất chưa có dòng ⇒ KHUON_MUC (đọc qua `to_jsonb`).
// ─────────────────────────────────────────────────────────────────────────────
const KT_YC = ['KHUON_MUC', 'KHUON', 'MUC', 'KHONG'];
const KT_YC_MAC_DINH = 'KHUON_MUC';
const chuanKtYc = (v) => (KT_YC.includes(v) ? v : KT_YC_MAC_DINH);
// Mục KT phải bấm (JS) theo khách + yêu cầu của công đoạn. `hskt` = công đoạn này phải "Xác nhận HSKT" (`ktHsktSql`).
//   `ep` = công đoạn Ép/Logo (không có Film). Film bắt buộc khi cần Khuôn ở công đoạn In (16/12/2026).
function ktCan(tenKhach, ktYc = KT_YC_MAC_DINH, hskt = false, ep = false) {
  const y = chuanKtYc(ktYc);
  const khuon = !isKhuonOptional(tenKhach) && (y === 'KHUON_MUC' || y === 'KHUON');
  return {
    khuon,
    film: khuon && !ep,
    muc: y === 'KHUON_MUC' || y === 'MUC',
    hskt: !!hskt,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// XÁC NHẬN HSKT CỦA CÔNG ĐOẠN ÉP/LOGO (mig 134, 16/11/2026 — người dùng chốt "tính chất in có ép thì thêm xác nhận HSKT,
//   có cài đặt bật tắt"). Mục KT thứ 3 (ngoài Khuôn / Mực) — checklist CHUNG `HSKT` (17/11/2026: bỏ `HSKT_EP`), quyền
//   `READY_HSKT`. Cần khi CẢ HAI bật:
//     · công tắc tổng `READY_EP_XAC_NHAN_HSKT` ở *Hệ thống › Cài đặt tính năng* (thiếu dòng ⇒ BẬT, `utils/caiDatTinhNang.js`);
//     · cột `tinh_chat_in.kt_hskt` của tính chất (trang Tính chất in, mặc định BẬT). Chưa chạy mig 134 ⇒ không cần.
//   Độc lập với `kt_yeu_cau`: "Không qua KT" + HSKT bật ⇒ KT chỉ còn mục HSKT.
// ─────────────────────────────────────────────────────────────────────────────
const MA_TN_HSKT_EP = 'READY_EP_XAC_NHAN_HSKT';
const MA_HSKT = 'HSKT';
const hsktBatSql = `NOT EXISTS (SELECT 1 FROM cai_dat_tinh_nang zcn WHERE zcn.ma_tinh_nang = '${MA_TN_HSKT_EP}' AND zcn.bat = false)`;
// ⚠⚠ READY DÙNG CHUNG 1 BỘ CHECKLIST (17/11/2026, người dùng chốt "chỗ này dùng chung như bình thường"): công đoạn Ép/Logo
//   KHÔNG còn bộ checklist riêng `_EP` — mọi đợt xác nhận ở Khuôn / Film / Mực / HSKT / QC chung (mỗi đợt vải chỉ 1 công
//   đoạn nên không đụng nhau). "Công đoạn Ép/Logo" nay xét theo ĐỢT: phần in luồng LOGO, HOẶC đợt Ép của phần in kiếng ủi
//   (`luongSanXuat.dotGd` — đợt không phải 4I). Tham số `ep` của các hàm dưới: `true` = chắc chắn là Ép/Logo · `false` =
//   chỉ phần in LOGO · CHUỖI = biểu thức SQL boolean (vd `dotEpSql('dv')`) ⇒ Ép/Logo khi biểu thức đúng HOẶC phần in LOGO.
const dkEpSql = (alias, ep) => (ep === true ? '' : typeof ep === 'string' && ep
  ? ` AND ((${ep}) OR ${alias}.luong_sx = 'LOGO')` : ` AND ${alias}.luong_sx = 'LOGO'`);
// SQL boolean: đợt `dv` là CÔNG ĐOẠN ÉP của phần in kiếng ủi (đợt chỉ 1 công đoạn — `dotGdSql`).
const dotEpSql = (dv) => `(${require('./luongSanXuat').dotGdSql(dv)} = 'EP_UI')`;
// SQL boolean: công đoạn Ép/Logo (xem `ep` ở trên) của phần in `pinIdExpr` phải xác nhận HSKT.
const ktHsktSql = (pinIdExpr, ep = false) => `(${hsktBatSql} AND COALESCE((SELECT (to_jsonb(zht)->>'kt_hskt')::boolean FROM phan_in zhp
  JOIN tinh_chat_in zht ON zht.dang_hoat_dong AND zht.ma_chuan = upper(regexp_replace(zhp.tinh_chat_in, '\\s+', '', 'g'))
  WHERE zhp.id = ${pinIdExpr}${dkEpSql('zhp', ep)} LIMIT 1), false))`;
// SQL boolean: dòng TỔNG HSKT đã DAT (mức phần in — dùng khi call-site không có đợt vải). Checklist chung `HSKT`.
// eslint-disable-next-line no-unused-vars
const hsktDatPinSql = (pinIdExpr, ep = false) => `EXISTS (SELECT 1 FROM ket_qua_checkpoint zhk
  JOIN checkpoint zhc ON zhc.id = zhk.checkpoint_id AND zhc.ma_checkpoint = '${MA_HSKT}'
  WHERE zhk.phan_in_id = ${pinIdExpr} AND zhk.trang_thai = 'DAT')`;
// SQL timestamptz: mốc dòng tổng HSKT bộ gốc DAT (NULL = chưa).
const hsktMocPinSql = (pinIdExpr) => `(SELECT max(COALESCE(zhm.tg_xac_nhan, zhm.updated_date)) FROM ket_qua_checkpoint zhm
  JOIN checkpoint zhmc ON zhmc.id = zhm.checkpoint_id AND zhmc.ma_checkpoint = '${MA_HSKT}'
  WHERE zhm.phan_in_id = ${pinIdExpr} AND zhm.trang_thai = 'DAT')`;
// SQL: yêu cầu KT của phần in (`pinIdExpr` = biểu thức phan_in.id) cho công đoạn Ép/Logo (`ep` — xem trên) ⇒ đọc tính chất;
//   không phải Ép/Logo ⇒ KHUON_MUC (luật chung).
const ktYcSql = (pinIdExpr, ep = false) => `COALESCE((SELECT to_jsonb(zyt)->>'kt_yeu_cau' FROM phan_in zyp
  JOIN tinh_chat_in zyt ON zyt.dang_hoat_dong AND zyt.ma_chuan = upper(regexp_replace(zyp.tinh_chat_in, '\\s+', '', 'g'))
  WHERE zyp.id = ${pinIdExpr}${dkEpSql('zyp', ep)} LIMIT 1), '${KT_YC_MAC_DINH}')`;
// SQL: dòng READY này là công đoạn Ép/Logo (ẩn Film, cấu hình theo tính chất).
const ktEpSql = (pinIdExpr, ep = false) => (ep === true ? 'true'
  : `EXISTS (SELECT 1 FROM phan_in zep WHERE zep.id = ${pinIdExpr}${dkEpSql('zep', ep)})`);
// SQL GƯƠNG `ktCan` (21/12/2026 — SLA READY tách mục): mục KT CẦN của phần in / công đoạn ⇒ 4 biểu thức boolean.
const ktCanSql = (khachExpr, pinIdExpr, ep = false) => {
  const yc = ktYcSql(pinIdExpr, ep);
  const khuon = `(COALESCE((${khachExpr}) NOT IN (${KHUON_OPT_SQL_LIST}), true) AND (${yc}) IN ('KHUON_MUC','KHUON'))`;
  return { khuon, film: `(${khuon} AND NOT ${ktEpSql(pinIdExpr, ep)})`, muc: `((${yc}) IN ('KHUON_MUC','MUC'))`, hskt: ktHsktSql(pinIdExpr, ep) };
};

// Boolean "đủ KT" từ các biểu thức đã xác nhận Khuôn / Mực (+ Film). Có `pinIdExpr` ⇒ theo yêu cầu của công đoạn (1 lần đọc
//   tính chất) + mục HSKT khi công đoạn cần (`hsktExpr` = đã xác nhận HSKT; bỏ trống ⇒ dòng tổng mức phần in `hsktDatPinSql`);
//   không ⇒ luật chung (Mực + Khuôn + Film; II/AD chỉ Mực). `filmExpr` (16/12/2026): đã xác nhận Film — bắt buộc ở công đoạn
//   In của khách thường (Ép/Logo không có Film); null ⇒ không xét (chỉ dành cho câu đo Khuôn / Mực riêng).
const duKtSql = (khachExpr, khuonExpr, mucExpr, pinIdExpr = null, ep = false, hsktExpr = null, filmExpr = null) => (pinIdExpr
  ? `((SELECT (zyc.v IN ('KHUON','KHONG') OR ${mucExpr}) AND ((${khachExpr}) IN (${KHUON_OPT_SQL_LIST}) OR zyc.v IN ('MUC','KHONG') OR ${khuonExpr})
      FROM (SELECT ${ktYcSql(pinIdExpr, ep)} AS v) zyc)
     AND (NOT ${ktHsktSql(pinIdExpr, ep)} OR ${hsktExpr || hsktDatPinSql(pinIdExpr, ep)})${filmExpr
  ? `\n     AND ((${khachExpr}) IN (${KHUON_OPT_SQL_LIST}) OR ${ktEpSql(pinIdExpr, ep)} OR ${filmExpr})` : ''})`
  : `(${mucExpr} AND ((${khachExpr}) IN (${KHUON_OPT_SQL_LIST}) OR (${khuonExpr}${filmExpr ? ` AND ${filmExpr}` : ''})))`);

// Boolean "đủ mục KT" khi ĐÃ có sẵn trong scope: cột tên khách + 3 biểu thức EXISTS DAT từng mục.
//   · khách gia công  → chỉ cần Mực
//   · khách thường    → Mực AND Khuôn AND Film (công đoạn In — 16/12/2026)
//   · `pinIdExpr` (16/11/2026) ⇒ công đoạn Ép/Logo theo tính chất in (`ktYcSql`), không có Film.
function techDoneSql(khachExpr, existsKhuon, existsFilm, existsMuc, pinIdExpr = null, ep = false) {
  return duKtSql(khachExpr, existsKhuon, existsMuc, pinIdExpr, ep, null, existsFilm);
}

// Boolean "đủ mục KT" chỉ từ 1 biểu thức phần in (tự dựng EXISTS + subquery khách).
// pinExpr = biểu thức SQL trỏ phan_in.id (vd 'pin.id', 'a.phan_in_id', 's.phan_in_id').
function techDoneSqlByPin(pinExpr) {
  const dat = (ma) => `EXISTS(SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id=k.checkpoint_id WHERE k.phan_in_id=${pinExpr} AND c.ma_checkpoint='${ma}' AND k.trang_thai='DAT')`;
  const khach = `(SELECT kh.ten_khach_hang FROM phan_in p2 JOIN ma_hang mh2 ON mh2.id=p2.ma_hang_id JOIN don_hang dh2 ON dh2.id=mh2.don_hang_id JOIN khach_hang kh ON kh.id=dh2.khach_hang_id WHERE p2.id=${pinExpr})`;
  return techDoneSql(khach, dat('KHUON'), dat('FILM'), dat('MUC'), pinExpr);
}

// ─────────────────────────────────────────────────────────────────────────────
// TÊN NGƯỜI XÁC NHẬN READY — có ca KHÔNG PHẢI NGƯỜI (sửa 19/08/2026).
//
// `erpsync.simulateReadyDone` (ERP `KTCankiemtra=0`) đặt DAT hộ mà KHÔNG gán cho ai:
// `nguoi_xac_nhan_id = NULL` + `ghi_chu` nêu lý do. Nếu cứ `LEFT JOIN nguoi_dung` như cũ thì cột
// "Người" hiện Ô TRỐNG — người dùng không hiểu là chưa ai làm hay hệ thống làm.
//
// ⚠⚠⚠ CHỈ DÙNG Ở QUERY ĐÃ LỌC `trang_thai='DAT'`. Dòng CHƯA xác nhận cũng có `nguoi_xac_nhan_id`
//   NULL ⇒ áp vào danh sách chưa lọc sẽ hiện "Hệ thống (tự động)" cho mọi mục chưa ai đụng — sai nặng.
//   (`technical.getResults` CỐ Ý không dùng helper này vì nó trả cả mục chưa xác nhận.)
// ⚠⚠ NHẬN DIỆN = `ho_ten IS NULL`, KHÔNG dùng `ghi_chu` (đổi 10/09/2026). Chốt cũ *"bám `ghi_chu` để
//   không bịa nguồn gốc cho dòng cũ"* làm **350/770 dòng hiện Ô TRỐNG** — người đọc không phân biệt
//   được "chưa ai làm" với "hệ thống làm", đúng thứ cột này sinh ra để trả lời. Đo prod 10/09: trong
//   **770 dòng DAT có `nguoi_xac_nhan_id` NULL ở trạm READY, 0 dòng nào KHÔNG thuộc phần in có đợt vải
//   `kt_can_kiem_tra = false`** ⇒ NULL-người trên dòng DAT **luôn** là hệ thống tự đặt, không có ngoại lệ.
//   Cùng dấu hiệu mà `readyTuDongSql` bên dưới đang dùng ⇒ 2 chỗ nay nhất quán.
// ⚠ `kqAlias` GIỮ trong chữ ký (mọi call-site đang truyền đủ 2) — đừng bỏ, có thể cần lại khi `ghi_chu`
//   đã phủ hết dữ liệu và muốn phân biệt nhiều nguồn tự động khác nhau.
const NHAN_HE_THONG = 'Hệ thống (tự động)';
// eslint-disable-next-line no-unused-vars
const nguoiXacNhanSql = (ndAlias, kqAlias) =>
  `COALESCE(${ndAlias}.ho_ten, '${NHAN_HE_THONG}')`;

// ─────────────────────────────────────────────────────────────────────────────
// READY DO HỆ THỐNG TỰ XÁC NHẬN — LOẠI KHỎI MỌI SỐ LIỆU & DANH SÁCH CỦA READY
// (người dùng chốt 19/08/2026).
//
// Đợt vải có ERP `KTCankiemtra = 0` đi THẲNG Release 1: `erpsync.simulateReadyDone` đặt hộ DAT cho
// KHUON/FILM/MUC/QC_XAC_NHAN để phần in lọt qua guard release. **Kỹ thuật KHÔNG hề làm gì** ⇒ tính
// vào số liệu READY là thổi phồng khối lượng việc của tổ kỹ thuật, và báo cáo/Excel READY nêu ra
// những phần in chưa ai đụng tới.
//
// ⚠⚠ CĂN THEO MỐC `QC_XAC_NHAN` (người dùng chốt), KHÔNG phải "có bất kỳ mục nào tự động":
//   QC là mốc kết thúc READY — chính là thứ dải "Theo dõi" dùng làm `tg_ra`. Bám theo nó thì phần in
//   được NGƯỜI THẬT duyệt QC vẫn tính đủ, dù trước đó có mục nào đó do hệ thống đặt.
//   Đo prod 19/08: 92 phần in có dòng tự động, trong đó **90 hoàn toàn tự động**, chỉ 2 ca hỗn hợp.
//
// ⚠⚠ NHẬN DIỆN = `nguoi_xac_nhan_id IS NULL` TRÊN DÒNG ĐÃ `DAT`, KHÔNG dùng `ghi_chu`:
//   `ghi_chu` chỉ được ghi từ bản vá 19/08/2026 và **chưa deploy** — đo prod chỉ có **1 dòng** có
//   `ghi_chu`, trong khi dấu vết thật là **366 dòng** `nguoi_xac_nhan_id IS NULL AND trang_thai='DAT'`.
//   Dùng `ghi_chu` thì lọc gần như không ăn gì. Đã đối chiếu: 366/366 dòng NULL-người đều thuộc phần
//   in có đợt vải `kt_can_kiem_tra = false` ⇒ không lẫn dòng nào của người thật.
// ⚠ BẮT BUỘC kèm `trang_thai='DAT'`: dòng CHƯA ai xác nhận cũng có `nguoi_xac_nhan_id` NULL — thiếu
//   điều kiện này là loại nhầm toàn bộ phần in đang chờ làm.
// ⚠ Alias `zqc`/`zcp` đặt hiếm để không đụng alias của query lớn đang bọc ngoài.
const readyTuDongSql = (pinExpr) => `EXISTS (SELECT 1 FROM ket_qua_checkpoint zqc
  JOIN checkpoint zcp ON zcp.id = zqc.checkpoint_id AND zcp.ma_checkpoint = 'QC_XAC_NHAN'
  WHERE zqc.phan_in_id = ${pinExpr} AND zqc.trang_thai = 'DAT' AND zqc.nguoi_xac_nhan_id IS NULL)`;

// Điều kiện "phần in này ĐƯỢC tính vào số liệu READY".
const khongReadyTuDongSql = (pinExpr) => `NOT ${readyTuDongSql(pinExpr)}`;

// ─────────────────────────────────────────────────────────────────────────────
// ⚠⚠⚠ "ĐÃ READY" LÀ THUỘC TÍNH CỦA **ĐỢT VẢI**, KHÔNG PHẢI CỦA PHẦN IN
// (người dùng chốt 16/09/2026 — "bây giờ là theo đợt vải, có đợt vải là vào lại READY").
//
// TRƯỚC ĐÂY cả 3 nơi đều hỏi "phần in đã QC chưa" (`ket_qua_checkpoint` khóa theo `phan_in_id`):
// màn READY (`OUTER_WHERE q.qc_done = false`), badge Đã/Chờ Ready ở Release 1, và `dotStageCase`.
// ⇒ Phần in có đợt 1 đã Ready đang chờ release, đợt 2 về sau thì **không tài nào** vừa ở READY (đợt 2)
//   vừa ở Release 1 với đợt 1 còn nguyên "Đã Ready" — hai đợt dùng CHUNG một trạng thái.
// Hệ quả thật trên prod: đợt 2 `KTCankiemtra=1` làm `erpsync.reopenReadyForPhanIn` **hủy READY của cả
// phần in** ⇒ đợt 1 đang chờ release tụt xuống "Chờ Ready", bấm xác nhận rơi vào Kế hoạch tạm.
//
// ⚠⚠ MỐC LÀ NGUỒN SỰ THẬT, KHÔNG CẦN MIGRATION: đợt vải được QC phủ khi nó LÊN READY TRƯỚC lúc QC
//   xác nhận. Cùng luật với nhánh (a) của `technical.service.dotDaXacNhan` (mig 098) cho Khuôn/Film/Mực
//   ⇒ 4 mục READY nay hiểu "theo đợt" y như nhau.
//   · Đợt về TRƯỚC mốc QC  → đã Ready (mọi dữ liệu cũ tự đúng — đo prod 16/09: 0/152 dòng Release 1 đổi
//     trạng thái khi áp luật này ⇒ SIÊU TẬP an toàn, không hàng nào đang chờ bị tụt).
//   · Đợt về SAU  mốc QC  → CHƯA Ready ⇒ phần in tự hiện lại ở READY mà KHÔNG phải hủy gì của đợt cũ.
// ⚠ `tg_xac_nhan` bị GHI ĐÈ mỗi lần xác nhận lại (kể cả `simulateReadyDone`) — đó chính là thứ ta cần:
//   mốc QC luôn là "lần duyệt READY gần nhất", nên QC duyệt lại là phủ hết mọi đợt đang chờ.
// ⚠ `COALESCE(tg_chuyen_ready, created_date)` cho dữ liệu cũ thiếu mốc vào READY (prod hiện 0 dòng).
// ⚠ Alias `zq`/`zc`/`zd`/`zl` đặt hiếm để không đụng alias của query lớn bọc ngoài.
// ⚠⚠⚠ MỞ RỘNG 21/09/2026 — "ĐỢT d ĐÃ XÁC NHẬN MỤC ma" CÓ 2 NHÁNH (gương `technical.service.dotDaXacNhan`):
//   (a) dòng TỔNG `ket_qua_checkpoint` DAT và đợt lên READY TRƯỚC mốc đó (luật mốc cũ); HOẶC
//   (b) dòng RIÊNG CỦA ĐỢT trong `ready_xac_nhan_dot` (mig 098) DAT, và dòng tổng KHÔNG bị HỦY sau mốc
//       `updated_date` của nó (mọi đường hủy ở mức phần in — trả về · hủy xác nhận — tự vô hiệu dòng đợt).
//   Nhánh (b) nay áp cho CẢ QC: QC xác nhận THEO ĐỢT (người dùng chốt 21/09/2026 — "đợt 1 KT xong mà QC
//   không xác nhận được vì đợt 2 KT chưa xác nhận"), và `erpsync.simulateReadyDone` ghi dòng theo ĐỢT
//   khi phần in còn đợt khác đang chờ (không thì mốc QC tổng = now() PHỦ LUÔN đợt 1 chưa ai làm — đúng
//   lỗi người dùng báo 18/09).
// ⚠ Alias `zq*`/`zx*`/`zk*` đặt hiếm để không đụng alias của query lớn bọc ngoài; mã checkpoint là hằng code.
// ⚠ `maLaBieuThuc = true` ⇒ `ma` được dùng NGUYÊN VĂN như một biểu thức SQL (vd cột `zcpm.ma` của một
//   `CROSS JOIN (VALUES ...)`) thay vì nội suy thành hằng chuỗi. Dùng khi cần cả 3 mục trong MỘT câu
//   mà chỉ viết biểu thức này ĐÚNG MỘT LẦN — biểu thức dài 653 ký tự, lặp 3 lần là câu SQL vượt
//   ngưỡng IPS (~1400) và bị reset kết nối (§9). Mặc định `false` ⇒ mọi call-site cũ không đổi.
const dotMucDatSql = (dvAlias, pinCol, ma, maLaBieuThuc = false) => `(EXISTS (SELECT 1 FROM ket_qua_checkpoint zq
  JOIN checkpoint zc ON zc.id = zq.checkpoint_id AND zc.ma_checkpoint = ${maLaBieuThuc ? ma : `'${ma}'`}
  WHERE zq.phan_in_id = ${pinCol} AND zq.trang_thai = 'DAT'
    AND COALESCE(zq.tg_xac_nhan, zq.updated_date) >= COALESCE(${dvAlias}.tg_chuyen_ready, ${dvAlias}.created_date))
 OR EXISTS (SELECT 1 FROM ready_xac_nhan_dot zx
  JOIN checkpoint zxc ON zxc.id = zx.checkpoint_id AND zxc.ma_checkpoint = ${maLaBieuThuc ? ma : `'${ma}'`}
  WHERE zx.dot_vai_ve_id = ${dvAlias}.id AND zx.trang_thai = 'DAT'
    AND NOT EXISTS (SELECT 1 FROM ket_qua_checkpoint zk WHERE zk.phan_in_id = ${pinCol}
                    AND zk.checkpoint_id = zx.checkpoint_id AND zk.trang_thai = 'HUY'
                    AND zk.updated_date > zx.updated_date)))`;

// `qcMa` (14/11/2026 — READY theo công đoạn, `utils/readyCongDoan.js`): mã QC của bộ công đoạn — literal ('QC_XAC_NHAN_EP')
//   hoặc biểu thức SQL (`maLaBieuThuc`). Mặc định bộ gốc ⇒ mọi call-site cũ không đổi.
const qcDotSql = (dvAlias, pinCol, qcMa = 'QC_XAC_NHAN', maLaBieuThuc = false) => dotMucDatSql(dvAlias, pinCol, qcMa, maLaBieuThuc);

// MỐC (timestamptz) đợt d xác nhận mục `ma` — cùng 2 nhánh với `dotMucDatSql`, trả NULL nếu chưa.
// Lấy mốc SỚM NHẤT của 2 nhánh (LEAST bỏ qua NULL). Dùng để ĐO THỜI GIAN theo từng đợt vải
// (Dashboard › Thời gian trạm), KHÔNG dùng để quyết định trạng thái — việc đó vẫn là `dotMucDatSql`.
// ⚠ Nhánh (a) đọc dòng TỔNG: `tg_xac_nhan` bị ghi đè mỗi lần xác nhận lại ⇒ với đợt cũ mốc có thể
//   muộn hơn thực tế (giới hạn đã biết của mô hình mức phần in, DATABASE.md §11.3).
const mocDotMucSql = (dvAlias, pinCol, ma) => `LEAST(
  (SELECT max(COALESCE(zq.tg_xac_nhan, zq.updated_date)) FROM ket_qua_checkpoint zq
     JOIN checkpoint zc ON zc.id = zq.checkpoint_id AND zc.ma_checkpoint = '${ma}'
    WHERE zq.phan_in_id = ${pinCol} AND zq.trang_thai = 'DAT'
      AND COALESCE(zq.tg_xac_nhan, zq.updated_date) >= COALESCE(${dvAlias}.tg_chuyen_ready, ${dvAlias}.created_date)),
  (SELECT min(COALESCE(zx.tg_xac_nhan, zx.updated_date)) FROM ready_xac_nhan_dot zx
     JOIN checkpoint zxc ON zxc.id = zx.checkpoint_id AND zxc.ma_checkpoint = '${ma}'
    WHERE zx.dot_vai_ve_id = ${dvAlias}.id AND zx.trang_thai = 'DAT'
      AND NOT EXISTS (SELECT 1 FROM ket_qua_checkpoint zk WHERE zk.phan_in_id = ${pinCol}
                      AND zk.checkpoint_id = zx.checkpoint_id AND zk.trang_thai = 'HUY'
                      AND zk.updated_date > zx.updated_date)))`;

// MỐC đợt xong KỸ THUẬT từ 2 mốc đã tính sẵn (`mocDotMucSql` KHUON / MUC): khách II/AD chỉ cần Mực, còn lại
// cần đủ Khuôn + Mực (mốc = cái muộn hơn). NULL = chưa xong. Dùng chung nguồn READY theo đợt của bảng theo
// dõi (`siso.repository READY_DOT`) và cột SL 2 dòng READY (`utils/bangTheoDoi.js`).
// `pinIdExpr` + `vaoExpr` (16/11/2026): yêu cầu KT theo tính chất in (công đoạn Ép/Logo — `ktYcSql`); KT không cần mục nào ⇒
//   mốc xong = lúc đợt vào READY (`vaoExpr`).
// `hsktExpr` (mig 134): mốc đợt xác nhận HSKT khi công đoạn cần (`ktHsktSql`); bỏ trống ⇒ mốc dòng tổng mức phần in.
// `epExpr` (17/11/2026): SQL boolean "đợt này là công đoạn Ép" (vd `dotEpSql('d')`) — bỏ trống ⇒ chỉ phần in LOGO.
// `filmExpr` (16/12/2026): mốc đợt xác nhận Film — công đoạn In của khách thường cần cả Film (mốc = muộn nhất của 3 mục).
const mocKtXongDotSql = (khachExpr, khuonExpr, mucExpr, pinIdExpr = null, vaoExpr = 'NULL', hsktExpr = null, epExpr = false, filmExpr = null) => {
  const chung = `(CASE WHEN (${khachExpr}) IN (${KHUON_OPT_SQL_LIST}) THEN ${mucExpr}
  WHEN ${khuonExpr} IS NOT NULL AND ${mucExpr} IS NOT NULL THEN GREATEST(${khuonExpr}, ${mucExpr}) END)`;
  const chungIn = filmExpr ? `(CASE WHEN (${khachExpr}) IN (${KHUON_OPT_SQL_LIST}) THEN ${mucExpr}
  WHEN ${khuonExpr} IS NOT NULL AND ${filmExpr} IS NOT NULL AND ${mucExpr} IS NOT NULL THEN GREATEST(${khuonExpr}, ${filmExpr}, ${mucExpr}) END)` : chung;
  if (!pinIdExpr) return chungIn;
  const theoYc = `(SELECT CASE zyc.v WHEN 'KHONG' THEN ${vaoExpr}
      WHEN 'KHUON' THEN (CASE WHEN (${khachExpr}) IN (${KHUON_OPT_SQL_LIST}) THEN ${vaoExpr} ELSE ${khuonExpr} END)
      WHEN 'MUC' THEN ${mucExpr}
      ELSE ${filmExpr ? `(CASE WHEN ${ktEpSql(pinIdExpr, epExpr)} THEN ${chung} ELSE ${chungIn} END)` : chung} END
    FROM (SELECT ${ktYcSql(pinIdExpr, epExpr)} AS v) zyc)`;
  return `(SELECT CASE WHEN NOT ${ktHsktSql(pinIdExpr, epExpr)} THEN zkb.m WHEN zkb.m IS NULL OR zkb.h IS NULL THEN NULL
      ELSE GREATEST(zkb.m, zkb.h) END
    FROM (SELECT ${theoYc} AS m, ${hsktExpr || hsktMocPinSql(pinIdExpr)} AS h) zkb)`;
};

// MỐC đợt RỜI READY vì đã release = lệnh sống ĐẦU TIÊN của đợt. ⚠ KHÔNG tính lệnh RELEASE_1 chưa có phiếu:
// đó là ca "Test Run không đạt → trả về KT" (lệnh được GIỮ, QC bị hủy) — đợt vẫn đang ở READY làm lại
// (nhánh OR 3 của `technical.listCandidates`).
const relRoiReadyDotSql = (dvAlias) => `(SELECT min(zrl.created_date) FROM lenh_sx_dot_vai zrd
  JOIN lenh_san_xuat zrl ON zrl.id = zrd.lenh_san_xuat_id
  WHERE zrd.dot_vai_ve_id = ${dvAlias}.id AND zrl.trang_thai <> 'HUY'
    AND (zrl.trang_thai <> 'RELEASE_1' OR EXISTS (SELECT 1 FROM phieu_san_xuat zrp WHERE zrp.lenh_san_xuat_id = zrl.id)))`;

// Đợt đã xong KỸ THUẬT (Mực + Khuôn + Film; khách gia công II/AD chỉ cần Mực; Ép/Logo không Film) — gương `techDoneNhom` ở service.
// `khachExpr` = biểu thức tên khách của phần in (vd `kh.ten_khach_hang`).
// 16/11/2026: theo yêu cầu KT của công đoạn Ép/Logo (tính chất in — `duKtSql` có phần in).
// mig 134: + mục HSKT theo đợt khi công đoạn cần.
// 17/11/2026: đợt Ép của phần in kiếng ủi cũng theo luật Ép/Logo (`dotEpSql`, dùng chung bộ checklist).
const ktDotXongSql = (dvAlias, pinCol, khachExpr) => duKtSql(khachExpr,
  dotMucDatSql(dvAlias, pinCol, 'KHUON'), dotMucDatSql(dvAlias, pinCol, 'MUC'), pinCol, dotEpSql(dvAlias),
  dotMucDatSql(dvAlias, pinCol, MA_HSKT), dotMucDatSql(dvAlias, pinCol, 'FILM'));

// Phần in CÒN đợt vải đang chờ ở READY (đã lên READY, CHƯA release) mà CHƯA được QC phủ?
// Đây là điều kiện "còn việc ở READY" thay cho `qc_done = false` mức phần in.
// ⚠ Gương y hệt `dsDotChoReady` (technical.repository) — 2 chỗ lệch nhau là bảng và danh sách quét đá nhau.
// `qcMa` + `lenhDk` (14/11/2026): READY của 1 CÔNG ĐOẠN — mã QC của bộ + điều kiện lệnh của công đoạn (vd
//   `readyCongDoan.lenhGdDk('zls', 'EP_UI')`); bỏ trống = như cũ (mọi lệnh).
// `dotDk` (16/11/2026, đợt theo công đoạn): điều kiện thêm trên đợt `zd` (vd `readyCongDoan.dotOBoSql('zd', gd)`).
const conDotChuaReadySql = (pinCol, qcMa = 'QC_XAC_NHAN', lenhDk = null, dotDk = null) => `EXISTS (SELECT 1 FROM dot_vai_ve zd
  WHERE zd.phan_in_id = ${pinCol} AND zd.trang_thai NOT IN ('DA_GOP','DA_HUY') AND zd.tg_chuyen_ready IS NOT NULL${dotDk ? ` AND ${dotDk}` : ''}
    AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai zl JOIN lenh_san_xuat zls ON zls.id = zl.lenh_san_xuat_id
                     WHERE zl.dot_vai_ve_id = zd.id AND zls.trang_thai <> 'HUY'${lenhDk ? ` AND ${lenhDk}` : ''})
    AND NOT ${qcDotSql('zd', pinCol, qcMa)})`;

// ⚠⚠ HÀNG ĐỢI CỦA QC = đợt vải đang chờ (chưa release) mà KỸ THUẬT ĐÃ XONG nhưng QC CHƯA xác nhận.
// ⚠⚠⚠ CHỈ DÙNG CHO DẢI "THEO DÕI" (`utils/siSoTram.js` `DV.READY_QC`) — **KHÔNG dùng lọc BẢNG của màn
//   QC** (đảo lại 23/09/2026). Bản 21/09 áp cho cả `technical.listCandidates` ⇒ bảng tụt từ 105 phần in
//   xuống ~5, QC không còn gì để xem. Người dùng chốt: danh sách giữ như cũ (thấy cả phần in KT chưa
//   xong, chỉ không bấm xác nhận được), việc "chỉ tính khi KT xong" là của SĨ SỐ.
//   ⇒ Số trên dải Theo dõi NHỎ HƠN số dòng bảng là CỐ Ý — xem CLAUDE.md §6 *Chuẩn bị kỹ thuật*.
const dotChoReadySql = (alias, pinCol) => `${alias}.phan_in_id = ${pinCol} AND ${alias}.trang_thai NOT IN ('DA_GOP','DA_HUY')
    AND ${alias}.tg_chuyen_ready IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai zl2 JOIN lenh_san_xuat zls2 ON zls2.id = zl2.lenh_san_xuat_id
                     WHERE zl2.dot_vai_ve_id = ${alias}.id AND zls2.trang_thai <> 'HUY')`;
const conDotChoQcSql = (pinCol, khachExpr) => `EXISTS (SELECT 1 FROM dot_vai_ve zdq
  WHERE ${dotChoReadySql('zdq', pinCol)} AND NOT ${qcDotSql('zdq', pinCol)} AND ${ktDotXongSql('zdq', pinCol, khachExpr)})`;
// HẠN GIAO MỨC PHẦN IN của màn READY (25/09/2026): hạn của đợt ĐANG CHỜ (chưa release) trước, lùi về
// mọi đợt còn hiệu lực. Lấy min MỌI đợt thì đợt mới về mang hạn của đợt cũ đã release từ lâu ⇒ SLA theo
// hạn báo nghẽn oan. Dùng chung: `technical.repository.listCandidates` (màn READY/QC) + dòng READY KT
// của bảng theo dõi Dashboard (`siso.repository`) — tách hàm 01/10/2026 để 2 nơi không lệch luật.
// ⚠ Alias `dv4`/`dv7`/`lsh`/`lh` giữ y như bản gốc trong `listCandidates`.
const hanGiaoReadySql = (pinCol) => `COALESCE(
  (SELECT min(dv4.han_giao_hang) FROM dot_vai_ve dv4
    WHERE dv4.phan_in_id = ${pinCol} AND dv4.trang_thai NOT IN ('DA_GOP','DA_HUY')
      AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsh JOIN lenh_san_xuat lh ON lh.id = lsh.lenh_san_xuat_id
                      WHERE lsh.dot_vai_ve_id = dv4.id AND lh.trang_thai <> 'HUY')),
  (SELECT min(dv7.han_giao_hang) FROM dot_vai_ve dv7
    WHERE dv7.phan_in_id = ${pinCol} AND dv7.trang_thai NOT IN ('DA_GOP','DA_HUY')))`;
// Cùng luật, NEO THEO MỐC `mocCol` (09/10/2026 — sidebar "Đã hoàn thành" READY/QC xem được ngày cũ): hạn của đợt
// đã lên MES (`created_date` — `tg_chuyen_ready` dữ liệu cũ có thể muộn hơn chính lần xác nhận) và CHƯA release
// TẠI mốc đó (đợt đang chờ lúc xác nhận); không có ⇒ lùi về `hanGiaoReadySql`. Không neo thì ngày cũ hiện hạn của
// đợt về SAU lần xác nhận.
const hanGiaoReadyTaiMocSql = (pinCol, mocCol) => `COALESCE(
  (SELECT min(dv8.han_giao_hang) FROM dot_vai_ve dv8
    WHERE dv8.phan_in_id = ${pinCol} AND dv8.trang_thai NOT IN ('DA_GOP','DA_HUY')
      AND dv8.created_date <= ${mocCol}
      AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsm JOIN lenh_san_xuat lm ON lm.id = lsm.lenh_san_xuat_id
                      WHERE lsm.dot_vai_ve_id = dv8.id AND lm.trang_thai <> 'HUY' AND lm.created_date < ${mocCol})),
  ${hanGiaoReadySql(pinCol)})`;
// "Giờ lên MES" neo theo mốc (18/10/2026 — cột mới sidebar "Đã hoàn thành" READY KT): CÙNG tập đợt với
// `hanGiaoReadyTaiMocSql` (đợt đã lên MES, chưa release tại mốc), lấy mốc lên READY MUỘN NHẤT (đợt kéo phần in vào
// chu kỳ READY này — cùng quy ước engine sĩ số READY KT); không có ⇒ đợt sống muộn nhất.
const gioLenMesTaiMocSql = (pinCol, mocCol) => `COALESCE(
  (SELECT max(COALESCE(dv9.tg_chuyen_ready, dv9.created_date)) FROM dot_vai_ve dv9
    WHERE dv9.phan_in_id = ${pinCol} AND dv9.trang_thai NOT IN ('DA_GOP','DA_HUY')
      AND dv9.created_date <= ${mocCol}
      AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsg JOIN lenh_san_xuat lg ON lg.id = lsg.lenh_san_xuat_id
                      WHERE lsg.dot_vai_ve_id = dv9.id AND lg.trang_thai <> 'HUY' AND lg.created_date < ${mocCol})),
  (SELECT max(COALESCE(dva.tg_chuyen_ready, dva.created_date)) FROM dot_vai_ve dva
    WHERE dva.phan_in_id = ${pinCol} AND dva.trang_thai NOT IN ('DA_GOP','DA_HUY')))`;

// Điều kiện WHERE "đợt `alias` đang chờ ở READY mà KỸ THUẬT CHƯA xong" (việc của màn KT) — tách riêng
// (01/10/2026) để bảng theo dõi Dashboard lấy được HẠN GIAO / MỐC LÊN READY của đúng các đợt này mà
// không chép lại luật (`siso.repository` dòng READY KT).
const dotChuaKtDk = (alias, pinCol, khachExpr) => `${dotChoReadySql(alias, pinCol)} AND NOT ${qcDotSql(alias, pinCol)}
  AND NOT ${ktDotXongSql(alias, pinCol, khachExpr)}`;
// Còn đợt vải đang chờ mà KỸ THUẬT CHƯA xong (việc của màn KT).
const conDotChuaKtSql = (pinCol, khachExpr) => `EXISTS (SELECT 1 FROM dot_vai_ve zdk
  WHERE ${dotChuaKtDk('zdk', pinCol, khachExpr)})`;

// ⚠⚠ MỐC PHẦN IN VÀO LẠI HÀNG ĐỢI QC (30/09/2026, người dùng chốt: "phần in trả về READY mà nằm ở QC
//   luôn thì cho lại thời gian SLA"). Trả về READY (Release 1 · Test Run · Xác nhận chạy → Trả về KT) chỉ
//   HỦY QC và GIỮ xác nhận Khuôn/Film/Mực cũ (§5.2) ⇒ nếu đếm SLA QC từ lúc KT xong (có khi từ nhiều ngày
//   trước) thì vừa trả về đã ĐỎ. Mốc bắt đầu đếm SLA QC = GREATEST(KT xong, mốc này), gồm:
//     · lần QC bị hủy gần nhất (dòng QC_XAC_NHAN tổng hoặc theo đợt chuyển khỏi DAT — mọi đường trả về
//       READY đều đi qua đây: `chiHuyQcReady`, `reopenReadyForPhanIn`, hủy xác nhận READY…);
//     · lúc Giao nhận "Xác nhận lại" (`qc_tra_ve` TRA_VE_GN đã xử lý) — phần in rời READY trong lúc chờ GN.
//   NULL ⇒ chưa từng bị trả về (GREATEST bỏ qua NULL ⇒ giữ đúng mốc KT xong như cũ).
// ⚠ Dùng CHUNG: `technical.repository.listCandidates` (màn QC) + `siSoTram DV.READY_QC` (dải Theo dõi).
const qcMoLaiSql = (pinCol, qcMa = 'QC_XAC_NHAN') => `GREATEST(
  (SELECT max(zm.updated_date) FROM ket_qua_checkpoint zm JOIN checkpoint zmc ON zmc.id = zm.checkpoint_id AND zmc.ma_checkpoint = '${qcMa}'
    WHERE zm.phan_in_id = ${pinCol} AND zm.trang_thai <> 'DAT'),
  (SELECT max(zn.updated_date) FROM ready_xac_nhan_dot zn JOIN checkpoint znc ON znc.id = zn.checkpoint_id AND znc.ma_checkpoint = '${qcMa}'
    WHERE zn.phan_in_id = ${pinCol} AND zn.trang_thai <> 'DAT'),
  (SELECT max(zg.updated_date) FROM qc_tra_ve zg WHERE zg.phan_in_id = ${pinCol} AND zg.loai = 'TRA_VE_GN' AND zg.da_xu_ly))`;

// ⚠⚠ MỐC PHẦN IN BỊ TRẢ VỀ KỸ THUẬT GẦN NHẤT (07/10/2026, người dùng chốt: "trạm khác trả về Kỹ thuật thì cho
//   Kỹ thuật thêm 1 tiếng để xác nhận lại, tránh nghẽn khỏi phải nhập lý do"). Các đường trả về KT đều ghi
//   `qc_tra_ve` mức phần in: QC READY (`READY`) · Release 1 / KH tạm / Xác nhận chạy / Sản xuất (`RELEASE1`) ·
//   Test Run (`TEST_RUN_KT`). Luật gia hạn ở `utils/slaTheoGio.js giaHanTraVeKt*`. NULL = chưa từng bị trả về.
// ⚠ Dùng CHUNG: màn READY KT (`technical.listCandidates` → service) · `dashboard.flowRows` · bảng theo dõi
//   (`siso.repository nghenReadyKt`).
const LOAI_TRA_VE_KT = ['READY', 'RELEASE1', 'TEST_RUN_KT'];
const ktTraVeSql = (pinCol) => `(SELECT max(zkt.created_date) FROM qc_tra_ve zkt
  WHERE zkt.phan_in_id = ${pinCol} AND zkt.loai IN (${LOAI_TRA_VE_KT.map((l) => `'${l}'`).join(',')}))`;

// MỐC QC READY GẦN NHẤT của PHẦN IN (02/10/2026 — cột "Ngày xác nhận" trang Hủy lệnh xác nhận):
// muộn nhất của dòng TỔNG `QC_XAC_NHAN` DAT và dòng THEO ĐỢT (`ready_xac_nhan_dot`) DAT. NULL = chưa QC.
// Chỉ để HIỂN THỊ — quyết định "đã Ready" vẫn là `qcDotSql`/`dotMucDatSql` theo từng đợt.
const qcXacNhanPhanInSql = (pinCol) => `GREATEST(
  (SELECT max(COALESCE(zqa.tg_xac_nhan, zqa.updated_date)) FROM ket_qua_checkpoint zqa
     JOIN checkpoint zqac ON zqac.id = zqa.checkpoint_id AND zqac.ma_checkpoint = 'QC_XAC_NHAN'
    WHERE zqa.phan_in_id = ${pinCol} AND zqa.trang_thai = 'DAT'),
  (SELECT max(COALESCE(zqb.tg_xac_nhan, zqb.updated_date)) FROM ready_xac_nhan_dot zqb
     JOIN checkpoint zqbc ON zqbc.id = zqb.checkpoint_id AND zqbc.ma_checkpoint = 'QC_XAC_NHAN'
    WHERE zqb.phan_in_id = ${pinCol} AND zqb.trang_thai = 'DAT'))`;

module.exports = {
  qcMoLaiSql, qcXacNhanPhanInSql, LOAI_TRA_VE_KT, ktTraVeSql,
  KHUON_OPTIONAL_KH, KHUON_OPT_SQL_LIST, isKhuonOptional, laHangGiaCong,
  requiredTechItems, hienFilm, techDoneSql, techDoneSqlByPin,
  KT_YC, KT_YC_MAC_DINH, chuanKtYc, ktCan, ktYcSql, ktEpSql, duKtSql,
  MA_TN_HSKT_EP, MA_HSKT, ktHsktSql, hsktDatPinSql, hsktMocPinSql, dotEpSql,
  NHAN_HE_THONG, nguoiXacNhanSql,
  readyTuDongSql, khongReadyTuDongSql,
  dotMucDatSql, mocDotMucSql, mocKtXongDotSql, relRoiReadyDotSql, ktCanSql,
  qcDotSql, ktDotXongSql, conDotChuaReadySql, conDotChoQcSql, conDotChuaKtSql,
  dotChuaKtDk, hanGiaoReadySql, hanGiaoReadyTaiMocSql, gioLenMesTaiMocSql,
};

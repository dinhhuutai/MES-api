'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// BÁO NGƯỢC LÊN ERP MỖI LẦN IN TEM — chiều ĐẨY duy nhất của hệ.
//
// API: POST {ERP_GHI_IN_TEM_URL} → proc `MES_spr_MES2SF0` bên ERP
//      body = 20 trường (xem `THU_TU_TRUONG` bên dưới), trả { success: true, ... }
//
// ⚠⚠ KHÁC HẲN `erpTemBarcode.layBarcodeTem`: hàm này **KHÔNG BAO GIỜ ném lỗi ra ngoài**.
//   Lúc gọi thì tem ĐÃ tạo trong DB và mã tem ĐÃ tiêu một số của ERP — chặn lại là hỏng việc của
//   người đang đứng chờ máy in. Lỗi ⇒ trả `{ ok:false, error }` để bên gọi ghi `audit_log`
//   (`ERP_GHI_IN_TEM_LOI`, lưu nguyên payload) rồi gửi lại bằng tay.
//
// ⚠ Bên gọi nên chạy NGẦM (không `await`): timeout 10s × 3 lần + backoff ⇒ xấu nhất ~33s,
//   chặn response từng ấy thời gian là hỏng thao tác in.
//
// ⚠ CẮT CHUỖI TRƯỚC KHI GỬI (`chuanHoa`): cột bên ERP là `nvarchar(20)`/`nvarchar(255)`, mà
//   `nguoi_dung.ho_ten` có 16 người dài hơn 20 ký tự (max 24) ⇒ không cắt thì proc ăn lỗi khó đọc.
//   (Từ 12/10/2026 3 trường người gửi MÃ SỐ NHÂN VIÊN — 9 ký tự; tên chỉ còn ở nhánh không tra được mã.)
// ─────────────────────────────────────────────────────────────────────────────

const axios = require('axios');
const env = require('../config/env');
const { apiBat } = require('./caiDatApi');
const { ghiLog } = require('./erpApiLog');
const { chuanMaChuyen } = require('./maChuyen');
const { taoIdKetNoi } = require('./idKetNoi');
const { ngayGioErp } = require('./erpNgayGio');
const { boTraMaNhanVien, tachMsnv } = require('./maNhanVien');

const { sleep, laTimeout, thoiGianCho, xepHang, ghiLanLoi } = require('./erpThuLai');

// ─── CHỜ CÓ MÃ ERP CẤP MỚI ĐƯỢC GỬI (người dùng chốt 30/09/2026) ─────────────────────────────────
// Dữ liệu gửi sang ERP mang mã DO ERP CẤP (mã tem 15/17/13 xin từ `/barcode-tem-*`, ID phiếu giao xin từ
// `/lay-id-phieu-giao`). Chưa có mã đó — API xin số đang tắt ⇒ MES tự sinh `TEM00123` / tem con cộng dồn /
// phiếu `PG0001` — thì KHÔNG GỬI: ERP không biết mã đó (ca thật 26/09: kiểm phẩm gửi `TEM00001`).
// Thay vào đó ghi 1 dòng LỖI ở *Cài đặt API › Lịch sử* để thấy được lượt này chưa gửi.
// ⚠ Gọi TRƯỚC khi cấp IDMES (mỗi lần cấp tiêu 1 số của dãy dùng chung). `ghiInTem` kiểm lại lần nữa
//   (lưới an toàn cho đường "Gửi lại").
// Mã tem ERP cấp = ĐÚNG 12 chữ số (xem `utils/erpTemBarcode.js BARCODE_RE`).
const laMaTemErp = (ma) => /^\d{12}$/.test(String(ma == null ? '' : ma).trim());

async function ghiChuaCoMaErp(maApi, { idBanGhi = '-', maTem = null, actorId = null, loai = 'mã tem' } = {}) {
  if (!(await apiBat(maApi))) return { ok: false, bo_qua: true, ly_do: 'API_DANG_TAT' };
  const loi = `Chưa có ${loai} do ERP cấp (đang là "${maTem || 'trống'}") — CHƯA GỬI ERP`;
  console.warn(`[${maApi}] ⏸ ${loi}`);
  await ghiLog(maApi, {
    thanhCong: false, idBanGhi, idMes: taoIdKetNoi('CHO'), maTem, url: null,
    gui: { BarcodeIn: maTem }, loi, actorId,
  });
  return { ok: false, chua_co_ma: true, error: loi };
}

// Bước báo ERP của 1 tem hỏng GIỮA CHỪNG (đọc dữ liệu tem lỗi · không cấp được IDMES · lỗi ngoài dự kiến — 03/11/2026):
// để lại 1 dòng LỖI thay vì chỉ in log, nếu không tem này không có gì trên Lịch sử API và không gửi lại được.
// `gui` giữ các số "Gửi lại" không suy ra được từ tem (Ngày CT · SL báo · hủy · thiếu). Chưa cấp IDMES ⇒ ID kết nối `CHO-…`
// (`guiLai.idMesCu` hiểu là chưa có số, cấp số mới lúc gửi lại).
async function ghiChuaGuiDuoc(maApi, { temId, maTem = null, idMes = null, ngayCt = null, soLuong = null, huy = 0, thieu = 0, loi, actorId = null }) {
  if (!(await apiBat(maApi))) return;
  await ghiLog(maApi, {
    thanhCong: false, idBanGhi: temId, idMes: idMes ?? taoIdKetNoi('CHO'), maTem, url: null,
    gui: { BarcodeIn: maTem, Ngayct: ngayCt, Soluong: soLuong, Soluongloi: huy || 0, SOLUONGTHIEU: thieu || 0 },
    loi: `CHƯA GỬI ĐƯỢC ERP — ${loi}`, actorId,
  });
}

// Độ dài tối đa của từng trường chuỗi, theo đúng khai báo tham số của proc `MES_spr_MES2SF0`.
const DAI_TOI_DA = {
  Ngayca: 20,
  Chuyentruong: 20,
  Catruong: 20,
  dsthoin: 255,
  Toin: 20,
  banin: 20,
  IDDotNhanvai: 20,
  DDHID: 20,
  BarcodeIn: 20,
  Lenhbosung: 20,
  GCMauvai: 20,
};

// Thứ tự trường trong body — giữ đúng thứ tự tham số của proc cho dễ đối chiếu khi đọc log.
const THU_TU_TRUONG = [
  'IDMES', 'Ngayct', 'Ngayca', 'Tugio', 'Dengio',
  'Chuyentruong', 'Catruong', 'dsthoin', 'Toin', 'banin',
  'IDDotNhanvai', 'DDHID', 'DDHsubID', 'BarcodeIn',
  'inbosung', 'Lenhbosung', 'Soluong', 'Soluongloi', 'SOLUONGTHIEU', 'GCMauvai',
];

// ⚠⚠ KHÔNG GỬI `null` (chốt với người dùng 2026-08-15): chuỗi thiếu → `''`, số thiếu → `0`.
// Router bên ERP đổ thẳng giá trị vào `request.input(..., sql.NVarChar/Int, v)` rồi `execute` proc,
// nên `null` đi tới proc dưới dạng SQL NULL — proc phải tự `ISNULL` từng chỗ. Gửi giá trị rỗng đúng
// kiểu thì proc xử lý một đường, không phải phân nhánh.
const chuoi = (v, max) => {
  if (v == null) return '';
  const s = String(v).trim();
  return max && s.length > max ? s.slice(0, max) : s;
};

const soNguyen = (v) => {
  if (v == null || v === '') return 0;
  const n = Number.parseInt(String(v), 10);
  return Number.isFinite(n) ? n : 0;
};

// ⚠⚠ NGOẠI LỆ — 3 trường NGÀY GIỜ VẪN ĐỂ `null` khi thiếu, TUYỆT ĐỐI không đổi sang `''`:
//   router ERP khai `sql.DateTime`, mà chuỗi rỗng KHÔNG phải ngày hợp lệ ⇒ tedious ném lỗi chuyển
//   kiểu và **cả lượt gọi hỏng** — tệ hơn hẳn so với truyền NULL (proc vẫn nhận bình thường).
//   `Ngayct` luôn có (`now()` trong SQL); chỉ `Tugio`/`Dengio` mới rỗng khi lượt in chưa nhập giờ SX.
// ⚠⚠ ĐỊNH DẠNG theo kênh (02/10/2026 — ERP lưu lùi 7 tiếng, "hôm nay thành hôm qua"): xem `utils/erpNgayGio.js`.
const ngayGio = (v, kieu = 'Z') => ngayGioErp(v, kieu);

// ⚠⚠ 3 TRƯỜNG NGƯỜI GỬI **MÃ SỐ NHÂN VIÊN** (= tên đăng nhập MES — 12/10/2026, người dùng chốt "các câu gửi dữ
//   liệu xuống ERP đều đổi thành mã số nhân viên"): `Chuyentruong` · `Catruong` · từng phần tử của `dsthoin`
//   (vd `'011800656,021400157'`). Áp cho MỌI kênh trong `KENH` (cùng 20 tham số) và cả nút "Gửi lại ERP".
//   · Ca trưởng: mã của CHÍNH tài khoản `phieu_san_xuat.ca_truong_id` (`CatruongMsnv` do `taoPayload` gắn).
//   · Chuyền trưởng + thợ in: MES chỉ lưu HỌ TÊN (ô cho gõ tay) ⇒ tra họ tên → mã qua `utils/maNhanVien.js`.
//
// ⚠ KHÔNG TRA ĐƯỢC MÃ (tên gõ tay không có tài khoản · 2 tài khoản trùng họ tên) ⇒ LÙI VỀ CÁCH CŨ: gửi TÊN GỌI,
//   bỏ họ + tên lót (chốt 15/08/2026: `"PHẠM THỊ HỒNG"` → `HỒNG` · `"VŨ THỊ THANH NHÀN"` → `NHÀN`) — không để
//   trống, vì bỏ một mục của `dsthoin` là đổi SĨ SỐ của ca. `ghiInTem` ghi cảnh báo ra log các tên như vậy.
//   Vẫn CỐ Ý KHÔNG khử trùng `dsthoin`. Muốn tên gọi 2 chữ thì đổi `SO_TU_TEN` = 2.
//
// ⚠ Chỉ đổi thứ GỬI ĐI — dữ liệu trong MES (`phieu_san_xuat.chuyen_truong`, `ca_truong_id`,
//   `phan_cong_san_xuat.tho_in`) vẫn giữ HỌ TÊN ĐẦY ĐỦ; mọi màn/tem/Excel của MES không đổi.
const SO_TU_TEN = 1;
const chiLayTen = (v) => {
  const tu = String(v == null ? '' : v).trim().split(/\s+/).filter(Boolean);
  return tu.length ? tu.slice(-SO_TU_TEN).join(' ') : '';
};
// 1 người → mã số nhân viên; `traMa` vắng mặt hoặc không tra được ⇒ tên gọi (bỏ đuôi " - MSNV" nếu có — 02/12/2026).
const maHoacTen = (v, traMa) => (traMa && traMa(v)) || chiLayTen(tachMsnv(v).ten);

// 2 trường NGƯỜI ở mức phiếu (danh sách thợ in xử lý riêng vì ngăn bằng dấu phẩy).
const TRUONG_TEN = new Set(['Chuyentruong', 'Catruong']);

// SF0: 3 trường người trống (sau chuẩn hóa) ⇒ `-`.
const TRUONG_NGUOI_GACH = ['Catruong', 'Chuyentruong', 'dsthoin'];
const gachNeuTrong = (b = {}) => Object.fromEntries(TRUONG_NGUOI_GACH
  .map((k) => [k, String(b[k] == null ? '' : b[k]).trim() || '-']));

// Chuẩn hóa 1 bản ghi về đúng kiểu + độ dài mà proc nhận. Trường chuỗi thiếu → `''`, số thiếu → `0`,
// riêng 3 trường ngày giờ thiếu → `null` (xem `ngayGio`).
// `traMa` = hàm `(họ tên) → mã số nhân viên | null` (`maNhanVien.boTraMaNhanVien`); không truyền ⇒ gửi tên gọi.
function chuanHoa(row = {}, kieuNgay = 'Z', traMa = null) {
  const out = {};
  for (const k of THU_TU_TRUONG) {
    let v = row[k];
    // `dsthoin` là DANH SÁCH người ngăn bằng dấu phẩy. Ô nhập của MES cho gõ tự do nên dữ liệu thật lẫn cả 2
    // kiểu: 'THU,RUONL,NGOC' và 'CHAU PHÊNH, THÁI THỊ TUYẾT TRINH' ⇒ tách theo dấu phẩy, đổi TỪNG người
    // sang mã (không được thì tên gọi), rồi ghép lại không có dấu cách thừa.
    if (k === 'dsthoin' && v != null) {
      v = String(v).split(',').map((x) => maHoacTen(x, traMa)).filter(Boolean).join(',');
    } else if (k === 'Catruong' && row.CatruongMsnv) {
      v = row.CatruongMsnv;
    } else if (TRUONG_TEN.has(k) && v != null) {
      v = maHoacTen(v, traMa);
    }
    // ⚠ Rút gọn tên chạy TRƯỚC `chuoi(v, max)`: cắt cụt trước rồi mới lấy từ cuối sẽ ra tên sai
    // (vd cắt "NGUYỄN THỊ HƯƠNG LAN" ở ký tự 20 rồi lấy từ cuối → "LA").
    if (Object.prototype.hasOwnProperty.call(DAI_TOI_DA, k)) out[k] = chuoi(v, DAI_TOI_DA[k]);
    else if (k === 'Ngayct' || k === 'Tugio' || k === 'Dengio') out[k] = ngayGio(v, kieuNgay);
    else out[k] = soNguyen(v);
  }
  return out;
}

// ⚠⚠ CÙNG 20 TRƯỜNG, NHIỀU PROC (21/09/2026): proc `MES_spr_MES2SK6` (SỬA ĐẠT tem 17) nhận ĐÚNG bộ
//   tham số của `ghi-in-tem` (người dùng chốt) ⇒ tham số hóa hàm này thay vì chép ra file thứ hai —
//   chép là sớm muộn 2 bên lệch luật cắt độ dài / luật `null` cho 3 trường ngày.
//   Khai kênh mới = thêm 1 dòng vào `KENH`.
const KENH = {
  ERP_GHI_IN_TEM: {
    nhan: 'ghi-in-tem',
    url: () => env.erp.ghiInTemUrl,
    timeoutMs: () => env.erp.ghiInTemTimeoutMs,
    retry: () => env.erp.ghiInTemRetry,
    // ⚠ 05/11/2026 proc `MES_spr_MES2SF0` thêm `@pLabtp` + `@pLabtpCuoi` (CHỈ SF0, 4 proc còn lại không có):
    //   1/0 = in 1 đầu (BTP trước) · 0/1 = in đầu còn lại (BTP cuối) · 0/0 = in bình thường. `r` = payload thô (`taoPayload`).
    //   Router cũ chưa đọc 2 khóa này ⇒ proc lấy mặc định 0 ⇒ phiếu vẫn ghi, chỉ chưa phân biệt được đầu in.
    // ⚠ 10/11/2026 proc SF0 ALTER thêm 3 tham số IN KIẾNG — tên khóa JSON = tên tham số bỏ chữ `p`:
    //   `Kieng` ⇒ `@pKieng nvarchar(20)` (mã hàng hóa ERP của loại kiếng) · `HsKieng` ⇒ `@pHsKieng int` (1 tấm chia bao
    //   nhiêu phần) · `SoluongKieng` ⇒ `@pSoluongKieng int` (số lượng kiếng NGƯỜI IN NHẬP cho tem). Tem thường ⇒ '' / 0 / 0.
    //   Router `docs/erp-router/ghi-in-tem.js` (3 tham số proc KHÔNG có mặc định ⇒ router luôn truyền đủ).
    // ⚠ 12/11/2026 proc SF0 ALTER thêm `@pSLBSCty int` · `@pSLBSKhachHang int` (SL bổ sung do CÔNG TY / do KHÁCH HÀNG, không mặc
    //   định ⇒ router luôn truyền). Số nhập theo ĐỢT VẢI bổ sung ⇒ chỉ TEM ĐẦU của đợt mang số, tem sau 0 (người dùng chốt —
    //   cộng phiếu ERP ra đúng số đợt). Tem không bổ sung ⇒ 0 / 0. Xem `production.repository duLieuGhiInTem`.
    // ⚠ 14/11/2026 (người dùng chốt): CHỈ SF0 — ca trưởng / chuyền trưởng / thợ in TRỐNG ⇒ gửi `-` (không gửi chuỗi rỗng).
    them: (b, r = {}) => ({
      ...gachNeuTrong(b),
      Labtp: r.Labtp ? 1 : 0, LabtpCuoi: r.LabtpCuoi ? 1 : 0,
      Kieng: chuoi(r.Kieng, 20), HsKieng: soNguyen(r.HsKieng), SoluongKieng: soNguyen(r.SoluongKieng),
      SLBSCty: soNguyen(r.SLBSCty), SLBSKhachHang: soNguyen(r.SLBSKhachHang),
    }),
  },
  ERP_GUI_SUA_DAT: {
    nhan: 'gui-sua-dat',
    url: () => env.erp.guiSuaDatUrl,
    timeoutMs: () => env.erp.guiSuaDatTimeoutMs,
    retry: () => env.erp.guiSuaDatRetry,
    // ⚠⚠ 14/10/2026 proc `MES_spr_MES2SK6` ĐỔI THAM SỐ (người dùng gửi bản ALTER): bỏ `@pBarcodeSua`, thay bằng
    //   `@pBarcodeSua16` = NHÃN HÀNG LỖI của tem GỐC (`16` + 10 số sau của mã tem 15 — nhãn hàng vào Sửa) ·
    //   `@pBarcodeSua17` = mã TEM 17 của lượt sửa. `BarcodeSua16` do `suaDatErp` gắn vào payload (`r` = payload
    //   thô, trước `chuanHoa`).
    // ⚠ 27/11/2026 (người dùng: "SK6 đâu có tham số BarcodeIn / BarcodeSua"): KHÔNG gửi 2 khóa đó nữa (`boKhoa`) — router
    //   đang chạy đọc `BarcodeSua17 || BarcodeSua || BarcodeIn` nên chỉ cần `BarcodeSua17`.
    them: (b, r = {}) => ({
      BarcodeSua16: chuoi(r.BarcodeSua16, 20),
      BarcodeSua17: b.BarcodeIn,
    }),
    boKhoa: ['BarcodeIn'],
  },
  // ⚠ NHẬN SỬA (26/11/2026) — proc `MES_spr_MES2JH0`: 18 tham số = bộ 20 của ghi-in-tem BỎ `@pBarcodeIn` · `@pSoluongloi` ·
  //   `@pSOLUONGTHIEU` · `@pGCMauvai`, THÊM `@pBarcodeSua16` (nhãn 16 của tem) + `@pBarcodeSua17` (lúc nhận chưa có tem 17 ⇒ '').
  //   Thân gửi đi CHỈ có 18 khóa của proc (`boKhoa` bỏ 4 khóa thừa); mã tem 15 vẫn dùng nội bộ (lưới mã ERP, cột Mã ở Lịch sử).
  ERP_GUI_NHAN_SUA: {
    nhan: 'gui-nhan-sua',
    url: () => env.erp.guiNhanSuaUrl,
    timeoutMs: () => env.erp.guiNhanSuaTimeoutMs,
    retry: () => env.erp.guiNhanSuaRetry,
    them: (b, r = {}) => ({
      BarcodeSua16: chuoi(r.BarcodeSua16, 20),
      BarcodeSua17: chuoi(r.BarcodeSua17, 20),
    }),
    boKhoa: ['BarcodeIn', 'Soluongloi', 'SOLUONGTHIEU', 'GCMauvai'],
  },
  ERP_GUI_KIEM_PHAM: {
    nhan: 'gui-kiem-pham',
    url: () => env.erp.guiKiemPhamUrl,
    timeoutMs: () => env.erp.guiKiemPhamTimeoutMs,
    retry: () => env.erp.guiKiemPhamRetry,
    // ⚠⚠ ĐỔI 27/09/2026: kiểm phẩm gọi proc **`MES_spr_MES2Sh6`** (loaict SH6), KHÔNG phải SK6.
    //   SH6 nhận mã tem ở `@pBarcodeIn` (y hệt ghi-in-tem) ⇒ KHÔNG gửi khóa `BarcodeSua` nữa.
    //   Proc tự đổi 2 số đầu thành 16 cho `MaboSua`, và XÓA phiếu cùng Soctcu(=IDMES)+SH6 trước khi
    //   tạo lại ⇒ gửi lại với cùng IDMES không đẻ phiếu trùng.
    // ⚠ 23/11/2026 proc thêm `@pBarcode17 nvarchar(20)` ⇒ khóa `Barcode17` = tem 17 của lượt GIAO TRƯỚC (không có ⇒ '');
    //   `BarcodeIn` luôn là tem 15 (25/11/2026).
    them: (b, r = {}) => ({ Barcode17: chuoi(r.Barcode17, 20) }),
  },
  // ⚠⚠ OQC BỐC MẪU (02/10/2026) — proc `MES_spr_MES2QO6`, CÙNG 20 tham số nhưng mã tem ở `@pBarcodeSua`
  //   (như SK6) ⇒ gửi kèm khóa `BarcodeSua`. Mã ở đây đã là mã ĐÚNG NHƯ NHÃN của nguồn OQC (15/17/13) —
  //   `quality/oqcErp.js` đặt `BarcodeIn` trước khi gọi.
  ERP_GUI_OQC: {
    nhan: 'gui-oqc',
    url: () => env.erp.guiOqcUrl,
    timeoutMs: () => env.erp.guiOqcTimeoutMs,
    retry: () => env.erp.guiOqcRetry,
    them: (b) => ({ BarcodeSua: b.BarcodeIn }),
    // Router `/gui-erp-oqc` tự dựng ngày bằng `ngayGioVN` (Date.UTC) ⇒ phải gửi dạng VN, KHÔNG đuôi Z.
    kieuNgay: 'VN',
  },
  // ⚠⚠ TEM 13 GIA CÔNG (27/09/2026) — proc `MES_spr_MES2JQ6` (loaict JQ6), CÙNG 20 tham số `@pBarcodeIn`.
  //   Mỗi TEM tạo ra = 1 lượt gọi với IDMES RIÊNG (proc khóa phiếu theo Soctcu = IDMES).
  //   Thay cho `ghi-in-tem` (SF0): tem gia công KHÔNG in ở chuyền, gửi SF0 là cộng vào sản lượng in.
  ERP_GUI_TEM_GIA_CONG: {
    nhan: 'gui-tem-gia-cong',
    url: () => env.erp.guiTemGiaCongUrl,
    timeoutMs: () => env.erp.guiTemGiaCongTimeoutMs,
    retry: () => env.erp.guiTemGiaCongRetry,
    // ⚠ Tem 13 không có giờ SX ⇒ Tugio/Dengio NULL ⇒ proc JQ6 hỏng "Cannot insert NULL into column 'Ngay'
    //   (SX_nhatkychuyengiao)" (ca thật 01/10/2026, tem 132608023199). Lấy MỐC NHẬN HÀNG = lúc tạo tem.
    thieuGioLayMocTao: true,
  },
};

// Dựng 20 trường từ 1 dòng `production.repository.duLieuGhiInTem` — DÙNG CHUNG cho tem 15
// (`production.service.guiGhiInTem`) và tem 17 (`quality/suaDatErp`). Viết 2 bản là 2 bên lệch luật.
//   `soLuong` truyền vào khi SL cần báo ≠ SL tem (gia công: báo ĐẠT; sửa đạt: báo SL của LƯỢT).
function taoPayload(r, { idMes, soLuong = null, soLuongHuy = 0, soLuongThieu = 0 } = {}) {
  const laBoSung = r.la_bo_sung === true;
  return {
    IDMES: idMes,
    Ngayct: r.ngay_ct,
    Ngayca: r.ma_ngay_ca,
    Tugio: r.tu_gio,
    Dengio: r.den_gio,
    // 3 trường NGƯỜI mang HỌ TÊN tới `chuanHoa`, ở đó mới đổi sang mã số nhân viên (xem `maHoacTen`).
    Chuyentruong: r.chuyen_truong,
    Catruong: r.ca_truong,
    dsthoin: r.tho_in,
    // TỔ IN (mig 084) — chưa gán / chưa chạy migration ⇒ `chuanHoa` đổi thành ''.
    Toin: r.ma_to,
    banin: chuanMaChuyen(r.ma_chuyen), // mã ERP — `M1A-1B` → `1A1B`, `MRB1` → `RB1` (09/10/2026)
    IDDotNhanvai: r.id_dot_nhan_vai,
    DDHID: r.ddh_id,
    DDHsubID: r.ddh_sub_id,
    BarcodeIn: r.ma_tem,
    // Chỉ điền khi đợt vải THẬT SỰ là loại BỔ SUNG; ngược lại gửi giá trị RỖNG ĐÚNG KIỂU.
    inbosung: laBoSung ? 1 : 0,
    Lenhbosung: laBoSung ? r.ma_lenh_san_xuat : '',
    Soluong: soLuong != null ? Number(soLuong) || 0 : r.so_luong,
    Soluongloi: Number(soLuongHuy) || 0,
    SOLUONGTHIEU: Number(soLuongThieu) || 0,
    GCMauvai: r.gc_mau_vai,
    // Không thuộc 20 trường — chỉ kênh ERP_GHI_IN_TEM đọc (`KENH.them`). Bảng luật của proc KHÔNG có ca 1/1 ⇒ tem lỡ tích
    //   cả 2 ô (dữ liệu cũ) tính là BTP trước — cùng ưu tiên với luật không in nhãn + trần số lượng của tem BTP trước.
    Labtp: r.btp_truoc ? 1 : 0,
    LabtpCuoi: !r.btp_truoc && r.btp_cuoi ? 1 : 0,
    // In kiếng (mig 126/127) — chỉ kênh ERP_GHI_IN_TEM đọc. SL kiếng = số người in nhập (`tem.so_luong_kieng`); tem in
    //   trước mig 127 (chưa lưu số) ⇒ lùi ⌈SL in ÷ hệ số⌉. Tem thường ⇒ '' / 0 / 0.
    Kieng: r.ma_kieng || '',
    HsKieng: r.ma_kieng ? Math.round(Number(r.he_so_kieng) || 0) : 0,
    SoluongKieng: !r.ma_kieng ? 0
      : r.so_luong_kieng != null ? Number(r.so_luong_kieng) || 0
        : Number(r.he_so_kieng) > 0
          ? Math.ceil((soLuong != null ? Number(soLuong) || 0 : Number(r.so_luong) || 0) / Number(r.he_so_kieng)) : 0,
    // SL bổ sung công ty / khách (proc SF0 12/11/2026) — chỉ kênh ERP_GHI_IN_TEM đọc. ⚠ 16/11/2026 (mig 135, người dùng chốt
    //   "theo từng 1 tem"): MỖI TEM gửi số của chính nó (`tem.sl_bo_sung_*`, nhập lúc in / Sửa tem). DB chưa chạy mig 135
    //   (`co_bs_tem` false) ⇒ luật cũ: Σ các đợt BỔ SUNG, CHỈ ở tem đầu (`la_tem_dau_dot`), tem sau 0.
    SLBSCty: r.co_bs_tem ? Number(r.tem_bs_cty) || 0 : (r.la_tem_dau_dot ? Number(r.sl_bs_cty) || 0 : 0),
    SLBSKhachHang: r.co_bs_tem ? Number(r.tem_bs_khach) || 0 : (r.la_tem_dau_dot ? Number(r.sl_bs_khach) || 0 : 0),
    // Không thuộc 20 trường (`chuanHoa` bỏ đi) — chỉ để kênh `thieuGioLayMocTao` bù Tugio/Dengio.
    MocTao: r.moc_tao || null,
    // Cũng không thuộc 20 trường: mã số nhân viên của tài khoản ca trưởng ⇒ `chuanHoa` đặt vào `Catruong`.
    CatruongMsnv: r.ca_truong_msnv || null,
  };
}

async function goiMotLan(body, k = KENH.ERP_GHI_IN_TEM) {
  const url = k.url();
  // ⚠ LOG CẢ URL: bài học 2026-08-11 (gọi nhầm host LAN) mất rất lâu mới tìm ra vì thông điệp lỗi
  //   chỉ ghi "timeout" mà không nói đang gọi ĐI ĐÂU.
  console.log(`[${k.nhan}] → POST ${url} (IDMES ${body.IDMES}, tem ${body.BarcodeIn || body.BarcodeSua17 || body.BarcodeSua16 || '?'})`);
  const res = await axios.post(url, body, {
    timeout: k.timeoutMs(),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(env.erp.apiHeaders || {}) },
    proxy: erpProxy(),
    validateStatus: () => true,
  });
  const data = typeof res.data === 'string' ? safeJson(res.data) : res.data;

  // ⚠⚠ LỖI CŨNG PHẢI GIỮ NGUYÊN PHẢN HỒI ERP (19/08/2026 — người dùng yêu cầu: "dù thành công hay
  //   thất bại cũng lưu message lại"). Bản cũ chỉ nhét 300 ký tự đầu vào CHUỖI lỗi rồi ném đi, nên
  //   `nhan` trong `audit_log` là NULL ở mọi dòng lỗi — mất hẳn `message`/`error` mà ERP nói ra.
  //   Nay đính kèm phản hồi vào chính đối tượng lỗi để `ghiInTem` lưu y như nhánh thành công.
  //   Ca thật 14/08: ERP trả `{"success":false,"message":"Lỗi ghi in tem","error":"String or binary
  //   data would be truncated."}` — câu `error` đó mới là thứ chỉ ra cột nào bị tràn.
  const kemPhanHoi = (msg) => {
    const e = new Error(msg);
    e.phanHoi = data ?? res.data ?? null;   // nguyên văn thân phản hồi
    e.httpStatus = res.status;
    return e;
  };

  if (res.status < 200 || res.status >= 300) {
    // Router ERP trả `{ success:false, message, error }` kèm HTTP 500 — `error` là câu của SQL Server.
    const chiTiet = data && (data.error || data.message)
      ? `${data.message || ''}${data.error ? ` — ${data.error}` : ''}`.trim()
      : String(typeof res.data === 'string' ? res.data : JSON.stringify(res.data || {})).slice(0, 300);
    throw kemPhanHoi(`ERP trả về HTTP ${res.status}${chiTiet ? ` — ${chiTiet}` : ''}`);
  }
  if (data && data.success === false) {
    throw kemPhanHoi(`${data.message || 'ERP trả về success=false'}${data.error ? ` — ${data.error}` : ''}`);
  }

  // ⚠⚠ `returnValue` LÀ MÃ TRẢ VỀ CỦA STORED PROCEDURE, KHÔNG PHẢI HTTP status. Router ERP bọc
  //   `request.execute('MES_spr_MES2SF0')` trong try/catch, nên proc chạy XONG mà `RETURN` mã khác 0
  //   (lỗi NGHIỆP VỤ: trùng tem, sai đợt nhận vải…) thì router VẪN trả `success: true`.
  //   ⇒ MES không được coi mỗi `success` là đủ: giữ nguyên `returnValue` để đối chiếu, và cảnh báo
  //   ra log khi khác 0. CỐ Ý KHÔNG ném lỗi ở đây — chưa rõ bảng mã của proc, ném bừa sẽ chặn in tem
  //   vì một mã có thể hoàn toàn bình thường.
  if (data && data.returnValue != null && Number(data.returnValue) !== 0) {
    console.warn(`[${k.nhan}] ⚠ ERP nhận nhưng proc trả returnValue=${data.returnValue}`
      + ` (IDMES ${body.IDMES}, tem ${body.BarcodeIn}) — kiểm tra ở Hệ thống > Cài đặt API > Lịch sử`);
  }
  return data || {};
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// Proxy giống hệt `erpTemBarcode`/`erpsync.service` — undefined thì axios tự đọc HTTP_PROXY env.
function erpProxy() {
  if (!env.erp.proxyUrl) return undefined;
  try {
    const u = new URL(env.erp.proxyUrl);
    return { host: u.hostname, port: Number(u.port) || 80, protocol: u.protocol.replace(':', '') };
  } catch { return undefined; }
}

// Dựng ĐÚNG thân sẽ gửi ERP của 1 bản ghi (chuẩn hóa + mã số nhân viên + trường riêng của kênh), KHÔNG gửi.
//   Dùng chung cho `ghiInTem` và bộ sinh script SQL Server (`scripts/taoSqlServerGuiLai.js`).
async function dungThanGui(row, maApi = 'ERP_GHI_IN_TEM') {
  const k = KENH[maApi] || KENH.ERP_GHI_IN_TEM;
  const vao = k.thieuGioLayMocTao && row.MocTao
    ? { ...row, Tugio: row.Tugio || row.MocTao, Dengio: row.Dengio || row.MocTao }
    : row;
  // Tra họ tên → mã số nhân viên; gom các tên KHÔNG tra được để cảnh báo (các tên đó vẫn gửi dạng tên gọi).
  const tra = await boTraMaNhanVien();
  const khongCoMa = [];
  const traMa = (ten) => {
    const ma = tra(ten);
    if (!ma && String(ten == null ? '' : ten).trim()) khongCoMa.push(String(ten).trim());
    return ma;
  };
  const body = chuanHoa(vao, k.kieuNgay || 'Z', traMa);
  if (khongCoMa.length) {
    console.warn(`[${k.nhan}] ⚠ Không tra được mã số nhân viên của: ${[...new Set(khongCoMa)].join(' · ')}`
      + ` (tên gõ tay hoặc trùng họ tên) — gửi TÊN GỌI (tem ${body.BarcodeIn})`);
  }
  if (k.them) Object.assign(body, k.them(body, vao));
  // Khóa KHÔNG phải tham số của proc kênh này (`boKhoa`, 27/11/2026) ⇒ bỏ khỏi thân gửi đi (mã tem vẫn nằm ở `row.BarcodeIn`).
  (k.boKhoa || []).forEach((x) => { delete body[x]; });
  // Nút "Gửi lại ERP" (30/11/2026): giữ đúng Ngayct / Ngayca / Tugio / Dengio của lần gửi cũ — `utils/erpGiuNgayGio.js`.
  require('./erpGiuNgayGio').apVao(maApi, body);
  return body;
}

// Mã tem để LOG / kiểm "mã ERP cấp" — thân có thể đã bỏ `BarcodeIn` (`boKhoa`) ⇒ lấy từ bản ghi thô.
const maCuaLuot = (row, body) => String((body && body.BarcodeIn) || (row && row.BarcodeIn) || '').trim();

// Gửi 1 bản ghi. KHÔNG NÉM LỖI — luôn trả { ok, body, data? , error? }.
// `maApi` = kênh trong `KENH` (mặc định `ERP_GHI_IN_TEM` ⇒ mọi call-site cũ không đổi).
async function ghiInTem(row, { maApi = 'ERP_GHI_IN_TEM' } = {}) {
  const k = KENH[maApi] || KENH.ERP_GHI_IN_TEM;
  const body = await dungThanGui(row, maApi);
  const ma = maCuaLuot(row, body);
  // Tắt ở Hệ thống > Cài đặt API (mig 083); chưa có dòng cấu hình thì lấy mặc định `.env`.
  if (!(await apiBat(maApi))) {
    console.log(`[${k.nhan}] ⏸ ĐANG TẮT (Hệ thống > Cài đặt API) — bỏ qua tem ${ma}`);
    return { ok: false, bo_qua: true, body };
  }
  // Lưới an toàn: mã tem chưa phải mã ERP cấp ⇒ KHÔNG gọi ERP (xem `laMaTemErp`). Bên gọi tự ghi lịch sử lỗi.
  const maChuaErp = [ma, ...('BarcodeSua' in body ? [body.BarcodeSua] : [])].find((m) => !laMaTemErp(m));
  if (maChuaErp !== undefined) {
    const error = `Chưa có mã tem do ERP cấp (đang là "${maChuaErp || 'trống'}") — CHƯA GỬI ERP`;
    console.warn(`[${k.nhan}] ⏸ ${error}`);
    return { ok: false, chua_co_ma: true, body, error };
  }
  const soLan = Math.max(1, k.retry());
  const cacLanLoi = []; // các lần thử hỏng — bên gọi ghi vào lịch sử (`erpThuLai.thuCua`)
  let loiCuoi;
  for (let i = 1; i <= soLan; i += 1) {
    const batDauLan = Date.now();
    try {
      // Xếp hàng theo URL kênh + chờ lâu sau timeout — xem `utils/erpThuLai.js` (lỗi ERP 2 dòng / 1 tem).
      const data = await xepHang(k.url(), () => goiMotLan(body, k));
      console.log(`[${k.nhan}] ✓ Đã báo ERP (IDMES ${body.IDMES}, tem ${ma}, lần ${i})`);
      return { ok: true, body, data, so_lan_thu: i, cac_lan_loi: cacLanLoi };
    } catch (e) {
      loiCuoi = e;
      ghiLanLoi(cacLanLoi, i, batDauLan, e);
      if (i < soLan) {
        const cho = thoiGianCho(i, e);
        console.warn(`[${k.nhan}] ⟳ Báo ERP lỗi (lần ${i}/${soLan}${laTimeout(e) ? ', TIMEOUT — chờ ERP chạy xong lượt cũ' : ''}),`
          + ` thử lại sau ${cho / 1000}s: ${e.message}`);
        await sleep(cho);
      }
    }
  }
  const error = `${loiCuoi && loiCuoi.message} (${k.url()})`;
  console.error(`[${k.nhan}] ✗ Không báo được ERP sau ${soLan} lần — tem ${ma}: ${error}`);
  // ⚠ TRẢ CẢ `data` Ở NHÁNH LỖI: phản hồi nguyên văn của ERP (nếu có) được `goiMotLan` đính vào lỗi.
  //   Lỗi mạng/timeout thì không có gì để trả → `null`, đúng bản chất "chưa tới được ERP".
  return { ok: false, body, error, data: (loiCuoi && loiCuoi.phanHoi) || null, so_lan_thu: soLan, cac_lan_loi: cacLanLoi };
}

module.exports = {
  ghiInTem, dungThanGui, chuanHoa, taoPayload, THU_TU_TRUONG, DAI_TOI_DA, KENH, laMaTemErp, ghiChuaCoMaErp, ghiChuaGuiDuoc,
};

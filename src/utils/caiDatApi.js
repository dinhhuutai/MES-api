'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// BẬT / TẮT CÁC API ERP NGAY TRÊN GIAO DIỆN (mig 083, bảng `cai_dat_api`)
// Trang **Hệ thống > Cài đặt API**. Trước đây chỉ tắt được bằng biến `.env` ⇒ phải sửa file trên
// máy chủ + restart BE; nay bấm 1 nút là có hiệu lực ngay.
//
// ⚠⚠ FAIL-OPEN Ở MỌI NHÁNH LỖI: thiếu bảng (chưa chạy mig 083) / DB chớp mạng ⇒ dùng **giá trị mặc
//   định lấy từ `.env`** chứ KHÔNG tắt bừa. Tắt nhầm API mã tem là cả xưởng ngừng in được tem —
//   hậu quả nặng hơn nhiều so với việc một cấu hình chậm có hiệu lực vài giây.
//
// ⚠ KHÔNG query DB mỗi lần in tem: giữ cache trong RAM (TTL 30s) — cùng khuôn `utils/phienCache.js`.
//   `xoaCache()` gọi NGAY sau khi lưu nên bấm nút là ăn liền, không phải chờ hết TTL.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../config/db');
const env = require('./../config/env');

// Danh mục API — nằm ở CODE (như `VI_TRI_IN` của mẫu tem, `TRANG_PAIN` của hiển thị phương án in)
// ⇒ thêm API mới chỉ khai ở đây, KHÔNG cần migration.
//   `macDinh()` = giá trị dùng khi chưa có dòng trong DB (giữ nguyên hành vi của biến `.env` cũ).
//   `url()`     = URL đang thực sự gọi, để trang cài đặt hiện ra + nút "Thử kết nối" dùng.
const DANH_MUC_API = [
  {
    // ⚠ `ma_api` GIỮ NGUYÊN 'ERP_BARCODE_TEM' dù endpoint đã đổi tên thành `/barcode-tem-15`:
    //   nó là KHÓA của bảng `cai_dat_api` và là `hanh_dong` của mọi dòng lịch sử trong `audit_log`.
    //   Đổi mã = mất dòng bật/tắt đang lưu + mất sạch lịch sử 51 lượt gọi đã ghi trên prod.
    ma: 'ERP_BARCODE_TEM',
    ten: 'Lấy mã tem 15 (in ở chuyền) từ ERP',
    mo_ta: 'Gọi mỗi lần TẠO TEM MỚI để xin barcode 12 số bắt đầu bằng 15. TẮT ⇒ MES tự sinh mã dạng TEM00123 '
      + '(vẫn quét được trong MES, nhưng máy quét bên ERP KHÔNG đọc được).',
    canh_bao: 'Tắt thì tem in ra không quét được bằng máy quét của ERP.',
    macDinh: () => true,
    url: () => env.erp.barcodeTemUrl,
  },
  // ─── MÃ TEM RIÊNG CHO TEM 17 / TEM 13 (thêm 06/09/2026) ────────────────────
  // Trước đây 2 công đoạn này KHÔNG xin mã: lấy mã tem 15 rồi thay 2 số đầu ⇒ ERP không phân biệt
  // được nhãn 15 với nhãn 17/13 của cùng lô. Nay mỗi loại một dãy số riêng.
  {
    ma: 'ERP_BARCODE_TEM_17',
    ten: 'Lấy mã tem 17 (sửa đạt) từ ERP',
    mo_ta: 'Gọi khi xác nhận SỬA ĐẠT lần đầu của một tem — xin barcode 12 số bắt đầu bằng 17. '
      + 'TẮT ⇒ lùi về cách cũ: lấy mã tem gốc rồi thay 2 số đầu thành 17.',
    canh_bao: 'Tắt thì tem 17 dùng lại 10 số đuôi của tem gốc — ERP không phân biệt được 2 nhãn.',
    macDinh: () => true,
    url: () => env.erp.barcodeTem17Url,
  },
  {
    ma: 'ERP_BARCODE_TEM_13',
    ten: 'Lấy mã tem 13 (gia công về) từ ERP',
    mo_ta: 'Gọi khi Kế hoạch bấm "Nhận hàng → OQC" — xin barcode 12 số bắt đầu bằng 13. '
      + 'TẮT ⇒ lùi về cách cũ: xin mã tem 15 rồi in nhãn với tiền tố 13.',
    canh_bao: 'Tắt thì tem 13 mang mã của dãy tem 15 — ERP không phân biệt được 2 nhãn.',
    macDinh: () => true,
    url: () => env.erp.barcodeTem13Url,
  },
  {
    ma: 'ERP_GHI_IN_TEM',
    ten: 'Báo ERP mỗi lần in tem',
    mo_ta: 'Gửi ngược lên ERP thông tin lượt in (proc MES_spr_MES2SF0). Chạy ngầm — TẮT hay lỗi đều '
      + 'KHÔNG ảnh hưởng việc in tem.',
    canh_bao: null,
    macDinh: () => env.erp.ghiInTemEnabled,
    url: () => env.erp.ghiInTemUrl,
    // API DUY NHẤT cho giới hạn theo code phần — để chạy thử vài phần in rồi mới mở toàn bộ.
    // ⚠ Cố ý KHÔNG mở cho 2 API kia: "Lấy mã tem" mà lọc thì cùng 1 lệnh gom set có thể ra 2 loại
    //   mã khác nhau; "Đồng bộ đợt vải" kéo dữ liệu ở MỨC ERP, chưa biết code phần nào cho tới khi
    //   xử lý xong nên lọc ở đó vô nghĩa.
    loc_code_phan: true,
  },
  // ─── 3 API PHIẾU GIAO / PHÂN LOẠI LỖI (thêm 04/09/2026) ─────────────────────
  // Khai ở đây là XONG: trang *Cài đặt API* tự hiện thêm 3 dòng (bật/tắt · URL · Thử kết nối · Lịch sử)
  // vì trang dựng theo danh mục backend trả về. KHÔNG cần migration, KHÔNG cần sửa FE.
  {
    ma: 'ERP_LAY_ID_PHIEU_GIAO',
    ten: 'Lấy ID phiếu giao từ ERP',
    mo_ta: 'Gọi khi TẠO PHIẾU GIAO để xin số phiếu do ERP cấp. TẮT ⇒ MES tự sinh mã phiếu giao như '
      + 'trước (ERP sẽ không đối soát được theo số này).',
    canh_bao: 'Mỗi lần gọi TIÊU MỘT SỐ của ERP — giống API lấy mã tem.',
    macDinh: () => true,
    url: () => env.erp.layIdPhieuGiaoUrl,
  },
  {
    ma: 'ERP_GUI_PHIEU_GIAO',
    ten: 'Gửi phiếu giao sang ERP',
    mo_ta: 'Đẩy nội dung phiếu giao (danh sách tem + số lượng) sang ERP. Chạy ngầm — TẮT hay lỗi đều '
      + 'KHÔNG chặn việc xác nhận giao hàng.',
    canh_bao: null,
    macDinh: () => env.erp.guiPhieuGiaoEnabled,
    url: () => env.erp.guiPhieuGiaoUrl,
  },
  {
    ma: 'ERP_GUI_PHAN_LOAI_LOI',
    ten: 'Gửi phân loại lỗi sang ERP',
    mo_ta: 'Đẩy phiếu phân loại lỗi (loại lỗi · biện pháp · SL sửa/hủy) sang ERP mỗi lần lưu. '
      + 'Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc lưu phiếu.',
    canh_bao: null,
    macDinh: () => env.erp.guiPhanLoaiLoiEnabled,
    url: () => env.erp.guiPhanLoaiLoiUrl,
  },
  // SỬA ĐẠT tem 17 (21/09/2026) — proc RIÊNG `MES_spr_MES2SK6` để KHÔNG cộng vào sản lượng in.
  {
    ma: 'ERP_GUI_SUA_DAT',
    ten: 'Gửi sửa đạt (tem 17) sang ERP',
    mo_ta: 'Gửi ĐÚNG 1 LẦN mỗi lượt xác nhận SỬA ĐẠT (proc MES_spr_MES2SK6, cùng 20 tham số với "Báo ERP mỗi lần in tem", '
      + 'mã tem ở BarcodeSua16 = nhãn 16 của tem gốc · BarcodeSua17 = tem 17 của lượt; ngày ca/ngày chứng từ = ngày của lượt sửa). '
      + 'In lại tem 17 KHÔNG gửi lại. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc xác nhận sửa; '
      + 'lượt trượt gửi lại ở sidebar "Đã hoàn thành" của màn Sửa.',
    canh_bao: null,
    macDinh: () => env.erp.guiSuaDatEnabled,
    url: () => env.erp.guiSuaDatUrl,
  },
  // NHẬN SỬA (26/11/2026) — /gui-erp-nhan-sua → proc MES_spr_MES2JH0. Luật ở `quality/nhanSuaErp.js`.
  {
    ma: 'ERP_GUI_NHAN_SUA',
    ten: 'Gửi nhận sửa sang ERP',
    mo_ta: 'Gửi ĐÚNG 1 LẦN mỗi lượt NHẬN SỬA của 1 tem (proc MES_spr_MES2JH0): BarcodeSua16 = nhãn 16 của tem, Soluong = SL '
      + 'nhận của lượt, ngày CT / ngày ca / giờ = lúc nhận; chuyền (banin) · tổ · ca trưởng · chuyền trưởng · thợ in lấy theo '
      + 'phiếu IN TEM (SF0) của tem. Hủy lượt nhận ⇒ báo ERP hủy IDMES. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc nhận sửa.',
    canh_bao: 'Chỉ BẬT khi bên ERP đã có router /gui-erp-nhan-sua (bật trước thì mọi lượt nhận ghi lỗi ở Lịch sử).',
    macDinh: () => env.erp.guiNhanSuaEnabled,
    url: () => env.erp.guiNhanSuaUrl,
  },
  // GN TÍCH TEM GIAO (16/12/2026) — /gui-erp-tich-giao → proc MES_spr_MES2JQ0. Luật ở `delivery/tichGiaoErp.js`.
  {
    ma: 'ERP_GUI_TICH_GIAO',
    ten: 'Gửi tích tem giao (tem vào chờ giao) sang ERP',
    mo_ta: 'Mỗi lần GN TÍCH tem ở Giao hàng (proc MES_spr_MES2JQ0): 1 lần gọi cho mỗi nguồn còn giao của tem — Maquet = mã tem '
      + 'đúng nhãn (15 hàng KCS · 17 hàng sửa · 13 gia công), soluong = SL còn giao của nguồn đó lúc tích, Ngayct = giờ tích, '
      + 'nhanvien = MSNV người tích. Bỏ tích ⇒ báo ERP hủy IDMES. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc tích.',
    canh_bao: 'Chỉ BẬT khi bên ERP đã có router /gui-erp-tich-giao (bật trước thì mọi lượt tích ghi lỗi ở Lịch sử).',
    macDinh: () => env.erp.guiTichGiaoEnabled,
    url: () => env.erp.guiTichGiaoUrl,
  },
  // ĐỊNH MỨC HSKT (13/12/2026) — /hskt-dinh-muc → proc Mes_Spr_HSKT. Trang Kế hoạch tự động (`kehoachtudong/layDinhMucErp.js`).
  {
    ma: 'ERP_LAY_DINH_MUC_HSKT',
    ten: 'Lấy thông số in của HSKT',
    mo_ta: 'Đọc từ ERP (proc Mes_Spr_HSKT) theo mã HSKT: được chạy máy nào (pasbotext), mấy vòng tháo (vaipas, 0 ⇒ bỏ qua), số tấm trên 1 khuôn '
      + '(vaipastext, dạng a/b lấy số sau dấu /) ⇒ trang Kế hoạch tự động tính định mức. Mỗi HSKT chỉ hỏi 1 lần rồi lưu lại; chạy ngầm, chỉ ĐỌC, không ghi gì sang ERP.',
    canh_bao: 'Chỉ BẬT khi bên ERP đã có router /hskt-dinh-muc. Chưa bật thì định mức lấy từ kế hoạch cũ hoặc nhập tay trên trang.',
    macDinh: () => env.erp.layDinhMucHsktEnabled,
    url: () => env.erp.layDinhMucHsktUrl,
  },
  // KẾT QUẢ KIỂM KCS (24/09/2026) — /gui-erp-kiem-pham.
  {
    ma: 'ERP_GUI_KIEM_PHAM',
    ten: 'Gửi kết quả kiểm KCS (kiểm phẩm) sang ERP',
    mo_ta: 'Gửi ĐÚNG 1 LẦN mỗi lượt xác nhận KCS (proc MES_spr_MES2Sh6, cùng 20 tham số với "Báo ERP mỗi lần in tem": '
      + 'Soluong = SL đạt, Soluongloi = SL hư, SOLUONGTHIEU = SL thiếu). Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc xác nhận KCS.',
    canh_bao: null,
    macDinh: () => env.erp.guiKiemPhamEnabled,
    url: () => env.erp.guiKiemPhamUrl,
  },
  // KẾT QUẢ OQC BỐC MẪU (02/10/2026) — /gui-erp-oqc → proc MES_spr_MES2QO6.
  {
    ma: 'ERP_GUI_OQC',
    ten: 'Gửi kết quả OQC bốc mẫu sang ERP',
    mo_ta: 'Gửi ĐÚNG 1 LẦN mỗi lượt xác nhận OQC có hàng qua giao (đạt, hoặc không đạt nhưng cho giao ngoại lệ) — '
      + 'proc MES_spr_MES2QO6, cùng 20 tham số với "Báo ERP mỗi lần in tem", mã tem đúng như nhãn (15/17/13) ở BarcodeSua: '
      + 'Soluong = SL qua giao, Soluongloi = SL lỗi trong mẫu. Lượt không đạt nằm lại OQC KHÔNG gửi. '
      + 'Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc xác nhận OQC.',
    canh_bao: null,
    macDinh: () => env.erp.guiOqcEnabled,
    url: () => env.erp.guiOqcUrl,
  },
  // DỮ LIỆU RELEASE 1 / KẾ HOẠCH LỆNH (04/10/2026) — /gui-erp-release-1 → proc MES_spr_MES21X0.
  {
    ma: 'ERP_GUI_RELEASE_1',
    ten: 'Gửi dữ liệu Release 1 / kế hoạch lệnh sang ERP',
    mo_ta: 'Gửi sau mỗi lần Xác nhận Release 1 · Xác nhận kế hoạch tạm · Lập lại kế hoạch (proc MES_spr_MES21X0): '
      + 'chuyền, ngày/giờ kế hoạch, HSKT + chuỗi DsRelease mỗi lệnh × đợt vải 12 trường. Phần in inset (gom set) '
      + 'trong cùng thao tác nối chung 1 lượt gọi. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn thao tác kế hoạch.',
    canh_bao: null,
    macDinh: () => env.erp.guiRelease1Enabled,
    url: () => env.erp.guiRelease1Url,
  },
  // TEM 13 GIA CÔNG (27/09/2026) — /gui-du-lieu-tem-gia-cong → proc MES_spr_MES2JQ6.
  {
    ma: 'ERP_GUI_TEM_GIA_CONG',
    ten: 'Gửi dữ liệu tem gia công (tem 13) sang ERP',
    mo_ta: 'Mỗi tem 13 tạo lúc Kế hoạch nhận hàng gia công = 1 lượt gọi (proc MES_spr_MES2JQ6, cùng 20 tham số với '
      + '"Báo ERP mỗi lần in tem": Soluong = SL đạt, Soluongloi = SL hủy). In 2 tem cùng lúc ⇒ gọi 2 lần, mỗi tem 1 IDMES. '
      + 'In lại tem KHÔNG gửi lại. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc nhận hàng.',
    canh_bao: null,
    macDinh: () => env.erp.guiTemGiaCongEnabled,
    url: () => env.erp.guiTemGiaCongUrl,
  },
  // TRẢ VỀ GN ⇒ HỦY ĐỢT READY BÊN ERP (đổi 07/10/2026) — /gui-ds-huy-vai → proc SX_spr_DSPhieuNhanvaiReadyHuy.
  {
    ma: 'ERP_GUI_DS_HUY_VAI',
    ten: 'Hủy đợt READY bên ERP khi trả phần in về GN',
    mo_ta: 'Mỗi lần bấm "Trả về GN" (READY · QC · Release 1 · Test Run · Release 2 · Chờ chạy) ⇒ gửi các cặp '
      + '"code phần, IDDotReady" của đợt chưa sản xuất (@pDsPhanDotVai, proc SX_spr_DSPhieuNhanvaiReadyHuy). GN sửa + '
      + 'xác nhận lại trên ERP ⇒ đồng bộ đợt vải kéo về và phần in tự quay lại đúng màn đã trả về. TẮT/lỗi ⇒ phần in vẫn '
      + 'vào trang chờ sửa thông tin, GN bấm "Gửi hủy sang ERP" hoặc gửi lại ở Lịch sử.',
    canh_bao: 'Tắt thì ERP không gỡ đợt ⇒ không có đường tự quay về — GN phải xác nhận tay trên MES.',
    macDinh: () => env.erp.guiDsHuyVaiEnabled,
    url: () => env.erp.guiDsHuyVaiUrl,
  },
  // HỦY CHỨNG TỪ BÊN ERP THEO IDMES (14/10/2026) — /gui-idmes-huy → proc MES_spr_MES2SF0_Huy. Luật ở `utils/erpHuy.js`.
  {
    ma: 'ERP_GUI_HUY_IDMES',
    ten: 'Báo ERP hủy chứng từ khi hủy ở MES',
    mo_ta: 'Mỗi lần HỦY ở MES một lượt đã gửi ERP (hủy in tem · hủy tem gia công · hủy xác nhận KCS / Sửa / OQC · '
      + 'hủy phân loại lỗi · hủy phiếu giao) ⇒ gửi IDMES của lượt đó kèm ngày hủy, người hủy, lý do '
      + '(proc MES_spr_MES2SF0_Huy) để ERP hủy chứng từ tương ứng. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn việc hủy '
      + 'ở MES; lượt trượt gửi lại ở Lịch sử.',
    canh_bao: 'Tắt thì hủy ở MES mà chứng từ bên ERP VẪN CÒN — hai bên lệch số.',
    macDinh: () => env.erp.guiHuyIdMesEnabled,
    url: () => env.erp.guiHuyIdMesUrl,
  },
  // HỦY KẾ HOẠCH LỆNH bên ERP trước khi Lập lại kế hoạch (18/10/2026) — /gui-erp-release-1-huy → proc
  //   MES_spr_MES21X0_Huy. Luật ở `planning/release1Erp.js huyKeHoachCu`.
  {
    ma: 'ERP_GUI_HUY_RELEASE_1',
    ten: 'Hủy kế hoạch lệnh bên ERP trước khi lập lại kế hoạch',
    mo_ta: 'Mỗi lần Lập lại kế hoạch (kể cả Xác nhận Release 1 lệnh Test Run trả về) ⇒ TRƯỚC khi gửi kế hoạch mới '
      + '(API Release 1), gửi IDMES của lượt kế hoạch cũ đã gửi ERP (proc MES_spr_MES21X0_Huy) để ERP hủy kế hoạch đó. '
      + 'Mỗi lần HỦY LỆNH SẢN XUẤT (Hủy lệnh xác nhận › Hủy lệnh sản xuất, hủy tùy chọn, Test Run đổi phương án in…) '
      + 'cũng báo ERP hủy kế hoạch của lệnh. '
      + 'Lượt cũ có nhiều lệnh (inset) thì các lệnh còn lại được gửi lại cùng. Chạy ngầm — TẮT hay lỗi đều KHÔNG chặn '
      + 'việc lập lại kế hoạch; kế hoạch mới vẫn gửi; lượt trượt gửi lại ở Lịch sử.',
    canh_bao: 'Tắt thì ERP giữ cả kế hoạch cũ lẫn kế hoạch mới của lệnh.',
    macDinh: () => env.erp.guiHuyRelease1Enabled,
    url: () => env.erp.guiHuyRelease1Url,
  },
  // KÉO phần in đã sửa thông tin bên ERP về trang "Phần in chờ sửa thông tin" (25/09/2026) — NGỪNG 07/10/2026.
  {
    ma: 'ERP_DS_SUA_THONG_TIN',
    ten: 'Lấy phần in đã sửa thông tin từ ERP (đã ngừng)',
    mo_ta: 'ĐÃ NGỪNG từ 07/10/2026: không còn job gọi /ds-phan-in-sua-thong-tin. Phần in trả về GN nay quay lại qua '
      + '"Đồng bộ đợt vải từ ERP" khi GN xác nhận lại đợt trên ERP. Công tắc này không còn tác dụng — giữ để xem lịch sử cũ.',
    canh_bao: null,
    macDinh: () => env.erp.dsSuaThongTinEnabled,
    url: () => env.erp.dsSuaThongTinUrl,
  },
  {
    ma: 'ERP_DONG_BO_VAI',
    ten: 'Đồng bộ đợt vải từ ERP',
    mo_ta: 'Job tự chạy mỗi ' + env.erp.syncIntervalMin + ' phút để kéo phiếu nhận vải về READY. '
      + 'TẮT ⇒ job bỏ qua lượt chạy và nút "Đồng bộ ngay" cũng báo đang tắt.',
    canh_bao: 'Tắt lâu thì đợt vải mới từ ERP sẽ không lên MES.',
    macDinh: () => env.erp.syncEnabled,
    url: () => env.erp.phieuNhanVaiUrl,
  },
  // ─── HÀNG ĐỢI TỰ GỬI LẠI (06/11/2026, người dùng: "tem nào lỗi thì cho vào hàng đợi gửi lại, gửi đến lần thứ 5") ───
  // Không phải 1 API riêng: công tắc của job `jobs/erpTuGuiLai.job.js` (không URL — trang ẩn nút Thử kết nối).
  {
    ma: 'ERP_TU_GUI_LAI',
    ten: 'Tự gửi lại lượt gửi ERP bị lỗi',
    mo_ta: `Mỗi ${env.erp.tuGuiLaiPhut} phút gom các IDMES mà lần gửi mới nhất bị lỗi (báo ERP in tem · tem gia công · `
      + 'kiểm phẩm · sửa đạt · OQC · phân loại lỗi · phiếu giao) và gửi lại bằng đúng nút "Gửi lại ERP" (giữ IDMES + '
      + `ngày chứng từ), tới LẦN GỬI THỨ ${env.erp.tuGuiLaiToiDa} (tính cả lần đầu), giãn cách 2 → 5 → 15 → 30 phút. `
      + 'Bỏ qua bản ghi đã hủy ở MES. Hết lượt vẫn lỗi ⇒ nằm ở Lịch sử, lọc "Đang lỗi" để gửi lại bằng tay.',
    canh_bao: 'Tắt thì lượt gửi ERP lỗi (timeout, deadlock) nằm đó tới khi có người bấm "Gửi lại ERP".',
    macDinh: () => env.erp.tuGuiLaiEnabled,
    url: () => null,
    khong_url: true,
  },
];

// THỨ TỰ HIỆN ở trang Cài đặt API (01/12/2026, người dùng chốt): lấy mã tem 15 · 17 · 13 · ID phiếu giao ⇒ gửi dữ liệu theo dòng chảy
//   (in tem · kiểm KCS · phân loại lỗi · nhận sửa · sửa đạt · OQC · phiếu giao · Release 1 · tem gia công) ⇒ hủy (đợt READY · kế hoạch ·
//   chứng từ) ⇒ kéo về / đồng bộ ⇒ hàng đợi tự gửi lại. Sắp TẠI CHỖ lúc nạp ⇒ mọi chỗ đọc danh mục cùng thứ tự; API mới chưa khai
//   ở đây ⇒ xuống cuối (không mất).
const THU_TU_HIEN = [
  'ERP_BARCODE_TEM', 'ERP_BARCODE_TEM_17', 'ERP_BARCODE_TEM_13', 'ERP_LAY_ID_PHIEU_GIAO',
  'ERP_GHI_IN_TEM', 'ERP_GUI_KIEM_PHAM', 'ERP_GUI_PHAN_LOAI_LOI', 'ERP_GUI_NHAN_SUA', 'ERP_GUI_SUA_DAT', 'ERP_GUI_OQC',
  'ERP_GUI_TICH_GIAO', 'ERP_GUI_PHIEU_GIAO', 'ERP_GUI_RELEASE_1', 'ERP_GUI_TEM_GIA_CONG',
  'ERP_GUI_DS_HUY_VAI', 'ERP_GUI_HUY_RELEASE_1', 'ERP_GUI_HUY_IDMES',
  'ERP_LAY_DINH_MUC_HSKT', 'ERP_DS_SUA_THONG_TIN', 'ERP_DONG_BO_VAI', 'ERP_TU_GUI_LAI',
];
const viTriHien = (ma) => { const i = THU_TU_HIEN.indexOf(ma); return i < 0 ? THU_TU_HIEN.length : i; };
DANH_MUC_API.sort((a, b) => viTriHien(a.ma) - viTriHien(b.ma));

const MA_HOP_LE = new Set(DANH_MUC_API.map((x) => x.ma));
const TTL_MS = 30000;

let cache = null;      // { [ma]: bool } — chỉ những mã CÓ dòng trong DB
let cacheHan = 0;
let dangNap = null;    // gộp các lời gọi song song thành 1 query

function macDinhCua(ma) {
  const m = DANH_MUC_API.find((x) => x.ma === ma);
  try { return m ? !!m.macDinh() : true; } catch { return true; }
}

// Tách chuỗi code phần người dùng nhập (phẩy / xuống dòng / chấm phẩy) → mảng đã chuẩn hóa.
// ⚠ Khớp CHÍNH XÁC (chốt với người dùng) nên chỉ trim + viết HOA, KHÔNG bỏ dấu/không khớp chứa —
//   `ma_phan` toàn chữ-số-gạch nên viết hoa là đủ chống gõ thường.
const tachCodePhan = (s) => String(s || '')
  .split(/[,;\r\n]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);

// ⚠⚠ DÒ CỘT `code_phan` TRƯỚC KHI DÙNG (khuôn `temCoCot` mig 066) — cột này thêm SAU khi bảng
//   `cai_dat_api` đã lên production ⇒ có môi trường đã tạo bảng mà chưa có cột.
//   **KHÔNG được dựa vào try/catch quanh SELECT**: `napCache` nuốt lỗi rồi trả `{}` ⇒ fail-open ⇒
//   **toàn bộ cấu hình bật/tắt đã lưu bị bỏ qua, API nào cũng chạy theo mặc định `.env`**
//   — người dùng tắt API mà nó vẫn gọi, mà log thì chỉ có 1 dòng cảnh báo mờ nhạt.
//   (Lỗi thật 14/08/2026: prod chạy mig 083 bản cũ nên thiếu cột, lưu cấu hình ăn 42703.)
// Cache khi ĐÃ có cột; chưa có thì dò lại mỗi lần ⇒ chạy migration xong nhận ngay, khỏi restart BE.
let _coCotCodePhan = false;
async function coCotCodePhan() {
  if (_coCotCodePhan) return true;
  try {
    const { rows } = await query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='cai_dat_api' AND column_name='code_phan' LIMIT 1`
        .replace(/\s+/g, ' ')
    );
    _coCotCodePhan = rows.length > 0;
  } catch { _coCotCodePhan = false; }
  return _coCotCodePhan;
}

async function napCache() {
  const co = await coCotCodePhan();
  const { rows } = await query(`SELECT ma_api, bat${co ? ', code_phan' : ''} FROM cai_dat_api`);
  const m = {};
  for (const r of rows) m[r.ma_api] = { bat: r.bat !== false, code_phan: (co && r.code_phan) || null };
  return m;
}

async function layCache() {
  const now = Date.now();
  if (cache && now < cacheHan) return cache;
  if (!dangNap) {
    dangNap = napCache()
      .then((m) => { cache = m; cacheHan = Date.now() + TTL_MS; return m; })
      .catch((e) => {
        // Thiếu bảng / DB lỗi ⇒ KHÔNG chặn API nào. Cache rỗng trong TTL để khỏi spam query.
        console.warn(`[cai-dat-api] Không đọc được cấu hình (dùng mặc định .env): ${e.message}`);
        cache = {}; cacheHan = Date.now() + TTL_MS; return cache;
      })
      .finally(() => { dangNap = null; });
  }
  return dangNap;
}

// API này có đang BẬT không. Thiếu dòng trong DB ⇒ lấy mặc định từ `.env`.
async function apiBat(ma) {
  const m = await layCache();
  return Object.prototype.hasOwnProperty.call(m, ma) ? m[ma].bat : macDinhCua(ma);
}

// Danh sách code phần được phép gọi API này — `null` = KHÔNG giới hạn (áp dụng cho tất cả).
// ⚠ Trả `Set` (đã viết HOA) để bên gọi kiểm O(1); lệnh gom set in nhiều tem 1 lượt.
async function codePhanChoPhep(ma) {
  const m = await layCache();
  const ds = tachCodePhan(m[ma] && m[ma].code_phan);
  return ds.length ? new Set(ds) : null;
}

// Phần in này có được gọi API không (gộp cả 2 điều kiện: API bật + nằm trong danh sách giới hạn).
// ⚠ FAIL-OPEN: lỗi đọc cấu hình ⇒ `layCache` trả {} ⇒ không giới hạn gì.
async function apiChoPhepPhanIn(ma, maPhan) {
  if (!(await apiBat(ma))) return false;
  const cho = await codePhanChoPhep(ma);
  if (!cho) return true;
  return cho.has(String(maPhan || '').trim().toUpperCase());
}

function xoaCache() { cache = null; cacheHan = 0; }

// Danh sách đầy đủ cho trang cài đặt: trạng thái thật + URL đang gọi + mô tả.
async function danhSachCauHinh() {
  const m = await layCache();
  const coCot = await coCotCodePhan(); // tính 1 LẦN — `await` trong `.map()` sẽ ra Promise, không chạy
  return DANH_MUC_API.map((x) => ({
    ma: x.ma,
    ten: x.ten,
    mo_ta: x.mo_ta,
    canh_bao: x.canh_bao,
    url: (() => { try { return x.url(); } catch { return null; } })(),
    bat: Object.prototype.hasOwnProperty.call(m, x.ma) ? m[x.ma].bat : macDinhCua(x.ma),
    theo_mac_dinh: !Object.prototype.hasOwnProperty.call(m, x.ma),
    mac_dinh: macDinhCua(x.ma),
    // Giới hạn theo code phần — chỉ API nào khai `loc_code_phan` mới có ô này trên giao diện.
    loc_code_phan: !!x.loc_code_phan,
    khong_url: !!x.khong_url, // công tắc job (không gọi URL nào) — trang ẩn URL + nút Thử kết nối

    code_phan: (m[x.ma] && m[x.ma].code_phan) || '',
    so_code_phan: tachCodePhan(m[x.ma] && m[x.ma].code_phan).length,
    // FE dùng để hiện lời nhắc chạy migration thay vì để người dùng bấm Lưu rồi ăn lỗi khó hiểu.
    thieu_cot_code_phan: !!x.loc_code_phan && !coCot,
  }));
}

function urlCua(ma) {
  const m = DANH_MUC_API.find((x) => x.ma === ma);
  if (!m) return null;
  try { return m.url(); } catch { return null; }
}

module.exports = {
  DANH_MUC_API, MA_HOP_LE, apiBat, codePhanChoPhep, apiChoPhepPhanIn,
  xoaCache, danhSachCauHinh, urlCua, macDinhCua, tachCodePhan, coCotCodePhan,
};

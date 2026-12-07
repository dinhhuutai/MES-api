'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// MẪU TEM — danh mục VỊ TRÍ IN + TRƯỜNG DỮ LIỆU + hình dạng `bo_cuc_json` (mig 073).
//
// ⚠ Danh mục nằm ở CODE, không ở DB: thêm nút in mới / trường dữ liệu mới chỉ cần khai thêm ở đây
//   rồi gắn mẫu trên giao diện — KHÔNG cần migration (cùng khuôn với `utils/phuongAnIn.js`).
// ⚠ FE gương lại danh mục này qua API `GET /mau-tem/danh-muc` (không chép cứng sang FE — chép là
//   sớm muộn 2 bên lệch nhau).
// ─────────────────────────────────────────────────────────────────────────────

// KHỔ TEM — CỐ ĐỊNH (chốt 08/08/2026). Trùng khớp `SHEET_CSS` trong FE `printTemLabel.js`:
// tờ 110×80mm chứa 2 tem; khung tem TRÁI thu còn 51mm (lề phải 1mm) để kéo tem PHẢI vào trong 4mm.
// Vùng NỘI DUNG của cả 2 tem đều 49mm — người thiết kế chỉ làm việc trong vùng này.
const KHO_TEM = Object.freeze({
  to_rong_mm: 110, to_cao_mm: 80,
  tem_rong_mm: 55, tem_cao_mm: 80,
  noi_dung_rong_mm: 49, noi_dung_cao_mm: 78,
  le_tren_mm: 1, le_duoi_mm: 1, le_trai_mm: 1, le_phai_mm: 5,
});

// ─── VỊ TRÍ IN (nút in tem trong app) ───────────────────────────────────────
// `hai_khung_khac_nhau`: true = nhãn trái/phải là 2 bố cục KHÁC nhau (tem sản xuất: 15 + 16);
//                        false = in 2 nhãn GIỐNG hệt nhau (chỉ thiết kế khung trái, khung phải chép theo).
// `tien_to`: tiền tố công đoạn ghép vào mã tem cho từng khung (xem utils/temPrefix.js).
const VI_TRI_IN = Object.freeze([
  {
    ma: 'SX_IN_TEM', ten: 'Sản xuất — In tem', mau_goc: 'TEM_SX',
    mo_ta: 'Nút "In tem" ở sidebar Xác nhận chạy · in tem gom set (từng dòng) · Vượt sản xuất · In lại tem',
    man_hinh: 'Sản xuất > Xác nhận chạy', hai_khung_khac_nhau: true, tien_to: { trai: 15, phai: 16 },
  },
  {
    ma: 'KCS_IN_TEM_GIAO', ten: 'KCS — In tem giao', mau_goc: 'TEM_KCS_GIAO',
    mo_ta: 'Nút "In tem" (1 tem hoặc tích nhiều tem) trong sidebar Đã hoàn thành của màn KCS (tem 15 — KCS đạt)',
    man_hinh: 'Chất lượng > KCS', hai_khung_khac_nhau: false, tien_to: { trai: 15, phai: 15 },
    // 02/11/2026: chưa gắn mẫu riêng ⇒ in Y HỆT tem 15 = KHUNG TRÁI của mẫu đang gắn cho SX_IN_TEM (FE
    // `printTemLabel specKcsGiao.theoViTri`). Gắn mẫu riêng thì mẫu riêng thắng.
    theo_vi_tri: { ma: 'SX_IN_TEM', khung: 'trai', ten: 'Giống tem 15 (khung trái mẫu "Sản xuất — In tem")' },
  },
  {
    ma: 'SUA_IN_TEM_OQC', ten: 'Sửa — In tem OQC', mau_goc: 'TEM_OQC_SUA',
    mo_ta: 'Nút "In tem" trong sidebar Đã hoàn thành của màn Sửa (tem 17 — sửa đạt để giao)',
    man_hinh: 'Chất lượng > Sửa', hai_khung_khac_nhau: false, tien_to: { trai: 17, phai: 17 },
  },
  {
    ma: 'GIA_CONG_IN_TEM_VE', ten: 'Gia công — In tem hàng về', mau_goc: 'TEM_GIA_CONG',
    mo_ta: 'Nút "In tem" ở màn Gia công + trong Lịch sử chuyển (tem 13 — "TH VỀ")',
    man_hinh: 'Kế hoạch > Gia công', hai_khung_khac_nhau: false, tien_to: { trai: 13, phai: 13 },
  },
]);

// ─── TRƯỜNG DỮ LIỆU chèn được vào ô ─────────────────────────────────────────
// `ma` = khóa trong object dữ liệu nhãn (BE `getTemLabelData` + phần FE bù thêm).
// `kieu`: 'chu' | 'so' | 'ngay' — quyết định ô Định dạng nào hiện ra ở panel thiết kế.
const TRUONG_TEM = Object.freeze([
  { ma: 'ma_tem', ten: 'Mã tem (đã gắn tiền tố)', kieu: 'chu', nhom: 'Tem' },
  // MÃ LÔ (mig 114, 13/10/2026) — sinh mỗi lần IN TEM SẢN XUẤT: `L<mã ngày ca>-<năm tháng của mã tem><4 số đếm lại
  // mỗi ngày>` (`utils/maLo.js`). Có ở tem SX (15|16) + KCS in tem giao; tem Sửa (17) lấy lô của TEM GỐC; tem Gia
  // công (13) và tem in trước khi có mig 114 thì RỖNG (muốn thay bằng trường khác: dùng "trường dự phòng").
  { ma: 'ma_lo', ten: 'Mã lô (vd L261013C1-26080001)', kieu: 'chu', nhom: 'Tem' },
  { ma: 'ma_lenh_san_xuat', ten: 'Mã lệnh sản xuất', kieu: 'chu', nhom: 'Tem' },
  { ma: 'trang_thai', ten: 'Trạng thái tem', kieu: 'chu', nhom: 'Tem' },

  { ma: 'ten_khach_hang', ten: 'Khách hàng', kieu: 'chu', nhom: 'Đơn hàng' },
  { ma: 'ma_don_hang', ten: 'Đơn hàng (PO)', kieu: 'chu', nhom: 'Đơn hàng' },
  { ma: 'ma_hang', ten: 'Mã hàng', kieu: 'chu', nhom: 'Đơn hàng' },
  { ma: 'ma_phan', ten: 'Code phần', kieu: 'chu', nhom: 'Đơn hàng' },
  { ma: 'so_luong_don_hang', ten: 'SL đơn hàng (pcs)', kieu: 'so', nhom: 'Đơn hàng' },
  // ERP `bophanbh` (mig 090, `don_hang.bo_phan_bh` — vd THLA / DAMY), tự đồng bộ cùng đơn hàng (01/10/2026).
  // Có ở MỌI vị trí in: tem SX/KCS/Sửa qua `production.getTemLabelData`, tem Gia công qua `buildVeLabel`.
  { ma: 'bo_phan_bh', ten: 'Bộ phận bán hàng (ERP bophanbh)', kieu: 'chu', nhom: 'Đơn hàng' },

  { ma: 'mau_vai', ten: 'Màu vải', kieu: 'chu', nhom: 'Phần in' },
  { ma: 'kich_vai', ten: 'Kích vải', kieu: 'chu', nhom: 'Phần in' },
  { ma: 'kich_phim', ten: 'Kích phim', kieu: 'chu', nhom: 'Phần in' },
  { ma: 'gc_mau_vai', ten: 'GC màu vải', kieu: 'chu', nhom: 'Phần in' },

  { ma: 'so_luong', ten: 'SL in của tem (pcs)', kieu: 'so', nhom: 'Sản xuất' },
  { ma: 'ma_chuyen', ten: 'Mã chuyền', kieu: 'chu', nhom: 'Sản xuất' },
  { ma: 'ten_chuyen', ten: 'Tên chuyền', kieu: 'chu', nhom: 'Sản xuất' },
  { ma: 'ca', ten: 'Ca sản xuất', kieu: 'chu', nhom: 'Sản xuất' },
  { ma: 'ma_ngay_ca', ten: 'Mã ngày ca (vd 260805D2)', kieu: 'chu', nhom: 'Sản xuất' },
  { ma: 'nguoi_in', ten: 'Người in tem', kieu: 'chu', nhom: 'Sản xuất' },
  { ma: 'nha_gia_cong', ten: 'Nhà gia công', kieu: 'chu', nhom: 'Sản xuất' },
  { ma: 'so_luong_vai_ve', ten: 'SL vải về của đợt (m)', kieu: 'so', nhom: 'Sản xuất' },
  // Nhập ở màn Sản xuất lúc PHÂN CÔNG (mig 063) — đi theo PHIẾU, mọi tem của phiếu dùng chung.
  { ma: 'ca_truong', ten: 'Ca trưởng', kieu: 'chu', nhom: 'Phân công' },
  { ma: 'chuyen_truong', ten: 'Chuyền trưởng', kieu: 'chu', nhom: 'Phân công' },
  { ma: 'tho_in', ten: 'Thợ in trên chuyền', kieu: 'chu', nhom: 'Phân công' },
  // TỔ IN (14/10/2026, người dùng yêu cầu "lấy mã tổ") = `to_in.ma_to` của PHIẾU (chọn ở Phân công, vd C1 / C2CTV).
  // Có ở tem SX / KCS in tem giao / Sửa (tem 17 cùng phiếu tem gốc) qua `production.getTemLabelData`; tem Gia công
  // (13) không có tổ in ⇒ RỖNG (dùng "trường dự phòng" nếu cần).
  { ma: 'ma_to', ten: 'Tổ in (mã tổ, vd C1)', kieu: 'chu', nhom: 'Phân công' },
  // ─── NHÓM "SỬA" — CHỈ CÓ GIÁ TRỊ Ở VỊ TRÍ IN `SUA_IN_TEM_OQC` (tem 17 của trang Sửa) ─────────
  // ⚠⚠ 2 loại nguồn KHÁC NHAU, đừng lẫn:
  //   · `nguoi_sua` được NHẬP TAY ngay lúc in (modal In tem) rồi ghép vào dữ liệu nhãn phía trình
  //     duyệt + lưu `sua.nguoi_sua` (mig 080).
  //   · các trường còn lại lấy từ CHÍNH LƯỢT SỬA đang in (bản ghi `sua` của dòng được tích ở sidebar
  //     "Đã hoàn thành") — cũng ghép ở trình duyệt, KHÔNG có trong `getTemLabelData`.
  // ⇒ Nút in KHÁC (Sản xuất / KCS / Gia công) kéo mấy trường này vào sẽ ra RỖNG. Màn thiết kế đã ghi
  //   rõ trong tên trường để người dùng không đặt nhầm chỗ.
  { ma: 'nguoi_sua', ten: 'Người sửa (nhập lúc in) — tem Sửa', kieu: 'chu', nhom: 'Sửa' },
  { ma: 'sl_sua', ten: 'SL đưa vào sửa — tem Sửa', kieu: 'so', nhom: 'Sửa' },
  { ma: 'sl_sua_dat', ten: 'SL sửa ĐẠT (→ OQC) — tem Sửa', kieu: 'so', nhom: 'Sửa' },
  { ma: 'sl_sua_huy', ten: 'SL sửa HỦY — tem Sửa', kieu: 'so', nhom: 'Sửa' },
  { ma: 'ty_le_sua_dat', ten: '% sửa đạt — tem Sửa', kieu: 'chu', nhom: 'Sửa' },
  { ma: 'nguoi_xn_sua', ten: 'Người xác nhận sửa (hệ thống) — tem Sửa', kieu: 'chu', nhom: 'Sửa' },
  { ma: 'tg_sua', ten: 'Giờ xác nhận sửa — tem Sửa', kieu: 'ngay', nhom: 'Sửa' },
  // ─── NHÓM "KCS" — CHỈ CÓ GIÁ TRỊ Ở VỊ TRÍ IN `KCS_IN_TEM_GIAO` (03/11/2026) ─────
  // Của ĐÚNG lượt KCS đang in (1 tem kiểm nhiều lượt) nên ghép ở trình duyệt (`KcsPage`), KHÔNG có trong `getTemLabelData`.
  { ma: 'nguoi_kiem_kcs', ten: 'Người kiểm (nhập lúc in) — tem KCS giao', kieu: 'chu', nhom: 'KCS' },
  { ma: 'tg_kiem_kcs', ten: 'Giờ xác nhận kiểm — tem KCS giao', kieu: 'ngay', nhom: 'KCS' },
  // SL ĐẠT của ĐÚNG lượt KCS đang in (cột "SL đạt" sidebar Đã hoàn thành). Khác `so_luong` ở nút này = SL KIỂM của
  // lượt (đạt + hư/sửa + hủy) — trừ lượt kiểm một phần thì `so_luong` cũng = phần đạt (tem 17). Ghép ở `KcsPage`.
  { ma: 'sl_dat_kcs', ten: 'SL ĐẠT của lượt KCS — tem KCS giao', kieu: 'so', nhom: 'KCS' },
  // SL LỖI của lượt (hư + hủy tại KCS), 16/11/2026 — ghép ở `KcsPage` như `sl_dat_kcs`.
  { ma: 'sl_loi_kcs', ten: 'SL LỖI của lượt KCS (hư + hủy) — tem KCS giao', kieu: 'so', nhom: 'KCS' },
  // ─── NHÓM "GIA CÔNG" — CHỈ CÓ GIÁ TRỊ Ở VỊ TRÍ IN `GIA_CONG_IN_TEM_VE` (tem 13 "TH VỀ") ────────
  // ⚠⚠ Tem 13 KHÔNG dựng từ bản ghi `tem` — nó ghép từ dữ liệu LỆNH GIA CÔNG ở trình duyệt
  //   (`GiaCongPage.buildVeLabel`), nên `getTemLabelData` KHÔNG hề biết mấy trường này. Nút in KHÁC
  //   kéo vào sẽ ra RỖNG. Thêm trường mới ở đây thì PHẢI thêm ở `buildVeLabel` — thiếu là ô trống
  //   trên tem mà không báo lỗi gì.
  // ⚠ Hàng gia công về NHIỀU LẦN, mỗi lần 1 tem riêng ⇒ `so_luong` (SL in của tem) = SL của ĐÚNG
  //   lần nhận đó; 3 trường dưới cho biết lần này nằm ở đâu trong tổng đơn.
  { ma: 'so_luong_release', ten: 'SL release của đợt SX (pcs) — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'da_chuyen', ten: 'SL đã nhận về cộng dồn — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'con_lai', ten: 'SL còn phải nhận — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'tg_nhan', ten: 'Giờ nhận hàng về — tem Gia công', kieu: 'ngay', nhom: 'Gia công' },
  { ma: 'nguoi_nhan', ten: 'Người nhận hàng về — tem Gia công', kieu: 'chu', nhom: 'Gia công' },
  // ⚠ `so_luong` của tem 13 = SL **ĐẠT** (phần đi tiếp OQC); phần hỏng nhà gia công trả về nằm ở đây.
  { ma: 'so_luong_huy', ten: 'SL hủy của lượt nhận — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  // ─ Số NHẬP ở modal "In tem = nhận hàng" + số theo CODE PHẦN của tem (27/09/2026) ─
  // Mã tem 13 (xin từ /barcode-tem-13) dùng trường `ma_tem` ở nhóm "Tem".
  { ma: 'sl_dat', ten: 'SL ĐẠT của lượt nhận (nhập lúc in) — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'sl_nhan_lan_nay', ten: 'SL nhận lượt này = đạt + hủy + lỗi vải — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  // 02/10/2026 — 3 ô nhập thêm ở modal nhận hàng (+ số bó suy ra). Dữ liệu: `GiaCongPage.buildVeLabel`.
  { ma: 'sl_loi_vai', ten: 'SL lỗi vải của lượt nhận — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'sl_thieu', ten: 'SL thiếu của lượt nhận — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'sl_mot_bo', ten: 'Số lượng 1 bó — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'so_bo', ten: 'Số bó = SL đạt ÷ SL 1 bó (làm tròn lên) — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'sl_release_phan', ten: 'SL release của code phần — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'da_chuyen_phan', ten: 'SL code phần đã nhận (sau lượt này) — tem Gia công', kieu: 'so', nhom: 'Gia công' },
  { ma: 'con_lai_phan', ten: 'SL code phần còn phải nhận (sau lượt này) — tem Gia công', kieu: 'so', nhom: 'Gia công' },

  { ma: 'created_date', ten: 'Ngày giờ in tem', kieu: 'ngay', nhom: 'Thời gian' },
  { ma: 'tg_bd_in', ten: 'Giờ bắt đầu in (phiếu)', kieu: 'ngay', nhom: 'Thời gian' },
  { ma: 'tg_bd_phoi', ten: 'Giờ bắt đầu phơi (= giờ in tem)', kieu: 'ngay', nhom: 'Thời gian' },
  // Giờ phơi xong = giờ in tem + thời gian phơi khô của phần in (`addTemToXe`, mặc định 60′). Tem Sửa (17) lấy của TEM GỐC;
  // tem Gia công (13) không qua xe phơi ⇒ RỖNG. Phơi lại / chỉnh giờ / xác nhận khô sớm ⇒ in lại ra giờ mới.
  { ma: 'tg_kt_phoi', ten: 'Giờ phơi xong (Máy: Đến giờ · khác: giờ in tem — + thời gian phơi)', kieu: 'ngay', nhom: 'Thời gian' },
  { ma: 'so_phut_phoi', ten: 'Thời gian phơi khô (phút)', kieu: 'so', nhom: 'Thời gian' },
  { ma: 'gio_sx_bd', ten: 'Giờ SX từ', kieu: 'chu', nhom: 'Thời gian' },
  { ma: 'gio_sx_kt', ten: 'Giờ SX đến', kieu: 'chu', nhom: 'Thời gian' },
  { ma: 'ngay_ca', ten: 'Ngày ca', kieu: 'ngay', nhom: 'Thời gian' },
  // NGÀY CHỨNG TỪ người in nhập ở ô In tem (02/11/2026). Không lưu trên `tem` — đọc `audit_log` qua `getTemLabelData`.
  // Có ở tem SX / KCS in tem giao; tem Sửa (17) lấy của TEM GỐC; tem Gia công (13) RỖNG (không có ô nhập).
  { ma: 'ngay_ct', ten: 'Ngày chứng từ', kieu: 'ngay', nhom: 'Thời gian' },
]);

// Định dạng ngày chọn được (áp cho ô có trường kiểu `ngay`).
const DINH_DANG_NGAY = Object.freeze([
  { ma: 'DD/MM/YY HH:mm', ten: '31/12/26 14:05' },
  { ma: 'DD/MM/YYYY HH:mm', ten: '31/12/2026 14:05' },
  { ma: 'DD/MM HH:mm', ten: '31/12 14:05' },
  { ma: 'DD/MM/YYYY', ten: '31/12/2026' },
  { ma: 'DD/MM/YY', ten: '31/12/26' },
  { ma: 'DD/MM', ten: '31/12' },
  { ma: 'HH:mm', ten: '14:05' },
  { ma: 'HH:mm:ss', ten: '14:05:30' },
]);

const MA_VI_TRI = VI_TRI_IN.map((v) => v.ma);
const timViTri = (ma) => VI_TRI_IN.find((v) => v.ma === ma) || null;
const laTruongHopLe = (ma) => TRUONG_TEM.some((t) => t.ma === ma);

// ─────────────────────────────────────────────────────────────────────────────
// HÌNH DẠNG `bo_cuc_json` (phiên bản 1)
//
// { v: 1,
//   trai: <KHUNG>,
//   phai: <KHUNG> | null   // null = chép y hệt khung trái (vị trí in `hai_khung_khac_nhau=false`)
// }
//
// KHUNG = {
//   so_cot: 4,                                  // số cột của lưới
//   hang: [ { cao_mm: 3.4 | null }, ... ],       // cao_mm null = tự giãn CHIA ĐỀU phần trống còn lại
//   // ⚠⚠ "chia đều" do MES TỰ TÍNH (`renderMauTem.caoHangMm`) rồi ghi `height:…mm` vào MỌI <tr>.
//   //   Để `height:auto` cho trình duyệt tự chia thì nó chia THEO NỘI DUNG ⇒ hàng có ảnh QR/mã vạch
//   //   phình theo kích thước GỐC của ảnh, hàng toàn ô TRỐNG bị bóp gần 0 (lỗi thật 2026-08-11).
//   cot:  [ { rong_mm: 9 | null }, ... ],        // rong_mm null = tự chia đều phần còn lại
//   o: {                                         // CHỈ ô gốc (ô bị gộp che thì KHÔNG có mặt)
//     "0,0": {
//       kieu: 'chu' | 'qr' | 'barcode',          // mặc định 'chu'
//       phan: [                                  // nội dung ghép nối, để trống = ô rỗng (ghi tay)
//         { loai: 'chu', gia_tri: 'PO' },        //   chữ cố định
//         { loai: 'truong', ma: 'ma_don_hang', dinh_dang: 'DD/MM/YY HH:mm',
//           // ĐỔI CÁCH HIỂN THỊ khi in (không đụng dữ liệu gốc) — chạy lần lượt; `kieu` thiếu = THAY.
//           //   THAY  { tu, thanh }                 thay mọi lần xuất hiện của `tu`
//           //   VITRI { vi_tri, so_kt, thanh }      thay `so_kt` ký tự kể từ ký tự thứ `vi_tri` (từ 1); so_kt=0 = chèn
//           //   DAU   { thanh } · CUOI { thanh }    thêm vào đầu / cuối chuỗi
//           thay: [{ kieu: 'THAY', tu: 'Chuyền M', thanh: '' }],
//           // TRƯỜNG DỰ PHÒNG (11/10/2026): trường chính KHÔNG có dữ liệu (null / rỗng / toàn khoảng trắng) ⇒ lấy
//           //   trường đầu tiên CÓ dữ liệu trong danh sách, định dạng theo `kieu` của chính nó. Luật `thay` chạy sau.
//           du_phong: [{ ma: 'chuyen_truong', kieu: 'chu' }],
//           // LẤY PHẦN TỬ (14/10/2026): trường là DANH SÁCH (ngăn , ; xuống dòng — vd `tho_in`) ⇒ vắng/0 = toàn bộ ·
//           //   n ≥ 1 = phần tử thứ n · -1 = phần tử cuối; thiếu phần tử ⇒ rỗng. Chạy sau dự phòng, trước `thay`.
//           phan_tu: 1 }
//       ],
//       cs: 3, rs: 1,                            // colspan/rowspan (mặc định 1)
//       dam: true, nghieng: false, gach_chan: false,
//       co_chu_mm: 2.4,                          // cỡ chữ (mm)
//       tu_co: true,                             // TỰ CO cỡ chữ cho vừa ô khi nội dung dài
//       ngang: 'center'|'left'|'right', doc: 'middle'|'top'|'bottom',
//       nen: '#f1f1f1' | null,
//       mau_chu: '#000000' | null,
//       xuong_dong: false,                       // false = ép 1 dòng (nowrap)
//       gian_chu_mm: 0.3,                        // GIÃN CHỮ (letter-spacing, mm) — âm = bóp lại
//       xoay: 90,                                // 0 ngang · 90 dọc đọc từ trên xuống · 270 từ dưới lên
//       vien: { tren: true, duoi: true, trai: true, phai: true },
//       ma_qr: 'ma_tem',                         // kieu qr/barcode: lấy giá trị từ trường nào
//       du_phong: [{ ma: 'ma_lenh_san_xuat' }],  // ô mã: trường mã hóa thay thế khi `ma_qr` không có dữ liệu
//       phan_tu: 1,                              // ô mã: chỉ mã hóa phần tử thứ n của trường danh sách (như mảnh trường)
//       thay: [{ kieu: 'VITRI', vi_tri: 1, so_kt: 2, thanh: '17' }],  // luật ở MỨC Ô, chỉ cho ô mã
//       // ⚠⚠ Khác `phan[].thay` (chỉ đổi CHỮ hiện ra): luật ở ô mã đổi LUÔN nội dung được MÃ HÓA vào
//       //   QR/vạch ⇒ máy quét đọc ra chuỗi mới. Cắt bớt ký tự mã tem là quét không ra tem nữa.
//       hien_ma: true                            // có in dãy chữ mã bên dưới hình không
//       // ⚠ MẶC ĐỊNH KHÁC NHAU (luật ở FE `renderMauTem.hienChuMa`): MÃ VẠCH thiếu khóa = **KHÔNG**
//       //   in số (vạch đã đủ dữ liệu, đỡ tốn chỗ trên tem 55×80) · QR thiếu khóa = CÓ in (mắt người
//       //   không đọc được QR). 4 mẫu gốc khai `hien_ma: true` cho ô QR nên không mẫu nào bị đổi.
//     }
//   }
// }
// ⚠ Khóa ô là "<hàng>,<cột>" (0-based). Ô bị gộp che KHÔNG lưu — bộ render tự bỏ qua theo cs/rs.
// ─────────────────────────────────────────────────────────────────────────────

const BO_CUC_V = 1;
const PHAN_TU_TOI_DA = 50; // "lấy phần tử thứ n" của trường danh sách — FE chọn 1…10 hoặc cuối
const khoaO = (r, c) => `${r},${c}`;

// Kiểm tra bố cục hợp lệ TRƯỚC KHI LƯU — chặn dữ liệu rác làm hỏng bản in.
// Trả mảng lỗi (rỗng = hợp lệ). Cố ý KHÔNG tự sửa: sai thì báo để người dùng biết.
function kiemBoCuc(boCuc) {
  const loi = [];
  if (!boCuc || typeof boCuc !== 'object') return ['Bố cục trống'];
  const kiemKhung = (k, ten) => {
    if (!k) return;
    const soCot = Number(k.so_cot);
    // Trần 24 cột: đủ để chia đều mọi tiết diện của 4 mẫu gốc (tem trái cần bội của 4, tem phải bội
    // của 5 → 20 cột chia trọn cả hai) mà vẫn còn bấm được trên màn thiết kế.
    if (!Number.isInteger(soCot) || soCot < 1 || soCot > 24) { loi.push(`${ten}: số cột phải 1–24`); return; }
    const soHang = Array.isArray(k.hang) ? k.hang.length : 0;
    if (soHang < 1 || soHang > 60) { loi.push(`${ten}: số hàng phải 1–60`); return; }
    const o = k.o && typeof k.o === 'object' ? k.o : {};
    // Bản đồ ô bị chiếm — bắt gộp ô chồng lấn / tràn ra ngoài lưới.
    const chiem = new Set();
    for (const [key, val] of Object.entries(o)) {
      const [r, c] = String(key).split(',').map(Number);
      if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0 || r >= soHang || c >= soCot) {
        loi.push(`${ten}: ô "${key}" nằm ngoài lưới`); continue;
      }
      const cs = Math.max(1, Number(val.cs) || 1);
      const rs = Math.max(1, Number(val.rs) || 1);
      if (c + cs > soCot || r + rs > soHang) { loi.push(`${ten}: ô "${key}" gộp tràn ra ngoài lưới`); continue; }
      for (let i = r; i < r + rs; i += 1) {
        for (let j = c; j < c + cs; j += 1) {
          const kk = khoaO(i, j);
          if (chiem.has(kk)) loi.push(`${ten}: ô "${kk}" bị gộp chồng lấn`);
          chiem.add(kk);
        }
      }
      // Trường dự phòng (mảnh trường + ô mã) cũng phải là trường có thật — sai là ô in RỖNG mà không báo gì.
      const kiemDuPhong = (ds) => {
        for (const d of (Array.isArray(ds) ? ds : [])) {
          if (!d || !laTruongHopLe(d.ma)) loi.push(`${ten}: ô "${key}" có trường dự phòng không có thật "${d && d.ma}"`);
        }
      };
      // `phan_tu` (14/10/2026): vắng/null/0 = toàn bộ · 1…PHAN_TU_TOI_DA · -1 = cuối. Số lạ là lỗi cấu hình — chặn khi lưu.
      const kiemPhanTu = (v) => {
        if (v == null || v === '' || Number(v) === 0) return;
        const n = Number(v);
        if (!Number.isInteger(n) || n < -1 || n > PHAN_TU_TOI_DA) {
          loi.push(`${ten}: ô "${key}" có "lấy phần tử" không hợp lệ (${v}) — phải từ 1 tới ${PHAN_TU_TOI_DA} hoặc -1 (cuối)`);
        }
      };
      for (const p of (Array.isArray(val.phan) ? val.phan : [])) {
        if (p && p.loai === 'truong' && !laTruongHopLe(p.ma)) loi.push(`${ten}: ô "${key}" dùng trường không có thật "${p.ma}"`);
        if (p && p.loai === 'truong') { kiemDuPhong(p.du_phong); kiemPhanTu(p.phan_tu); }
      }
      if (val.kieu === 'qr' || val.kieu === 'barcode') kiemPhanTu(val.phan_tu);
      if ((val.kieu === 'qr' || val.kieu === 'barcode') && val.ma_qr && !laTruongHopLe(val.ma_qr)) {
        loi.push(`${ten}: ô "${key}" mã ${val.kieu} trỏ tới trường không có thật "${val.ma_qr}"`);
      }
      if (val.kieu === 'qr' || val.kieu === 'barcode') kiemDuPhong(val.du_phong);
    }
  };
  kiemKhung(boCuc.trai, 'Khung trái');
  if (boCuc.phai) kiemKhung(boCuc.phai, 'Khung phải');
  if (!boCuc.trai) loi.push('Thiếu khung trái');
  return loi.slice(0, 20); // đủ để sửa, không dội hàng trăm dòng
}

module.exports = {
  KHO_TEM, VI_TRI_IN, TRUONG_TEM, DINH_DANG_NGAY, MA_VI_TRI, BO_CUC_V,
  timViTri, laTruongHopLe, kiemBoCuc, khoaO,
};

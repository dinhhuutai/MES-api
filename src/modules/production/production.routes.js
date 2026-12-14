'use strict';

const express = require('express');
const c = require('./production.controller');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');

const router = express.Router();
router.use(auth);

// Xác nhận chạy + in tem
router.get('/candidates', rbac('PROD_RUN'), c.candidates);
router.get('/run/:lenhId', rbac('PROD_RUN', 'PROD_MONITOR'), c.getRun);
router.post('/start-batch', rbac('PROD_RUN'), c.startBatch); // nhiều lệnh 1 lượt (modal Chờ chạy)
router.post('/:lenhId/start', rbac('PROD_RUN'), c.start);

// Chạy đặc biệt (bỏ Test Run) — cùng danh sách Test Run, chạy thẳng đợt còn RELEASE_1
router.get('/chay-dac-biet/candidates', rbac('PROD_RUN'), c.chayDacBietCandidates);
router.post('/chay-dac-biet/:lenhId', rbac('PROD_RUN'), c.chayDacBiet);
router.post('/phieu/:phieuId/tem', rbac('PROD_RUN'), c.printTem);
// In tem nhiều phần in 1 lượt (lệnh GOM SET) — mỗi đợt vải 1 số lượng, in liên tiếp
router.post('/phieu/:phieuId/tem-batch', rbac('PROD_RUN'), c.printTemBatch);
router.post('/phieu/:phieuId/finish', rbac('PROD_RUN'), c.finish);
router.post('/phieu/:phieuId/mo-lai-phan', rbac('PROD_RUN'), c.moLaiPhan);
router.post('/tem/:temId/in-lai', rbac('PROD_RUN'), c.reprintTem);
// ⚠ Route TĨNH `/tem/danh-sach` PHẢI đứng TRƯỚC `/tem/:temId/...` — Express khớp theo thứ tự.
// Danh sách tem đã in của SẢN XUẤT (tem 15/16) — trang *Sản xuất › Danh sách tem in*.
router.get('/tem/danh-sach', rbac('PROD_RUN', 'PROD_MONITOR'), c.temDaInSX);
router.get('/tem/:temId/label', rbac('PROD_RUN', 'PROD_MONITOR'), c.temLabel);
// Vải hủy / thiếu của 1 tem đại diện (21/10/2026) — số vẫn thuộc đợt vải của phần in.
router.get('/tem/:temId/vai', rbac('PROD_RUN', 'PROD_MONITOR'), c.xemVaiTem);
router.put('/tem/:temId/vai', rbac('PROD_RUN'), c.suaVaiTheoTem);
// Sửa SL in / giờ SX / mã ngày ca của tem (Danh sách tem in, 25/10/2026) — lý do bắt buộc, gửi lại ERP cùng IDMES.
router.put('/tem/:temId/sua', rbac('PROD_RUN'), c.suaTem);
router.get('/tem/:temId/bo-sung', rbac('PROD_RUN', 'PROD_MONITOR'), c.temBoSung);
// Gộp các lệnh cùng code phần + cùng chuyền thành 1 lệnh (25/10/2026) — sidebar nhiều lệnh gọi trước khi in tem.
router.post('/gop-lenh', rbac('PROD_RUN'), c.gopLenh);
// Tách lệnh gom đợt khác nhà gia công thành mỗi NGC 1 lệnh (27/10/2026) — nút ở sidebar sản xuất.
router.post('/lenh/:lenhId/tach-ngc', rbac('PROD_RUN'), c.tachLenhNgc);
// Tách 1 lệnh ra khỏi lệnh gộp (19/11/2026) — modal tab *Hủy lệnh sản xuất* ⇒ cùng quyền tab đó (ghi đòi thêm `HUY_XAC_NHAN`).
router.get('/lenh/:lenhId/gop', rbac('RELEASE1', 'RELEASE2', 'LENH_CANCEL_ANY'), c.dsGopCuaLenh);
router.post('/lenh/:lenhId/tach-gop', rbac('RELEASE1', 'RELEASE2', 'LENH_CANCEL_ANY'), rbac.huyXacNhan('LENH_CANCEL_ANY'), c.tachLenhGop);
router.get('/phieu/:phieuId/tem-logs', rbac('PROD_RUN', 'PROD_MONITOR'), c.temLogs);
router.post('/phieu/:phieuId/vai-huy', rbac('PROD_RUN'), c.addVaiHuy); // body.loai: HUY (vải hư) | THIEU
// Phân công sản xuất (thợ in theo phần in + ca trưởng/chuyền trưởng + SL vải hủy/thiếu) — sidebar Sản xuất
router.post('/phieu/:phieuId/phan-cong', rbac('PROD_RUN'), c.savePhanCong);
router.post('/phieu/:phieuId/ngung', rbac('PROD_RUN'), c.stopLine);
router.post('/phieu/:phieuId/hoat-dong-lai', rbac('PROD_RUN'), c.resumeLine);
// Hủy 1 lần ngừng chuyền (05/11/2026): sidebar Sản xuất chỉ cần quyền công đoạn; tab Hủy lệnh xác nhận đòi thêm `HUY_XAC_NHAN`.
router.get('/huy-ngung/candidates', rbac('PROD_RUN'), c.ngungChoHuy);
router.post('/huy-ngung/:ngungId', rbac('PROD_RUN'), rbac.huyXacNhan(), c.huyNgungChuyen);
router.post('/huy-ngung/:ngungId/lich-su', rbac('PROD_RUN'), c.huyNgungChuyen);

// DANH MỤC LÝ DO NGỪNG CHUYỀN (mig 076) — trang Sản xuất > Danh mục lý do ngừng chuyền.
// ⚠ ĐỌC mở cho `PROD_RUN`: người đứng máy phải lấy được danh sách để chọn khi ngừng chuyền.
// TỔ IN (mig 084) — ĐỌC mở cho người đứng máy (phải chọn được tổ ở khối Phân công); chỉ thêm/sửa/
// ngừng dùng mới cần TO_IN_MANAGE. Route TĨNH nên không đụng route có tham số nào.
// PHAN_IN_ADMIN (27/10/2026): trang Quản trị phần in cần danh mục tổ in cho ô Phân công — người chỉ có quyền đó vẫn đọc được.
router.get('/to-in', rbac('PROD_RUN', 'PROD_MONITOR', 'TO_IN_MANAGE', 'PHAN_IN_ADMIN'), c.toInList);
router.post('/to-in', rbac('TO_IN_MANAGE'), c.toInCreate);
router.patch('/to-in/:id/active', rbac('TO_IN_MANAGE'), c.toInToggle);
router.patch('/to-in/:id', rbac('TO_IN_MANAGE'), c.toInUpdate);

router.get('/ly-do-ngung', rbac('PROD_RUN', 'PROD_MONITOR', 'LY_DO_NGUNG_MANAGE'), c.lyDoNgungList);
router.post('/ly-do-ngung', rbac('LY_DO_NGUNG_MANAGE'), c.lyDoNgungCreate);
router.patch('/ly-do-ngung/:id/active', rbac('LY_DO_NGUNG_MANAGE'), c.lyDoNgungToggle);
router.patch('/ly-do-ngung/:id', rbac('LY_DO_NGUNG_MANAGE'), c.lyDoNgungUpdate);

// DANH MỤC LÝ DO BỔ SUNG (mig 077) — trang Sản xuất > Danh mục lý do bổ sung.
// ⚠ ĐỌC mở cho `PROD_RUN`: người đứng máy phải chọn được lý do ở sidebar khi đợt vải là BỔ SUNG.
router.get('/ly-do-bo-sung', rbac('PROD_RUN', 'PROD_MONITOR', 'LY_DO_BO_SUNG_MANAGE'), c.lyDoBoSungList);
router.post('/ly-do-bo-sung', rbac('LY_DO_BO_SUNG_MANAGE'), c.lyDoBoSungCreate);
router.patch('/ly-do-bo-sung/:id/active', rbac('LY_DO_BO_SUNG_MANAGE'), c.lyDoBoSungToggle);
router.patch('/ly-do-bo-sung/:id', rbac('LY_DO_BO_SUNG_MANAGE'), c.lyDoBoSungUpdate);
// Ghi lý do bổ sung cho 1 ĐỢT VẢI (sidebar Sản xuất)
router.post('/dot-vai/:dotVaiId/ly-do-bo-sung', rbac('PROD_RUN'), c.luuLyDoBoSungDotVai);

// Hủy lệnh in tem (xóa/HỦY tem chưa kiểm + gỡ xe phơi, trả SL về) — dùng ở trang Hủy lệnh xác nhận
router.get('/huy-tem/candidates', rbac('PROD_RUN'), c.cancelableTem);
// ⚠ 4 lệnh ghi của trang Hủy lệnh xác nhận ở file này đòi thêm `HUY_XAC_NHAN` (mig 108).
router.post('/huy-tem/:temId', rbac('PROD_RUN'), rbac.huyXacNhan(), c.cancelPrintTem);
// HỦY NGAY TẠI "Tem đã in" của màn Xác nhận chạy (14/10/2026, người dùng chốt): CHỈ cần quyền công đoạn
// (không đòi `HUY_XAC_NHAN`), LÝ DO BẮT BUỘC. Cùng service với dòng trên ⇒ cùng chốt chặn + cùng báo ERP hủy.
router.post('/huy-tem/:temId/lich-su', rbac('PROD_RUN'), c.cancelPrintTemLichSu);
// HỦY LẠI ERP (26/11/2026): báo ERP hủy lại phiếu in tem SF0 của tem ĐÃ hủy (không đổi MES) — chỉ admin, controller kiểm.
router.post('/huy-tem/:temId/huy-lai-erp', rbac('PROD_RUN'), c.huyLaiErpTem);
// MỞ LẠI TEM IN ĐÃ HỦY (14/10/2026): chỉ tem hủy bằng "Hủy lệnh in tem" / nút Hủy ở "Tem đã in" (audit `HUY_IN_TEM`).
//   Trang Hủy lệnh xác nhận đòi thêm `HUY_XAC_NHAN` (như nút hủy cùng trang); "Tem đã in" chỉ cần quyền công đoạn.
router.get('/mo-lai-tem/candidates', rbac('PROD_RUN'), c.reopenableTem);
router.post('/mo-lai-tem/:temId', rbac('PROD_RUN'), rbac.huyXacNhan(), c.reopenPrintTem);
router.post('/mo-lai-tem/:temId/lich-su', rbac('PROD_RUN'), c.reopenPrintTem);
// KHÓA / MỞ KHÓA TAY THEO TỪNG TEM (18/11/2026) — chỉ admin ('*', controller kiểm). Route tĩnh 1 đoạn, không va `/tem/:temId/*`.
router.post('/khoa-tem', rbac('PROD_RUN'), c.datKhoaTem);
// MỞ LẠI KCS tem đã ẩn (phần in 2 công đoạn — đợt đã KCS ở công đoạn kia, 06/12/2026) — chỉ admin ('*', controller kiểm).
router.post('/tem/:temId/mo-lai-kcs', rbac('PROD_RUN'), c.moLaiKcsCongDoan);

// Đóng lệnh sản xuất (= Chạy hoàn tất, khi lệch SL không bấm được ở màn SX) — trang Hủy lệnh xác nhận
router.get('/dong-lenh/candidates', rbac('PROD_RUN'), c.closeCandidates);
router.post('/dong-lenh/:phieuId', rbac('PROD_RUN'), rbac.huyXacNhan(), c.closeProduction);

// Mở lại lệnh sản xuất (đã đóng/hoàn tất trong 2 ngày, cần in tiếp) — trang Đóng lệnh sản xuất
router.get('/mo-lai/candidates', rbac('PROD_RUN'), c.reopenCandidates);
// Lịch sử Chạy hoàn tất ở màn Xác nhận chạy (28/10/2026) — mở lại lý do bắt buộc, không hạn 2 ngày, không đòi HUY_XAC_NHAN.
router.get('/lich-su-hoan-tat', rbac('PROD_RUN', 'PROD_MONITOR'), c.lichSuHoanTat);
router.post('/lich-su-hoan-tat/:phieuId/mo-lai', rbac('PROD_RUN'), c.moLaiTuLichSu);
router.post('/mo-lai/:phieuId', rbac('PROD_RUN'), rbac.huyXacNhan(), c.reopenProduction);

// Ngừng lệnh chạy (ngừng phần in đang chạy để in hàng gấp hơn) → lệnh về chờ chạy — màn Xác nhận chạy
router.post('/phieu/:phieuId/ngung-lenh', rbac('PROD_RUN'), c.pauseLenhChay);

// Đổi chuyền của lượt chạy — đổi cả phieu_san_xuat.chuyen_id lẫn lenh_san_xuat.chuyen_id.
router.post('/phieu/:phieuId/doi-chuyen', rbac('PROD_RUN'), c.doiChuyen);

// TRẢ VỀ KỸ THUẬT từ màn Xác nhận chạy (chờ chạy / đang chạy) → hủy lệnh + phần in quay lại READY.
// ⚠ Theo LỆNH (không phải phiếu) vì bảng "Chờ chạy" chưa có phiếu SX nào.
// ⚠ Quyền `PROD_RUN`: người đứng chuyền là người phát hiện lỗi khuôn/film/mực, và họ vốn đã hủy được
//   tem qua "Hủy lệnh in tem" / "Hủy lệnh đang chạy" (cùng quyền). Guard sổ cái vẫn nằm ở service.
router.post('/lenh/:lenhId/tra-ve-ky-thuat', rbac('PROD_RUN'), c.traVeKyThuat);
// Trả về Kế hoạch khi đang chạy — vải còn lại về Release 1, lệnh chạy hoàn tất ở máy này (22/10/2026).
router.post('/tra-ve-ke-hoach', rbac('PROD_RUN'), c.traVeKeHoachSx);

// Vượt sản xuất: cộng SL vượt vào release + trừ đợt vải chưa release cùng phần in — sidebar Xác nhận chạy
router.post('/phieu/:phieuId/vuot-san-xuat', rbac('PROD_RUN'), c.vuotSanXuat);

// Hủy lệnh đang chạy (bấm nhầm Xác nhận chạy) → đưa về danh sách chờ chạy — trang Hủy lệnh xác nhận
router.get('/huy-chay/candidates', rbac('PROD_RUN'), c.undoStartCandidates);
router.post('/huy-chay/:phieuId', rbac('PROD_RUN'), rbac.huyXacNhan(), c.undoStartProduction);

// Theo dõi chuyền
router.get('/monitor', rbac('PROD_MONITOR'), c.monitor);
// Báo cáo sản xuất ngày (theo tổ × nhóm chuyền + chi tiết phần in) — trang Sản xuất › Báo cáo sản xuất.
router.get('/bao-cao-ngay', rbac('PROD_RUN', 'PROD_MONITOR'), c.baoCaoSanXuat);
// Theo dõi chuyền in › Tổng nhà máy / Theo tổ (21/10/2026) — dữ liệu mức lệnh của 1 ngày.
router.get('/theo-doi-to', rbac('PROD_RUN', 'PROD_MONITOR'), c.theoDoiTo);
// Danh sách release CỦA SẢN XUẤT (26/10/2026, nút ở Xác nhận chạy) — `dsReleaseSx.js`. Ghi DM+TEST / ghi chú theo dòng
//   + chuyền thêm vào khu (lưu riêng từng người).
router.get('/ds-release', rbac('PROD_RUN', 'PROD_MONITOR'), c.dsReleaseSx);
router.put('/ds-release/dong', rbac('PROD_RUN'), c.luuDongDsRelease);
router.get('/ds-release/nhat-ky-in', rbac('PROD_RUN', 'PROD_MONITOR'), c.nhatKyIn);
router.get('/ds-release/chuyen-them', rbac('PROD_RUN', 'PROD_MONITOR'), c.docChuyenThem);
router.put('/ds-release/chuyen-them', rbac('PROD_RUN', 'PROD_MONITOR'), c.luuChuyenThem);
// Báo cáo bất thường dừng chuyền (theo khoảng ngày SX) — trang Sản xuất › Báo cáo dừng chuyền.
router.get('/bao-cao-dung-chuyen', rbac('PROD_RUN', 'PROD_MONITOR'), c.baoCaoDungChuyen);
// Báo cáo kết quả kiểm hàng (theo dây chuyền / chuyền / lượt KCS) — trang Sản xuất › Báo cáo kiểm hàng.
router.get('/bao-cao-kiem-hang', rbac('PROD_RUN', 'PROD_MONITOR', 'KCS', 'PHAN_LOAI_LOI'), c.baoCaoKiemHang);
// Báo cáo kiểm hàng — nhật ký theo tem (01/12/2026; route cũ phía trên nay là "Báo cáo CLSP").
router.get('/nhat-ky-kiem-hang', rbac('PROD_RUN', 'PROD_MONITOR', 'KCS', 'PHAN_LOAI_LOI'), c.baoCaoNhatKyKiemHang);
// Báo cáo sửa hàng (kết quả sửa · kiểm hàng sửa · tồn sửa · nghẽn theo dây chuyền) — trang Sản xuất › Báo cáo sửa hàng.
router.get('/bao-cao-sua-hang', rbac('PROD_RUN', 'PROD_MONITOR', 'SUA', 'KCS', 'PHAN_LOAI_LOI'), c.baoCaoSuaHang);
router.get('/nhat-ky-kiem-hang-sua', rbac('PROD_RUN', 'PROD_MONITOR', 'SUA', 'KCS', 'PHAN_LOAI_LOI'), c.nhatKyKiemHangSua);
// Báo cáo phân loại lỗi (11/10/2026): mã lỗi × dây chuyền / chuyền / thợ in / khách hàng — sửa · hủy · % lỗi.
router.get('/bao-cao-phan-loai-loi', rbac('PROD_RUN', 'PROD_MONITOR', 'KCS', 'SUA', 'PHAN_LOAI_LOI'), c.baoCaoPhanLoaiLoi);

// Xe phơi
router.get('/xe-phoi', rbac('XEPHOI'), c.xePhoi);
router.get('/tem-cho-phoi', rbac('XEPHOI'), c.temChoPhoi);
router.post('/xe-phoi/them-tem', rbac('XEPHOI'), c.themTem);
router.patch('/tem-xe-phoi/:id', rbac('XEPHOI'), c.adjustPhoi);

// Chờ khô
router.get('/drying', rbac('DRYING'), c.drying);
// Xác nhận khô TAY — nút "Xác nhận khô" ở Xe phơi (19/10/2026) dùng chung route này ⇒ nhận cả quyền XEPHOI.
router.post('/drying/:temId/confirm', rbac('DRYING', 'XEPHOI'), c.confirmDry);
router.get('/kiem-truoc-kho', rbac('KCS', 'XEPHOI', 'PROD_MONITOR'), c.kiemTruocKho);
// Phơi lại 1 tem (từ màn KCS hoặc chờ khô)
router.post('/tem/:temId/phoi-lai', rbac('KCS', 'DRYING'), c.redry);

module.exports = router;

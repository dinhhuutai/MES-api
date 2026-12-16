'use strict';

const express = require('express');
const c = require('./delivery.controller');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');

const router = express.Router();
router.use(auth);

router.get('/tem-san-sang', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.temSanSang);
// Tem tồn từ KCS (đã kiểm phẩm, chưa giao) — modal ở màn Giao hàng (14/10/2026). Route tĩnh, đặt trước `/:id`.
router.get('/ton-kcs', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.tonKcs);
// Danh sách tem chưa giao (modal màn Giao, 16/12/2026) + Báo cáo doanh thu (trang Giao hàng) — route tĩnh, trước `/:id`.
router.get('/tem-chua-giao', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.temChuaGiao);
router.get('/bao-cao-doanh-thu', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.baoCaoDoanhThu);
router.get('/bao-cao-tien-do-giao', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.baoCaoTienDoGiao);

// ─── Chốt chặn "bán hàng tích tem" (mig 092) — trang ở module Hệ thống ──────────────────────
// ⚠⚠ 4 route TĨNH này phải đứng TRƯỚC `/:id` (Express khớp theo thứ tự) — đặt sau là `/tich` bị
//   `/:id` nuốt và trả 404 khó hiểu.
// ⚠ Nhận CẢ `TICH_GIAO` (quyền mới của bán hàng) LẪN `DELIVERY_MANAGE`: quyền mới cần gán vai trò
//   + đăng xuất/đăng nhập lại mới có hiệu lực, nhận thêm quyền cũ để tổ giao hàng dùng được NGAY
//   (bài học mig 086 — `PA_IN_APPROVE` treo nhiều ngày vì chưa ai được gán).
router.get('/tich/cho', rbac('TICH_GIAO', 'DELIVERY_MANAGE', 'DELIVERY_VIEW'), c.temChoTich);
router.get('/tich/tra-cuu', rbac('TICH_GIAO', 'DELIVERY_MANAGE', 'DELIVERY_VIEW'), c.traCuuTich);
router.post('/tich', rbac('TICH_GIAO', 'DELIVERY_MANAGE'), c.tich);
router.post('/tich/bo', rbac('TICH_GIAO', 'DELIVERY_MANAGE'), c.boTich);

// ⚠⚠ 3 route TĨNH này cũng phải đứng TRƯỚC `/:id`, nếu không `/history` bị `/:id` nuốt (404 khó hiểu).
router.get('/history', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.history);
router.get('/done', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.done);
// DONE DELIVERY theo phần in (19/11/2026, `doneDelivery.js`) — route tĩnh, đặt TRƯỚC `/:id`. Hủy xác nhận = admin
//   (`DONE_DELIVERY_HUY` là mã giả, chỉ quyền '*' qua được).
// + `DONE_VIEW` (mig 140): module DONE ở Trang chủ cho các phòng ban khác.
router.get('/done-delivery', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE', 'DONE_VIEW'), c.dsDoneDelivery);
// 10/12/2026 (mig 141): Xác nhận DONE giao thiếu = TP Bán hàng `DONE_XAC_NHAN_THIEU` (thay DELIVERY_MANAGE) · khách ký nhận
//   `DONE_KY_NHAN` (tích nhiều + tra mã) · điều phối chưa DONE `DONE_DIEU_PHOI`. Route tĩnh `/done-delivery/ky-nhan…` trước `/:id`.
router.get('/done-delivery/ky-nhan/tra-cuu', rbac('DONE_KY_NHAN'), c.traCuuKyNhanDone);
router.post('/done-delivery/ky-nhan', rbac('DONE_KY_NHAN'), c.kyNhanDone);
router.post('/done-delivery/:phanInId/huy-ky-nhan', rbac('DONE_KY_NHAN'), c.huyKyNhanDone);
router.post('/done-delivery/:phanInId/xac-nhan', rbac('DONE_XAC_NHAN_THIEU'), c.xacNhanDone);
router.post('/done-delivery/:phanInId/huy-xac-nhan', rbac('DONE_DELIVERY_HUY'), c.huyXacNhanDone);
router.put('/done-delivery/:phanInId/dieu-phoi', rbac('DONE_DIEU_PHOI'), c.luuDieuPhoiDone);
router.get('/done-delivery/:phanInId/dieu-phoi', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE', 'DONE_VIEW'), c.lichSuDieuPhoiDone);
// Danh sách phiếu hủy được — trang *Hệ thống → Hủy lệnh xác nhận* (tab "Hủy phiếu giao").
router.get('/huy/cancelable', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.cancelable);

// Đơn hàng của các tem đang chọn (modal In phiếu giao chọn 1 đơn hiển thị) — route tĩnh, đặt TRƯỚC `/:id`.
router.post('/don-hang-cua-tem', rbac('DELIVERY_MANAGE'), c.donHangCuaTem);
router.post('/xem-truoc-phieu', rbac('DELIVERY_MANAGE'), c.xemTruocPhieu);

// Người đã lập phiếu (ô lọc "Người lập" tab Phiếu giao) — route tĩnh, đặt TRƯỚC `/:id`.
router.get('/nguoi-lap', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.nguoiLapPhieu);
router.get('/', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.list);
router.get('/:id', rbac('DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.detail);
router.post('/', rbac('DELIVERY_MANAGE'), c.create);
router.post('/:id/confirm', rbac('DELIVERY_MANAGE'), c.confirm);
router.post('/:id/gui-lai-erp', rbac('DELIVERY_MANAGE'), c.guiLaiErp);
// Đổi "Giao hàng tại" của phiếu ĐÃ lập (hỏi trong modal trước khi IN LẠI) — ghi đè vào phiếu + audit.
router.patch('/:id/giao-hang-tai', rbac('DELIVERY_MANAGE'), c.datGiaoHangTai);
router.patch('/:id/klg', rbac('DELIVERY_MANAGE'), c.datKlg);
// Hủy phiếu giao = ĐẢO sổ cái đã giao ⇒ đòi quyền quản lý giao hàng, lý do bắt buộc (kiểm ở service).
router.post('/:id/huy', rbac('DELIVERY_MANAGE'), c.huy);
// Bỏ 1 tem (1 dòng `giao_hang_tem`) khỏi phiếu — mig 143; gửi lại phiếu sang ERP với tem còn lại.
router.post('/:id/tem/:dongId/bo', rbac('DELIVERY_MANAGE'), c.boTem);
// Thêm tem (đã GN tích, còn giao) vào phiếu đã lập — phiếu đã giao thì cộng sổ cái + gửi lại phiếu sang ERP.
router.post('/:id/tem', rbac('DELIVERY_MANAGE'), c.themTem);

module.exports = router;

'use strict';

const express = require('express');
const c = require('./phaninadmin.controller');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');

// QUẢN TRỊ PHẦN IN — trang gỡ rối: xem/sửa mọi thứ của 1 phần in.
// ⚠ Quyền `PHAN_IN_ADMIN` (mig 078) cho MỌI route, kể cả GET: màn này phơi bày toàn bộ trạng thái
//   runtime và là đường đặt lại giai đoạn, không phải màn tra cứu thường.
const router = express.Router();
router.use(auth);
router.use(rbac('PHAN_IN_ADMIN'));

router.get('/tra-cuu', c.traCuu);

// Route TĨNH đặt TRƯỚC route có tham số động cùng cấp (quy ước đã có ở các module khác).
router.post('/dot-vai/huy', c.huyDotVai);
router.post('/dot-vai/mo', c.moDotVai);
router.patch('/dot-vai/:dotVaiId', c.suaDotVai);
router.post('/dot-vai/:dotVaiId/dat-giai-doan', c.datGiaiDoan);

router.get('/:phanInId', c.chiTiet);
router.patch('/:phanInId', c.suaPhanIn);
router.post('/:phanInId/huy-muc-ready', c.huyMucReady);
// 19/10/2026: khóa ERP (mig 116) · lùi lệnh về trạm bất kỳ (body.xemTruoc = chỉ dựng kế hoạch) · hủy lẻ 1 bản ghi ·
// phân công 1 phiếu · hủy / mở cả phần in.
router.post('/:phanInId/khoa-erp', c.datKhoaErp);
router.post('/:phanInId/luong-sx', c.datLuongSx); // mig 126 — luồng sản xuất + ép trước
router.post('/:phanInId/bo-cong-doan', c.boCongDoan); // 11/11/2026 — bỏ công đoạn In / Ép ủi (body.xemTruoc = chỉ dựng kế hoạch)
router.post('/:phanInId/them-cong-doan', c.themCongDoan); // 19/11/2026 — thêm 1 công đoạn + đặt vào màn đích (body.xemTruoc)
router.post('/:phanInId/them-dot-vai', c.themDotVai); // 19/11/2026 — ERP lỗi thiếu đợt: tạo đợt vải tay (mọi luồng) + đặt màn (body.xemTruoc)
router.post('/:phanInId/lenh/:lenhId/lui-ve', c.luiVe);
router.post('/:phanInId/lenh/:lenhId/rut-dot/:dotVaiId', c.rutDot); // 02/12/2026 — rút 1 đợt khỏi lệnh (đang chạy), body.huyDot
router.post('/:phanInId/lenh/:lenhId/tach-gop/:nguonId', c.tachGop); // 02/12/2026 — tách 1 kế hoạch đã gộp ra để hủy
router.get('/:phanInId/luong-da-huy', c.xemLuongDaHuy); // 24/12/2026 — sơ đồ các bước đã hủy (`moLaiLuong.js`)
router.post('/:phanInId/mo-lai-luong', c.moLaiLuong); // body { lenhId, chon: [key], huyLenh: [id], lyDo }
router.post('/:phanInId/huy-le', c.huyLe);
router.post('/:phanInId/phieu/:phieuId/phan-cong', c.luuPhanCong);
// 26/10/2026: sửa kế hoạch lệnh (cả lệnh đã chạy) · sửa kế hoạch tạm của đợt chưa Ready.
router.get('/:phanInId/lenh/:lenhId/ke-hoach', c.xemKeHoachLenh);
router.put('/:phanInId/lenh/:lenhId/ke-hoach', c.suaKeHoachLenh);
router.put('/:phanInId/ke-hoach-tam/:ktId', c.suaKeHoachTam);
router.post('/:phanInId/huy', c.huyPhanIn);
router.post('/:phanInId/mo', c.moPhanIn);

module.exports = router;

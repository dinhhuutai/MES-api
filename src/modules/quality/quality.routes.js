'use strict';

const express = require('express');
const c = require('./quality.controller');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');

const router = express.Router();
router.use(auth);

// Hành trình 1 tem (gộp KCS/Sửa/OQC/Giao) — cho panel "Hành trình theo tem"
router.get('/tem/:temId/hanh-trinh', rbac('KCS', 'SUA', 'OQC', 'DELIVERY_VIEW', 'DELIVERY_MANAGE'), c.temHanhTrinh);

router.get('/kcs/candidates', rbac('KCS'), c.kcsCandidates);
router.get('/kcs/ton-chua-kiem', rbac('KCS'), c.kcsTonChuaKiem); // Excel "phiếu nhật ký kiểm phẩm chưa kiểm"
router.get('/kcs/history', rbac('KCS'), c.kcsHistory);
router.get('/kcs/done', rbac('KCS'), c.kcsDone);
router.post('/kcs/gop-tem', rbac('KCS'), c.gopTem);
// Ghi NGƯỜI KIỂM của các lượt KCS khi in tem ở sidebar "Đã hoàn thành" — route TĨNH, đặt TRƯỚC `/kcs/:temId`.
router.post('/kcs/nguoi-kiem', rbac('KCS'), c.luuNguoiKiemKcs);router.post('/kcs/:temId', rbac('KCS'), c.recordKcs);

router.get('/sua/candidates', rbac('SUA'), c.suaCandidates);
router.get('/sua/history', rbac('SUA'), c.suaHistory);
router.get('/sua/done', rbac('SUA'), c.suaDone);
// Ghi NGƯỜI SỬA cho các lượt sửa được chọn (modal In tem, mig 080).
// ⚠ Route TĨNH phải đặt TRƯỚC `/sua/:temId` — nếu không sẽ bị route động nuốt (temId='nguoi-sua'
//   → lỗi 'invalid input syntax for type uuid'), cùng bẫy với nhóm `/sua/tem-sua/*` bên dưới.
router.post('/sua/nguoi-sua', rbac('SUA'), c.luuNguoiSua);
// NHẬN SỬA (mig 132): danh sách chờ nhận + lịch sử nhận (đọc — mở cho cả Phân loại lỗi / KCS / quản trị) · nhận / hủy lượt
//   nhận (quyền SUA). `/sua/nhan` là route TĨNH 2 đoạn ⇒ PHẢI đứng trước `/sua/:temId`.
router.get('/sua/cho-nhan', rbac('SUA', 'PHAN_LOAI_LOI', 'KCS', 'WORKFLOW_VIEW'), c.choNhanSua);
router.get('/sua/nhan-lich-su', rbac('SUA', 'PHAN_LOAI_LOI', 'KCS', 'WORKFLOW_VIEW'), c.lichSuNhanSua);
router.post('/sua/nhan', rbac('SUA'), c.nhanSua);
router.post('/sua/nhan/:id/huy', rbac('SUA'), c.huyNhanSua);
router.post('/sua/nhan/:id/mo-lai', rbac('SUA'), c.moLaiNhanSua);
// Gửi LẠI sửa đạt sang ERP (proc MES_spr_MES2SK6) cho 1 lượt trượt — 4 đoạn nên không va `/sua/:temId`.
router.post('/sua/luot/:suaId/gui-lai-erp', rbac('SUA'), c.guiLaiErpSua);
router.post('/sua/:temId', rbac('SUA'), c.recordSua);

router.get('/oqc/candidates', rbac('OQC'), c.oqcCandidates);
router.get('/oqc/history', rbac('OQC'), c.oqcHistory);
router.get('/oqc/done', rbac('OQC'), c.oqcDone);
// Danh mục lỗi ĐANG DÙNG cho ô "Lỗi cho giao" của OQC (01/12/2026) — cùng hàm QC in-line, mở theo quyền OQC.
router.get('/oqc/loai-loi', rbac('OQC'), c.inlineLoaiLoi);
// Danh sách finish: 29/10/2026 chuyển nút từ màn OQC sang Xác nhận chạy › "Danh sách & theo dõi" ⇒ mở cho Sản xuất.
// + `FINISH_VIEW` (mig 140): module Finish ở Trang chủ (danh sách đã finish) cho các phòng ban khác.
router.get('/oqc/finish-list', rbac('OQC', 'PROD_RUN', 'PROD_MONITOR', 'FINISH_VIEW'), c.oqcFinishList);
// FINISH THEO 7 ĐIỀU KIỆN (18/11/2026, `utils/dieuKienFinish.js`): "Chuyển finish" ở modal (người thao tác Xác nhận chạy / OQC);
//   trang admin "Mở điều kiện finish" — `FINISH_MO_DIEU_KIEN` là mã quyền CHỈ admin ('*') có (không nằm trong bảng permission).
router.get('/finish/mo-dieu-kien', rbac('FINISH_MO_DIEU_KIEN'), c.finishDsMoDieuKien);
router.post('/finish/:phanInId/chuyen', rbac('PROD_RUN', 'OQC'), c.finishChuyen);
// Chờ bổ sung (26/12/2026): đánh dấu / gỡ / ghi chú, nhiều phần in 1 lượt — cùng quyền với Chuyển finish.
router.post('/finish/cho-bo-sung', rbac('PROD_RUN', 'OQC'), c.finishChoBoSung);
router.post('/finish/:phanInId/huy-chuyen', rbac('FINISH_MO_DIEU_KIEN'), c.finishHuyChuyen);
router.post('/finish/:phanInId/mo-dieu-kien', rbac('FINISH_MO_DIEU_KIEN'), c.finishMoDieuKien);
router.post('/oqc/:temId/tra-ve', rbac('OQC'), c.oqcReturn);
router.post('/oqc/luot/:id/ghi-nhan-tra-ve', rbac('OQC'), c.oqcGhiNhanTraVe); // 03/12/2026 — trước '/oqc/:temId'
router.post('/oqc/:temId', rbac('OQC'), c.recordOqc);

// Hủy / mở lại TEM SỬA (nhãn 16-) — xóa SL sửa khỏi sổ cái; xem quality.service.
// ⚠ PHẢI đặt TRƯỚC `/sua/:id/huy`: '/sua/tem-sua/huy' cũng có 3 đoạn nên route động sẽ nuốt
// với id='tem-sua' → lỗi 'invalid input syntax for type uuid'.
router.get('/sua/tem-sua/cancelable', rbac('SUA'), c.temSuaList);
router.get('/sua/tem-sua/deleted', rbac('SUA'), c.temSuaDeletedList);
// ⚠ Lệnh hủy/mở ở trang Hủy lệnh xác nhận đòi thêm `HUY_XAC_NHAN` (mig 108) — xem middlewares/rbac.js.
router.post('/sua/tem-sua/huy', rbac('SUA'), rbac.huyXacNhan(), c.temSuaHuy);
router.post('/sua/tem-sua/mo', rbac('SUA'), rbac.huyXacNhan(), c.temSuaMo);

// Hủy xác nhận KCS / Sửa / OQC (lỡ xác nhận lộn / nhập sai số) — trang Hủy lệnh xác nhận
router.get('/kcs/cancelable', rbac('KCS'), c.cancelKcsList);
router.post('/kcs/:id/huy', rbac('KCS'), rbac.huyXacNhan(), c.cancelKcs);
router.get('/sua/cancelable', rbac('SUA'), c.cancelSuaList);
router.post('/sua/:id/huy', rbac('SUA'), rbac.huyXacNhan(), c.cancelSua);
router.get('/oqc/cancelable', rbac('OQC'), c.cancelOqcList);
router.post('/oqc/:id/huy', rbac('OQC'), rbac.huyXacNhan(), c.cancelOqc);
// MỞ LẠI lượt đã hủy xác nhận KCS / Sửa (25/11/2026) — cùng quyền với hủy (quyền công đoạn + `HUY_XAC_NHAN`), lý do bắt buộc.
router.get('/kcs/da-huy', rbac('KCS'), c.moLaiKcsList);
router.post('/kcs/:id/mo-lai', rbac('KCS'), rbac.huyXacNhan(), c.moLaiKcs);
router.get('/sua/da-huy', rbac('SUA'), c.moLaiSuaList);
router.post('/sua/:id/mo-lai', rbac('SUA'), rbac.huyXacNhan(), c.moLaiSua);
// HỦY NGAY TẠI "Lịch sử" của từng màn (14/10/2026, người dùng chốt): CHỈ cần quyền công đoạn (không đòi
// `HUY_XAC_NHAN`), LÝ DO BẮT BUỘC. Cùng service với 3 dòng trên ⇒ cùng chốt chặn sổ cái + cùng báo ERP hủy.
router.post('/kcs/:id/huy-lich-su', rbac('KCS'), c.cancelKcsLichSu);
router.post('/sua/:id/huy-lich-su', rbac('SUA'), c.cancelSuaLichSu);
router.post('/oqc/:id/huy-lich-su', rbac('OQC'), c.cancelOqcLichSu);

// DỌN TEM ĐẾN GIAO — KHÔNG GỬI ERP (03/12/2026): tab ở trang Hủy lệnh xác nhận. `DON_TEM_DEN_GIAO` là mã quyền giả — CHỈ admin
//   ('*') qua (như `FINISH_MO_DIEU_KIEN`). `HE_THONG_XEM` vẫn XEM được (GET) theo luật `rbac`.
router.get('/don-den-giao', rbac('DON_TEM_DEN_GIAO'), c.donDenGiaoXem);
router.post('/don-den-giao', rbac('DON_TEM_DEN_GIAO'), c.donDenGiaoMot);
router.get('/don-den-giao/luot', rbac('DON_TEM_DEN_GIAO'), c.donDenGiaoLuot);
router.post('/don-den-giao/hoan-tac', rbac('DON_TEM_DEN_GIAO'), c.donDenGiaoHoanTac);

// Lịch sử QC trả về (toggle READY/TEST_RUN/OQC)
router.get('/qc-tra-ve', rbac('QC_TRAVE_VIEW'), c.qcTraVeHistory);
// Modal "Danh sách trả về" của TỪNG màn nhận hàng trả về (READY · QC READY · Release 1 · Test Run · KCS ·
// Sửa · Gia công · Sửa thông tin GN). Chỉ ĐỌC ⇒ mở cho quyền của mọi màn đó. ⚠ Route TĨNH, 2 đoạn —
// không va route động nào của module này.
router.get('/tra-ve/danh-sach', rbac('QC_TRAVE_VIEW', 'READY_VIEW', 'READY_QC', 'READY_KHUON', 'READY_FILM', 'READY_MUC',
  'RELEASE1', 'RELEASE2', 'TESTRUN_QA', 'KCS', 'SUA', 'OQC', 'GN_SUA_THONG_TIN'), c.traVeDanhSach);

// QC in-line (kiểm tại chuyền) — route tĩnh trước route động /:phieuId
router.get('/inline/candidates', rbac('QC_INLINE'), c.inlineCandidates);
router.get('/inline/loai-loi', rbac('QC_INLINE'), c.inlineLoaiLoi);
router.get('/inline/history', rbac('QC_INLINE'), c.inlineHistory);
router.get('/inline/done', rbac('QC_INLINE'), c.inlineDone);
router.post('/inline/:phieuId', rbac('QC_INLINE'), c.recordInline);

// Danh mục lỗi
router.get('/loai-loi', rbac('LOI_MANAGE'), c.loaiLoiList);
router.post('/loai-loi', rbac('LOI_MANAGE'), c.loaiLoiCreate);
router.patch('/loai-loi/:id/active', rbac('LOI_MANAGE'), c.loaiLoiToggle);
router.patch('/loai-loi/:id', rbac('LOI_MANAGE'), c.loaiLoiUpdate);

// Danh mục trường hợp giao đặc biệt (OQC dropdown dùng OQC; quản lý dùng GIAODB_MANAGE)
router.get('/giao-dac-biet', rbac('OQC', 'GIAODB_MANAGE'), c.giaoDacBietActive);
router.get('/giao-dac-biet/all', rbac('GIAODB_MANAGE'), c.giaoDacBietList);
router.post('/giao-dac-biet', rbac('GIAODB_MANAGE'), c.giaoDacBietCreate);
router.patch('/giao-dac-biet/:id/active', rbac('GIAODB_MANAGE'), c.giaoDacBietToggle);
router.patch('/giao-dac-biet/:id', rbac('GIAODB_MANAGE'), c.giaoDacBietUpdate);

// ─── PHÂN LOẠI LỖI (mig 075) — trang trong module SẢN XUẤT, dưới KCS ────────
// Route TĨNH `phan-loai-loi/tra-tem` đặt TRƯỚC `:temId` (nếu không Express nuốt mất).
router.get('/phan-loai-loi', rbac('PHAN_LOAI_LOI', 'KCS'), c.plList);
router.get('/phan-loai-loi/tra-tem', rbac('PHAN_LOAI_LOI', 'KCS'), c.plTraTem);
// Mở lại phân loại lỗi đã hủy (25/11/2026) — tab ở trang Hủy lệnh xác nhận; route TĨNH trước `:temId`.
router.get('/phan-loai-loi/da-huy', rbac('PHAN_LOAI_LOI', 'KCS'), c.plMoLaiList);
router.post('/phan-loai-loi/mo-lai/:huyId', rbac('PHAN_LOAI_LOI'), rbac.huyXacNhan(), c.plMoLai);
router.get('/phan-loai-loi/:temId', rbac('PHAN_LOAI_LOI', 'KCS'), c.plChiTiet);
router.post('/phan-loai-loi/:temId', rbac('PHAN_LOAI_LOI'), c.plLuu);
// Hủy phân loại lỗi (14/10/2026): tem về "chưa phân loại" + báo ERP hủy phiếu đã gửi. Lý do bắt buộc.
router.post('/phan-loai-loi/:temId/huy', rbac('PHAN_LOAI_LOI'), c.plHuy);

// Danh mục biện pháp xử lý (dropdown khi nhập dùng quyền thao tác; quản lý dùng BIEN_PHAP_MANAGE)
router.get('/bien-phap', rbac('PHAN_LOAI_LOI', 'KCS', 'BIEN_PHAP_MANAGE'), c.bpList);
router.post('/bien-phap', rbac('BIEN_PHAP_MANAGE'), c.bpCreate);
router.patch('/bien-phap/:id/active', rbac('BIEN_PHAP_MANAGE'), c.bpToggle);
router.patch('/bien-phap/:id', rbac('BIEN_PHAP_MANAGE'), c.bpUpdate);

module.exports = router;

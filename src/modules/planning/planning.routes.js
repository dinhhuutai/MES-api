'use strict';

const express = require('express');
const c = require('./planning.controller');
// Danh sách tem GIA CÔNG dùng chung truy vấn với trang tem của Sản xuất (`listTemDaIn`) — chỉ khác
// quyền, nên gọi thẳng controller bên đó thay vì chép một bản y hệt sang `planning.controller`.
const prodController = require('../production/production.controller');
const auth = require('../../middlewares/auth');
const rbac = require('../../middlewares/rbac');

const router = express.Router();
router.use(auth);

const TEST_VIEW = ['TESTRUN_CNSP', 'TESTRUN_QA', 'RELEASE1', 'RELEASE2'];

// Cài đặt ca theo tuần (Ngắn/Dài)
router.get('/ca-tuan', rbac('RELEASE1', 'RELEASE2'), c.listCaTuan);
router.post('/ca-tuan', rbac('RELEASE1', 'RELEASE2'), c.upsertCaTuan);

// Gộp số lượng đợt vải (Kế hoạch)
router.get('/gop/candidates', rbac('RELEASE1'), c.gopCandidates);
router.get('/gop/history', rbac('RELEASE1'), c.gopHistory);
router.post('/gop', rbac('RELEASE1'), c.gopDotVai);

// Release 1 (Kế hoạch)
router.get('/release1/candidates', rbac('RELEASE1'), c.release1Candidates);
router.get('/release1/history', rbac('RELEASE1'), c.release1History);
router.get('/release-list', rbac('RELEASE1'), c.releaseList);
// Sửa kế hoạch 1 lệnh từ sidebar Danh sách release (28/10/2026) — đọc bằng `GET /replan/:lenhId` có sẵn.
router.put('/release-list/lenh/:lenhId/ke-hoach', rbac('RELEASE1', 'RELEASE2'), c.releaseListSuaKeHoach);
router.post('/release-list/lenh/:lenhId/huy-ke-hoach-gop', rbac('RELEASE1', 'RELEASE2'), c.releaseListHuyKeHoachGop);
// 06/12/2026: dòng kế hoạch gốc của lệnh đã gộp — xem / sửa ngày · giờ · chuyền · thợ in · định mức (không SL, không ERP).
router.get('/release-list/lenh/:lenhId/ke-hoach-goc', rbac('RELEASE1', 'RELEASE2'), c.releaseListKeHoachGoc);
router.put('/release-list/lenh/:lenhId/ke-hoach-goc', rbac('RELEASE1', 'RELEASE2'), c.releaseListSuaKeHoachGoc);
// 06/12/2026: hủy kế hoạch dòng thường (lệnh chưa vào sản xuất) ⇒ rollbackLenh đích Release 1; chỉ khi chưa qua ngày KH.
router.post('/release-list/lenh/:lenhId/huy-ke-hoach', rbac('RELEASE1', 'RELEASE2'), c.releaseListHuyKeHoach);
router.get('/release1/done', rbac('RELEASE1'), c.release1Done);
router.get('/release1/sets', rbac('RELEASE1'), c.releaseSets);
router.post('/release1/set/:setId', rbac('RELEASE1'), c.releaseSet);
// GỢI Ý GIỜ BĐ / KT + ĐỊNH MỨC (22/12/2026, khu Máy — `kehoachtudong/goiYGioRelease1.js`). Route tĩnh trước `/release1/:…`.
router.post('/release1/goi-y-gio', rbac('RELEASE1'), c.release1GoiYGio);
router.post('/release1', rbac('RELEASE1'), c.createRelease1);
// BTP khác kế hoạch (mig 120, 28/10/2026) — trang Hệ thống › BTP khác kế hoạch.
router.get('/btp-khac-kh', rbac('RELEASE1', 'RELEASE2', 'PHAN_IN_ADMIN'), c.btpKhacKhTim);
router.put('/btp-khac-kh/:dotVaiId', rbac('RELEASE1', 'RELEASE2', 'PHAN_IN_ADMIN'), c.btpKhacKhDat);
// Trả đợt vải ở Release 1 NGƯỢC về Kỹ thuật (mở lại READY: hủy xác nhận Khuôn/Film/Mực/QC + cờ làm lại).
router.post('/release1/tra-ve-ky-thuat', rbac('RELEASE1'), c.release1TraVeKyThuat);
// Lệnh bị Test Run trả về Kế hoạch (giữ lệnh) — khối đầu màn Release 1 + xác nhận lại (07/10/2026).
router.get('/release1/test-run-tra-ve', rbac('RELEASE1'), c.release1TestRunTraVe);
router.post('/release1/test-run-tra-ve/:lenhId/xac-nhan', rbac('RELEASE1'), c.release1XacNhanLai);

// Màn "Gom đợt vải" (tên cũ "Tạo đợt sản xuất") — gộp/tách nhiều đợt vải cùng phần in + SL từng đợt ⇒ 1 đợt SX
router.post('/dot-san-xuat', rbac('RELEASE1'), c.createDotSanXuat);

// Test Run (CNSP + QA)
router.get('/test-run/candidates', rbac(...TEST_VIEW), c.testRunCandidates);
router.get('/test-run/history', rbac(...TEST_VIEW), c.testRunHistory);
router.get('/test-run/cnsp-done', rbac(...TEST_VIEW), c.testCnspDone);
router.get('/test-run/qa-done', rbac(...TEST_VIEW), c.testQaDone);
router.get('/test-run/owner-cho-in', rbac(...TEST_VIEW), c.ownerChoIn);
router.get('/lenh/:lenhId', rbac(...TEST_VIEW), c.lenhDetail);
router.post('/test-run/cnsp-confirm-batch', rbac('TESTRUN_CNSP'), c.confirmCNSPBatch);
router.post('/test-run/qa-confirm-batch', rbac('TESTRUN_QA'), c.confirmQABatch);
router.post('/test-run/:lenhId/run', rbac('TESTRUN_CNSP', 'TESTRUN_QA'), c.recordTestRun);
router.post('/test-run/:lenhId/confirm-cnsp', rbac('TESTRUN_CNSP'), c.confirmCNSP);
router.post('/test-run/:lenhId/confirm-qa', rbac('TESTRUN_QA'), c.confirmQA);
// "Không test run": bỏ Test Run → duyệt thẳng Release 2 (đợt SX vào chờ sản xuất).
router.post('/test-run/:lenhId/skip', rbac('TESTRUN_QA', 'RELEASE2'), c.skipTestRun);
router.post('/test-run/:lenhId/cancel-cnsp', rbac('TESTRUN_CNSP'), c.cancelCNSP);
router.post('/test-run/:lenhId/cancel-qa', rbac('TESTRUN_QA'), c.cancelQA);
// Test Run QC trả về Release 1 (hủy lệnh, đợt vải về pool) — kèm lý do.
// Test không đạt → trả về KỸ THUẬT (READY) theo mục rớt; lệnh GIỮ NGUYÊN để QC xong nhảy lại Test Run.
router.post('/test-run/:lenhId/tra-ve-ky-thuat', rbac('TESTRUN_QA'), c.returnTestRunToReady);
// Test Run trả về KẾ HOẠCH (Release 1) — GIỮ lệnh, chỉ gắn cờ + chuông cho Kế hoạch (07/10/2026).
router.post('/test-run/:lenhId/tra-ve-ke-hoach', rbac('TESTRUN_QA'), c.testRunTraVeKeHoach);

// Release 2 (Kế hoạch duyệt cuối)
router.get('/release2/candidates', rbac('RELEASE2'), c.release2Candidates);
router.post('/release2/batch', rbac('RELEASE2'), c.approveRelease2Batch);
router.post('/release2/:lenhId', rbac('RELEASE2'), c.approveRelease2);
// Release 2 trả về KỸ THUẬT (25/10/2026) — cùng luật Test Run trả về (giữ lệnh, phải test lại), nguồn RELEASE2.
router.post('/release2/:lenhId/tra-ve-ky-thuat', rbac('RELEASE2'), c.release2TraVeKyThuat);

// Lập kế hoạch lại + lịch sử kế hoạch (Release 2 + lập lại) — dùng chung quyền module Kế hoạch
router.get('/plan-history', rbac('RELEASE1', 'RELEASE2'), c.planHistory);
router.get('/release2/done', rbac('RELEASE2'), c.release2Done);
router.get('/replan/done', rbac('RELEASE1', 'RELEASE2'), c.replanDone);
router.get('/replan/candidates', rbac('RELEASE1', 'RELEASE2'), c.replanCandidates);
// Mọi ID khớp bộ lọc ("Chọn tất cả N lệnh") + danh sách gọn cho modal quét QR (30/09/2026).
router.get('/replan/ids', rbac('RELEASE1', 'RELEASE2'), c.replanIds);
router.get('/replan/ma-quet', rbac('RELEASE1', 'RELEASE2'), c.replanMaQuet);
router.post('/replan/batch', rbac('RELEASE1', 'RELEASE2'), c.replanBatch);
// ⚠ Route TĨNH (`/done`, `/candidates`, `/batch`) đã đặt TRƯỚC — 2 route `:lenhId` phải ở CUỐI.
router.get('/replan/:lenhId', rbac('RELEASE1', 'RELEASE2'), c.replanDetail);
router.post('/replan/:lenhId', rbac('RELEASE1', 'RELEASE2'), c.replan);

// Gia công: Kế hoạch nhận lại hàng gia công → chuyển OQC
router.get('/gia-cong', rbac('RELEASE1', 'RELEASE2'), c.giaCongList);
// ĐẶT TRƯỚC route có tham số để 'history'/'tem' không bị hiểu thành :lenhId.
router.get('/gia-cong/history', rbac('RELEASE1', 'RELEASE2'), c.giaCongHistory);
// Hủy tem gia công (tab ở trang "Hủy lệnh xác nhận") — SL quay lại phần chờ nhận của lệnh.
// Danh sách tem GIA CÔNG đã in (tem 13 "TH VỀ") — trang *Kế hoạch › Danh sách tem gia công*.
// ⚠ Dùng chung `production.controller.temDaInGiaCong` (1 truy vấn cho cả 2 trang) nhưng ĐI QUA
//   route của Kế hoạch để giữ đúng quyền `RELEASE1`/`RELEASE2` — người chỉ có quyền Sản xuất
//   không xem được tem gia công và ngược lại.
router.get('/gia-cong/tem/danh-sach', rbac('RELEASE1', 'RELEASE2'), prodController.temDaInGiaCong);
router.get('/gia-cong/tem/cancelable', rbac('RELEASE1', 'RELEASE2'), c.giaCongTemCancelable);
// ⚠ Lệnh ghi của trang Hủy lệnh xác nhận đòi thêm `HUY_XAC_NHAN` (mig 108) — KH chỉ xem.
router.post('/gia-cong/tem/:temId/huy', rbac('RELEASE1', 'RELEASE2'), rbac.huyXacNhan(), c.giaCongTemHuy);
// Hủy ngay tại "Lịch sử chuyển" của màn Gia công (14/10/2026): chỉ cần quyền công đoạn; cùng service ở trên
// (lý do bắt buộc, cùng chốt chặn, cùng báo ERP hủy).
router.post('/gia-cong/tem/:temId/huy-lich-su', rbac('RELEASE1', 'RELEASE2'), c.giaCongTemHuy);
router.post('/gia-cong/:lenhId/chuyen-oqc', rbac('RELEASE1', 'RELEASE2'), c.giaCongToOqc);
// Hàng bị OQC trả về → Kế hoạch mang trả lại nhà gia công (tắt cờ, ghi người + giờ).
router.post('/gia-cong/:lenhId/tra-lai', rbac('RELEASE1', 'RELEASE2'), c.giaCongTraLai);

// Kế hoạch tạm: xác nhận lại Release 1 khi phần in Ready xong
router.get('/ke-hoach-tam', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamList);
// ĐẶT TRƯỚC các route có tham số để 'history'/'done' không bị hiểu thành :id.
router.get('/ke-hoach-tam/history', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamHistory);
router.get('/ke-hoach-tam/done', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamDone);
// Danh sach ke hoach tam (da release 1 that su / chua release vi chua Ready). Route TINH -> dat truoc '/:id'.
router.get('/ke-hoach-tam/danh-sach', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamTheoDoi);
// Tab "Hủy kế hoạch tạm" ở *Hủy lệnh xác nhận* (19/10/2026) — route TĨNH đặt trước '/:id'; ghi đòi thêm `HUY_XAC_NHAN`
//   (mig 108) như mọi lệnh ghi của trang đó. Nút thùng rác ở chính màn Kế hoạch tạm vẫn dùng `DELETE /:id` (không đòi).
router.get('/ke-hoach-tam/huy/candidates', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamHuyCandidates);
router.post('/ke-hoach-tam/:id/huy', rbac('RELEASE1', 'RELEASE2'), rbac.huyXacNhan(), c.keHoachTamHuy);
// Lập kế hoạch tạm cho CẢ GOM SET chưa đủ Ready (đặt trước ':id' để 'set' không bị hiểu thành id).
router.post('/ke-hoach-tam/set/:setId', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamSet);
router.post('/ke-hoach-tam/:id/xac-nhan', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamConfirm);
router.patch('/ke-hoach-tam/:id', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamUpdate);
router.delete('/ke-hoach-tam/:id', rbac('RELEASE1', 'RELEASE2'), c.keHoachTamDelete);

// Hủy lệnh / hoàn tác release (đưa đợt vải về lại Release 1)
// `LENH_CANCEL_ANY` (mig 065) = hủy TÙY CHỌN mọi trạng thái — vào được tab dù không có RELEASE1/2;
// chế độ mở rộng vẫn được kiểm lại trong controller (`coQuyenHuyTuyChon`).
router.get('/huy-lenh/candidates', rbac('RELEASE1', 'RELEASE2', 'LENH_CANCEL_ANY'), c.cancelableLenh);
router.get('/huy-lenh/:lenhId/lan-test', rbac('RELEASE1', 'RELEASE2', 'LENH_CANCEL_ANY'), c.lanTestChoHuy);
// Ghi: thêm `HUY_XAC_NHAN` (mig 108) — `LENH_CANCEL_ANY` tự nó đã là quyền hủy nên cũng cho qua.
router.post('/huy-lenh/:lenhId', rbac('RELEASE1', 'RELEASE2', 'LENH_CANCEL_ANY'), rbac.huyXacNhan('LENH_CANCEL_ANY'), c.cancelLenh);

// Tab "Hủy test run" (02/10/2026) — gỡ 1 lượt test QA xác nhận nhầm phần in. Ghi đòi thêm `HUY_XAC_NHAN`.
const HUY_TEST = ['TESTRUN_QA', 'RELEASE1', 'RELEASE2', 'LENH_CANCEL_ANY'];
router.get('/huy-lan-test/candidates', rbac(...HUY_TEST), c.lanTestCancelable);
router.post('/huy-lan-test/:testRunId', rbac(...HUY_TEST), rbac.huyXacNhan('LENH_CANCEL_ANY'), c.huyLanTest);

module.exports = router;

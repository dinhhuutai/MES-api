'use strict';

const express = require('express');
const cors = require('cors');
const env = require('./config/env');
const { ok } = require('./utils/response');
const { notFound, errorHandler } = require('./middlewares/errorHandler');
const trimQuery = require('./middlewares/trimQuery');

const authRoutes = require('./modules/auth/auth.routes');
const usersRoutes = require('./modules/users/users.routes');
const rolesRoutes = require('./modules/roles/roles.routes');
const permissionsRoutes = require('./modules/permissions/permissions.routes');
const catalogRoutes = require('./modules/catalog/catalog.routes');
const appmoduleRoutes = require('./modules/appmodule/appmodule.routes');
const ordersRoutes = require('./modules/orders/orders.routes');
const phanInAdminRoutes = require('./modules/phaninadmin/phaninadmin.routes');
const technicalRoutes = require('./modules/technical/technical.routes');
const hsktRoutes = require('./modules/hskt/hskt.routes');
const gomsetRoutes = require('./modules/gomset/gomset.routes');
const planningRoutes = require('./modules/planning/planning.routes');
const productionRoutes = require('./modules/production/production.routes');
const qualityRoutes = require('./modules/quality/quality.routes');
const deliveryRoutes = require('./modules/delivery/delivery.routes');
const wfconfigRoutes = require('./modules/wfconfig/wfconfig.routes');
const dashboardRoutes = require('./modules/dashboard/dashboard.routes');
const kpiReadyRoutes = require('./modules/kpiready/kpiready.routes');
const thoiGianTramRoutes = require('./modules/thoigiantram/thoigiantram.routes');
const erpsyncRoutes = require('./modules/erpsync/erpsync.routes');
const hienThiPainRoutes = require('./modules/hienthipain/hienthipain.routes');
const tinhChatInRoutes = require('./modules/tinhchatin/tinhchatin.routes');
const loaiKiengRoutes = require('./modules/loaikieng/loaikieng.routes');
const caiDatApiRoutes = require('./modules/caidatapi/caidatapi.routes');
const caiDatTinhNangRoutes = require('./modules/caidattinhnang/caidattinhnang.routes');
const thongBaoRoutes = require('./modules/thongbao/thongbao.routes');
const siSoRoutes = require('./modules/siso/siso.routes');
const duyetRoutes = require('./modules/duyet/duyet.routes');
const mauTemRoutes = require('./modules/mautem/mautem.routes');
// Thiết kế PHIẾU (mig 094) — cùng khuôn mẫu tem, nhưng bố cục có VÙNG LẶP DÒNG.
const mauPhieuRoutes = require('./modules/mauphieu/mauphieu.routes');
const khachHangRoutes = require('./modules/khachhang/khachhang.routes');
const suaThongTinRoutes = require('./modules/suathongtin/suathongtin.routes');
const presenceRoutes = require('./modules/presence/presence.routes');
const phienRoutes = require('./modules/phien/phien.routes');
const financeRoutes = require('./modules/finance/finance.routes');
const chuyenRoutes = require('./modules/chuyen/chuyen.routes');
const baoCaoRoutes = require('./modules/bao-cao/bao-cao.routes');
const manualEntryRoutes = require('./modules/manualentry/manualentry.routes');

const app = express();

// NÉN GZIP mọi response (01/10/2026). JSON danh sách nén ~10 lần (đo prod: `/dashboard/bang-2` +
// `/dieu-phoi` mỗi API ~1 MB thô) ⇒ người dùng ở xưởng/điện thoại tải nhanh hơn hẳn. Response < 1 KB
// không nén (tốn CPU hơn lợi). Socket.io gắn thẳng vào http server (`index.js`) nên không qua đây.
// ⚠ FAIL-OPEN: máy chủ quên `npm install` thì THIẾU package ⇒ chỉ cảnh báo, backend vẫn chạy (không
//   nén) — đừng để 1 tính năng phụ làm sập cả BE (502 → trình duyệt báo CORS, CLAUDE.md §11.5).
let nenGzip = null;
try { nenGzip = require('compression'); } catch (e) {
  console.warn('[nen] Thiếu package "compression" — chạy `npm install` trong thư mục backend. Tạm KHÔNG nén response.');
}
if (nenGzip) app.use(nenGzip({ threshold: 1024 }));

app.use(cors({ origin: env.corsOrigin, credentials: true }));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
// Cắt khoảng trắng thừa ở MỌI tham số query (ô tìm kiếm, ô lọc, mã dán từ Excel…).
app.use(trimQuery);
// Mọi request ghi ⇒ cache đọc dùng chung (`utils/cacheDoc.js`) hết hiệu lực ngay (21/10/2026).
app.use(require('./middlewares/danhDauGhi'));

// Phục vụ file đã upload (ảnh avatar...). URL public thật do PUBLIC_BASE_URL quyết định;
// dòng này cho phép truy cập trực tiếp qua chính backend (hữu ích khi test local).
app.use('/uploads', express.static(require('path').join(env.upload.root)));

// Health check — kèm COMMIT git đang chạy + giờ KHỞI ĐỘNG tiến trình (26/11/2026: prod chạy bản cũ nhiều ngày vì 1 tiến
//   trình node mồ côi giữ cổng, PM2 `mes` chết EADDRINUSE lặp 257 nghìn lần mà `git pull` + `pm2 restart` vẫn "thành công").
//   Deploy xong mở `/api/health`: `commit` phải = commit vừa pull, `khoi_dong` phải là vừa xong.
const KHOI_DONG = new Date().toISOString();
const COMMIT = (() => {
  try {
    const fs = require('fs');
    const path = require('path');
    const git = path.join(__dirname, '..', '.git');
    const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 7);
    const ref = head.slice(4).trim();
    const f = path.join(git, ref);
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim().slice(0, 7);
    const packed = fs.readFileSync(path.join(git, 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(` ${ref}`));
    return packed ? packed.slice(0, 7) : null;
  } catch { return null; }
})();
app.get('/api/health', (req, res) => ok(res, {
  status: 'up', time: new Date().toISOString(), khoi_dong: KHOI_DONG, commit: COMMIT,
}, 'OK'));

// ⚠ TRANG CÔNG KHAI — KHÔNG ĐĂNG NHẬP (26/11/2026, trang `/san-luong`): chỉ đọc + danh sách trắng trường, xem file router.
app.use('/api/cong-khai', require('./modules/congkhai/congkhai.routes'));

// Modules
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/phong-ban', require('./modules/phongban/phongban.routes'));   // mig 104 — phòng ban & tổ
app.use('/api/ly-do-nghen', require('./modules/lydonghen/lydonghen.routes')); // mig 106 — lý do nghẽn
app.use('/api/roles', rolesRoutes);
app.use('/api/permissions', permissionsRoutes);
app.use('/api/catalog', catalogRoutes);
app.use('/api/modules', appmoduleRoutes);
app.use('/api/phan-in', ordersRoutes);
app.use('/api/quan-tri-phan-in', phanInAdminRoutes);
app.use('/api/lich-su-phan-in', require('./modules/lichsuphanin/lichsuphanin.routes')); // 16/11/2026 — lịch sử thao tác 1 phần in
app.use('/api/file-kt', require('./modules/filekt/filekt.routes')); // 17/11/2026 (mig 136) — ghi nhận file phần in xuống Phòng KT
app.use('/api/ready', technicalRoutes);
app.use('/api/hskt', hsktRoutes);
app.use('/api/gom-set', gomsetRoutes);
app.use('/api/planning', planningRoutes);
app.use('/api/ke-hoach-tu-dong', require('./modules/kehoachtudong/kehoachtudong.routes')); // 13/12/2026 — xếp lịch khu Máy
app.use('/api/bao-cao-dieu-phoi', require('./modules/dieuphoi/dieuphoi.routes')); // 16/12/2026 — Báo cáo điều phối nhà máy
app.use('/api/production', productionRoutes);
app.use('/api/quality', qualityRoutes);
app.use('/api/giao-hang', deliveryRoutes);
// Module Finish (mig 140) — Báo cáo tổng finish + điều phối chưa finish.
app.use('/api/finish', require('./modules/finish/finish.routes'));
app.use('/api/wf', wfconfigRoutes);
app.use('/api/dashboard', dashboardRoutes);
// Dashboard > KPI READY (5 KPI + bảng theo dõi phần in qua 23 cột checklist) + trang chọn đơn
// hàng lấy số liệu ở Hệ thống — mig 093.
app.use('/api/kpi-ready', kpiReadyRoutes);
// Dashboard > Thời gian trạm (đo thời gian ở từng trạm theo nguồn mốc của dải "Theo dõi")
app.use('/api/thoi-gian-tram', thoiGianTramRoutes);
app.use('/api/erp', erpsyncRoutes);
// Hệ thống > Hiển thị theo phương án in (bật/tắt Máy/Bàn/Robot/Khác cho từng trang — mig 067)
app.use('/api/hien-thi-pain', hienThiPainRoutes);
// Hệ thống > Tính chất in (phân luồng + bỏ qua khi đồng bộ ERP — mig 123)
app.use('/api/tinh-chat-in', tinhChatInRoutes);
// Hệ thống > Danh mục kiếng (chọn khi in tem in kiếng — mig 126)
app.use('/api/loai-kieng', loaiKiengRoutes);
// Hệ thống > Cài đặt API (bật/tắt 3 API ERP ngay trên giao diện — mig 083)
app.use('/api/cai-dat-api', caiDatApiRoutes);
// Hệ thống > Cài đặt tính năng (bật/tắt luật nghiệp vụ: chặn Release 1 theo loại chuyền · duyệt
// đổi phương án in — mig 087)
app.use('/api/cai-dat-tinh-nang', caiDatTinhNangRoutes);
// Thông báo (chuông cạnh avatar) + bật/tắt theo người & theo hệ thống + Web Push — mig 085
app.use('/api/thong-bao', thongBaoRoutes);
app.use('/api/si-so', siSoRoutes);
app.use('/api/duyet', duyetRoutes);
app.use('/api/mau-tem', mauTemRoutes);
app.use('/api/mau-phieu', mauPhieuRoutes);
// Hệ thống > Khách hàng (địa chỉ + địa chỉ giao mặc định, in lên phiếu giao — mig 099)
app.use('/api/khach-hang', khachHangRoutes);
// READY trả về Giao nhận sửa thông tin (mig 105).
app.use('/api/sua-thong-tin', suaThongTinRoutes);
app.use('/api/presence', presenceRoutes);
app.use('/api/phien', phienRoutes);
app.use('/api/tai-chinh', financeRoutes);
app.use('/api/chuyen', chuyenRoutes);
app.use('/api/bao-cao', baoCaoRoutes);
app.use('/api/nhap-tay', manualEntryRoutes);
// Agent MES THLA — trợ lý AI chỉ đọc (19/11/2026, mig 138). SDK Gemini/MCP nạp lười trong module.
app.use('/api/ai', require('./modules/ai/ai.routes'));
// Hàng đợi tích tem (19/11/2026) — KCS · Phân loại lỗi · Nhận sửa · Sửa lưu quá 5 s ⇒ máy chủ chạy dần (`modules/hangdoi`).
app.use('/api/hang-doi', require('./modules/hangdoi/hangdoi.routes'));

// 404 + error
app.use(notFound);
app.use(errorHandler);

module.exports = app;

'use strict';

const http = require('http');
const { Server } = require('socket.io');
const app = require('./app');
const env = require('./config/env');
const sockets = require('./sockets');
const { pool } = require('./config/db');
const webPush = require('./utils/webPush'); // trạng thái Web Push (mig 085) — in lúc khởi động
// [ERP TẮT TẠM] vô hiệu hóa job tự kết nối ERP để kiểm tra. Bỏ comment 2 dòng (đây + startErpSyncJob bên dưới) để bật lại.
 const { startErpSyncJob } = require('./jobs/erpSync.job');
const { startCleanupJob } = require('./jobs/cleanup.job');
const { startDryingJob } = require('./jobs/drying.job');

const server = http.createServer(app);
// Reverse proxy (IIS ARR) dùng lại kết nối tới Node. Node mặc định đóng kết nối rảnh sau 5 giây ⇒ ARR gửi đúng lúc đó sẽ
// nhận lỗi 502.3 ngẫu nhiên. Giữ lâu hơn phía proxy; `headersTimeout` phải lớn hơn `keepAliveTimeout`.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
const io = new Server(server, {
  cors: {
    origin: [
      "http://localhost:3000",
      "https://mes.thuanhunglongan.com"
    ],
    credentials: true
  }
});
sockets.init(io);

async function start() {
  try {
    // Kiểm tra kết nối DB trước khi mở cổng.
    await pool.query('SELECT 1');
    console.log('[db] Kết nối PostgreSQL OK');
  } catch (err) {
    console.error('[db] KHÔNG kết nối được PostgreSQL:', err.message);
    process.exit(1);
  }
  server.listen(env.port, () => {
    console.log(`[server] THLA MES API chạy tại http://localhost:${env.port} (${env.nodeEnv})`);
    // ⚠⚠ IN 2 URL ERP NGAY LÚC KHỞI ĐỘNG — lỗi 2026-08-11: production chỉ đặt URL nhận vải, URL lấy
    //   mã tem trỏ host khác ⇒ đồng bộ chạy ngon mà KHÔNG IN ĐƯỢC TEM, log đồng bộ vẫn xanh nên rất
    //   khó đoán. Nhìn 2 dòng này là thấy ngay 2 đường có cùng host không.
    console.log(`[erp] Nhận vải : ${env.erp.phieuNhanVaiUrl}`);
    // ⚠ ERP đổi tên endpoint `/barcode-tem` → `/barcode-tem-15` (16/09/2026). Biến `.env` nhận cả tên mới
    //   (`ERP_BARCODE_TEM_15_URL`, ưu tiên) lẫn tên cũ; nhắc ngay ở đây nếu URL vẫn còn đuôi cũ.
    console.log(`[erp] Mã tem 15: ${env.erp.barcodeTemUrl}`
      + (process.env.ERP_BARCODE_TEM_15_URL || process.env.ERP_BARCODE_TEM_URL
        ? '' : '   ⚠ CHƯA đặt ERP_BARCODE_TEM_15_URL trong .env — đang suy theo gốc URL nhận vải')
      + (/\/barcode-tem$/.test(env.erp.barcodeTemUrl)
        ? '   ⚠⚠ URL còn đuôi CŨ /barcode-tem — ERP đã đổi thành /barcode-tem-15, sửa .env đi' : ''));
    // Mã tem 17 (sửa đạt) / 13 (gia công về) xin từ endpoint RIÊNG — thiếu là 2 công đoạn đó lấy
    // nhầm dãy số của tem 15. In cùng chỗ để 1 lần nhìn là thấy đủ mọi đường đi tới ERP.
    console.log(`[erp] Mã tem 17: ${env.erp.barcodeTem17Url}`
      + (process.env.ERP_BARCODE_TEM_17_URL ? '' : '   ⚠ CHƯA đặt ERP_BARCODE_TEM_17_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Mã tem 13: ${env.erp.barcodeTem13Url}`
      + (process.env.ERP_BARCODE_TEM_13_URL ? '' : '   ⚠ CHƯA đặt ERP_BARCODE_TEM_13_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Ghi in tem: ${env.erp.ghiInTemUrl}`
      + (env.erp.ghiInTemEnabled ? '' : '   (ĐANG TẮT qua ERP_GHI_IN_TEM_ENABLED=false)')
      + (process.env.ERP_GHI_IN_TEM_URL ? '' : '   ⚠ CHƯA đặt ERP_GHI_IN_TEM_URL trong .env — đang suy theo gốc URL nhận vải'));
    // 3 API thêm 04/09/2026 — in cùng chỗ để vẫn nhìn 1 lần là thấy đủ mọi đường đi tới ERP.
    console.log(`[erp] ID phiếu giao : ${env.erp.layIdPhieuGiaoUrl}`
      + (process.env.ERP_LAY_ID_PHIEU_GIAO_URL ? '' : '   ⚠ CHƯA đặt ERP_LAY_ID_PHIEU_GIAO_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi phiếu giao: ${env.erp.guiPhieuGiaoUrl}`
      + (env.erp.guiPhieuGiaoEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_PHIEU_GIAO_ENABLED=false)')
      + (process.env.ERP_GUI_PHIEU_GIAO_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_PHIEU_GIAO_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi PL lỗi   : ${env.erp.guiPhanLoaiLoiUrl}`
      + (env.erp.guiPhanLoaiLoiEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_PHAN_LOAI_LOI_ENABLED=false)')
      + (process.env.ERP_GUI_PHAN_LOAI_LOI_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_PHAN_LOAI_LOI_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi sửa đạt  : ${env.erp.guiSuaDatUrl}`
      + (env.erp.guiSuaDatEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_SUA_DAT_ENABLED=false)')
      + (process.env.ERP_GUI_SUA_DAT_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_SUA_DAT_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi kiểm KCS : ${env.erp.guiKiemPhamUrl}`
      + (env.erp.guiKiemPhamEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_KIEM_PHAM_ENABLED=false)')
      + (process.env.ERP_GUI_KIEM_PHAM_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_KIEM_PHAM_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi OQC      : ${env.erp.guiOqcUrl}`
      + (env.erp.guiOqcEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_OQC_ENABLED=false)')
      + (process.env.ERP_GUI_OQC_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_OQC_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi Release 1: ${env.erp.guiRelease1Url}`
      + (env.erp.guiRelease1Enabled ? '' : '   (ĐANG TẮT qua ERP_GUI_RELEASE_1_ENABLED=false)')
      + (process.env.ERP_GUI_RELEASE_1_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_RELEASE_1_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi tem g.công: ${env.erp.guiTemGiaCongUrl}`
      + (env.erp.guiTemGiaCongEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_TEM_GIA_CONG_ENABLED=false)')
      + (process.env.ERP_GUI_TEM_GIA_CONG_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_TEM_GIA_CONG_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi hủy vải  : ${env.erp.guiDsHuyVaiUrl}`
      + (env.erp.guiDsHuyVaiEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_DS_HUY_VAI_ENABLED=false)')
      + (process.env.ERP_GUI_DS_HUY_VAI_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_DS_HUY_VAI_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Gửi hủy IDMES: ${env.erp.guiHuyIdMesUrl}`
      + (env.erp.guiHuyIdMesEnabled ? '' : '   (ĐANG TẮT qua ERP_GUI_IDMES_HUY_ENABLED=false)')
      + (process.env.ERP_GUI_IDMES_HUY_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_IDMES_HUY_URL — đang suy theo gốc URL nhận vải'));
    console.log(`[erp] Hủy Release 1: ${env.erp.guiHuyRelease1Url}`
      + (env.erp.guiHuyRelease1Enabled ? '' : '   (ĐANG TẮT qua ERP_GUI_RELEASE_1_HUY_ENABLED=false)')
      + (process.env.ERP_GUI_RELEASE_1_HUY_URL ? '' : '   ⚠ CHƯA đặt ERP_GUI_RELEASE_1_HUY_URL — đang suy theo gốc URL nhận vải'));
    // ⚠ Web Push (mig 085): thiếu VAPID key / chưa cài `web-push` thì TỰ TẮT — chuông và popup khi
    //   app đang mở vẫn chạy, chỉ mất phần "báo cả khi đóng app". In ra để khỏi phải đi dò vì sao.
    const tt = webPush.trangThai();
    console.log(`[push] Web Push : ${tt.san_sang ? 'sẵn sàng' : `TẮT — ${tt.ly_do}`}`);
    // [ERP TẮT TẠM] không tự đồng bộ ERP. Bỏ comment để bật lại.
     startErpSyncJob();
    // ⚠ 07/10/2026 BỎ job kéo /ds-phan-in-sua-thong-tin: phần in trả về GN nay quay lại qua đồng bộ chính
    //   (`erpsync.runSync` → `suathongtin/gnErp.truocDongBo`) khi GN xác nhận lại đợt trên ERP.
    startCleanupJob();
    startDryingJob();
    // Tự Chạy hoàn tất lệnh đã in đủ (tính cả vải hư + thiếu) — chỉ máy chủ, xem `modules/production/tuHoanTat.js`.
    require('./modules/production/tuHoanTat').startTuHoanTatJob();
    // Hàng đợi tự gửi lại lượt gửi ERP bị lỗi (06/11/2026) — chỉ chạy trên máy chủ (xem đầu file job).
    require('./jobs/erpTuGuiLai.job').startErpTuGuiLaiJob();
    // Hàng đợi tích tem (19/11/2026) — KCS · Phân loại lỗi · Nhận sửa · Sửa; chỉ máy chủ (xem `modules/hangdoi/hangDoi.js`).
    require('./modules/hangdoi/hangDoi').startHangDoiJob();
    // Luật SLA theo giờ (mig 109) — nạp từ `cai_dat_sla_gio` + nạp lại mỗi 60s; thiếu bảng ⇒ mặc định.
    require('./utils/slaTheoGio').batDauNapDinhKy();
  });
}

start();

'use strict';

const axios = require('axios');
const repo = require('./caidatapi.repository');
const AppError = require('../../utils/AppError');
const env = require('../../config/env');
const { buildMeta } = require('../../utils/pagination');
const { MA_HOP_LE, DANH_MUC_API, tachCodePhan, xoaCache, danhSachCauHinh, urlCua } = require('../../utils/caiDatApi');

// Danh sách API + trạng thái bật/tắt + URL đang gọi + người/giờ sửa gần nhất.
async function danhSach() {
  const [ds, sua] = await Promise.all([danhSachCauHinh(), thongTinSuaAnToan()]);
  const theoMa = new Map(sua.map((r) => [r.ma_api, r]));
  return ds.map((x) => {
    const s = theoMa.get(x.ma) || {};
    const them = x.ma === 'ERP_TU_GUI_LAI' ? { trang_thai_job: require('../../jobs/erpTuGuiLai.job').trangThai() } : {};
    return { ...x, ghi_chu: s.ghi_chu || null, nguoi_sua: s.nguoi || null, tg_sua: s.updated_date || null, ...them };
  });
}

// Thiếu bảng (chưa chạy mig 083) thì vẫn mở được trang — chỉ không có thông tin người sửa.
async function thongTinSuaAnToan() {
  try { return await repo.thongTinSua(); } catch { return []; }
}

// Lưu nhiều dòng 1 lượt. Mã lạ bị bỏ qua (danh mục nằm ở code, không tin dữ liệu từ client).
async function luu(items, actorId) {
  const ds = (Array.isArray(items) ? items : []).filter((x) => x && MA_HOP_LE.has(x.ma));
  if (!ds.length) throw new AppError('Không có mục hợp lệ để lưu', { status: 422, errorCode: 'EMPTY' });
  // ⚠ Chuẩn hóa danh sách code phần NGAY LÚC LƯU (bỏ dòng trống, viết HOA, mỗi mã 1 dòng) — để
  //   người dùng dán từ Excel vào cũng khớp, và người sau mở ra thấy đúng thứ đã có hiệu lực.
  //   Chỉ API nào khai `loc_code_phan` mới lưu; API khác luôn ghi null (tránh dữ liệu rác).
  for (const it of ds) {
    const meta = DANH_MUC_API.find((x) => x.ma === it.ma);
    const codePhan = meta && meta.loc_code_phan ? tachCodePhan(it.code_phan).join('\n') : null;
    await repo.luu({ ma: it.ma, bat: it.bat, ghiChu: it.ghi_chu, codePhan }, actorId);
  }
  xoaCache(); // có hiệu lực NGAY, không chờ hết TTL 30s
  return danhSach();
}

// ⚠⚠ THỬ KẾT NỐI = CHỈ KIỂM TỚI ĐƯỢC MÁY CHỦ ERP HAY KHÔNG — cố ý KHÔNG gọi vào endpoint nghiệp vụ:
//   · `/barcode-tem-15` (và `-17`/`-13`) mỗi lần gọi là **TIÊU MỘT MÃ TEM** của ERP (thủng dãy số);
//   · `/ghi-in-tem` gọi thử sẽ **ghi một bản ghi rác** vào ERP;
//   · `/phieu-nhan-vai-60` chạy proc rất nặng (timeout mặc định 10 phút).
//   Mà thứ cần biết đúng là "có ra tới host không" — đúng sự cố 11/08/2026 (gọi nhầm host LAN,
//   đồng bộ vẫn xanh mà lấy mã tem thì timeout). Bất kỳ phản hồi HTTP nào (kể cả 404) = mạng thông.
async function thuKetNoi(ma) {
  if (!MA_HOP_LE.has(ma)) throw new AppError('API không hợp lệ', { status: 400, errorCode: 'INVALID' });
  const url = urlCua(ma);
  if (!url) throw new AppError('API này chưa cấu hình URL', { status: 422, errorCode: 'NO_URL' });

  let goc;
  try { goc = new URL(url).origin; }
  catch { throw new AppError(`URL không hợp lệ: ${url}`, { status: 422, errorCode: 'BAD_URL' }); }

  const t0 = Date.now();
  try {
    const res = await axios.get(goc, {
      timeout: 8000,
      proxy: erpProxy(),
      validateStatus: () => true, // 404/401 vẫn là "tới được máy chủ"
      headers: { ...(env.erp.apiHeaders || {}) },
    });
    return {
      ok: true, url, goc, http: res.status, ms: Date.now() - t0,
      thong_diep: `Tới được máy chủ ERP (HTTP ${res.status}) sau ${Date.now() - t0}ms`,
    };
  } catch (e) {
    return {
      ok: false, url, goc, ms: Date.now() - t0,
      thong_diep: `KHÔNG tới được ${goc}: ${e.message}`,
    };
  }
}

function erpProxy() {
  if (!env.erp.proxyUrl) return undefined;
  try {
    const u = new URL(env.erp.proxyUrl);
    return { host: u.hostname, port: Number(u.port) || 80, protocol: u.protocol.replace(':', '') };
  } catch { return undefined; }
}

// LỊCH SỬ GỌI API — mọi API có ghi vết qua `utils/erpApiLog.ghiLog`.
// API đồng bộ đợt vải KHÔNG ở đây: nó đã có màn *Đồng bộ ERP* riêng với bảng `erp_sync_log`.
//
// ⚠⚠ DANH SÁCH NÀY PHẢI PHỦ ĐỦ `erpApiLog.TEN_BANG` — bài học 16/09/2026: 5 API thêm về sau
//   (3 API ngày 04/09 + 2 API mã tem 17/13 ngày 06/09) **ghi log đầy đủ xuống `audit_log` nhưng
//   KHÔNG được khai ở đây** ⇒ bấm nút "Lịch sử" ra 404 `NO_HISTORY`, người dùng thấy trang trống
//   và tưởng backend không ghi gì. FE `CaiDatApiPage.CO_LICH_SU` thì đã khai ⇒ nút vẫn hiện ra.
//   ⇒ Thêm API mới có ghi vết thì sửa **CẢ HAI** chỗ (ở đây + `CO_LICH_SU` bên FE).
const MA_CO_LICH_SU = new Set([
  'ERP_BARCODE_TEM', 'ERP_BARCODE_TEM_17', 'ERP_BARCODE_TEM_13', 'ERP_GHI_IN_TEM',
  'ERP_LAY_ID_PHIEU_GIAO', 'ERP_GUI_PHIEU_GIAO', 'ERP_GUI_PHAN_LOAI_LOI', 'ERP_GUI_SUA_DAT', 'ERP_GUI_KIEM_PHAM',
  'ERP_GUI_TEM_GIA_CONG', 'ERP_DS_SUA_THONG_TIN', 'ERP_GUI_DS_HUY_VAI', 'ERP_GUI_OQC', 'ERP_GUI_RELEASE_1',
  'ERP_GUI_HUY_IDMES', 'ERP_GUI_HUY_RELEASE_1', 'ERP_GUI_NHAN_SUA', 'ERP_LAY_DINH_MUC_HSKT', 'ERP_GUI_TICH_GIAO',
]);

async function lichSu(ma, { date, search, page, limit, offset, loc, ketQua, soLuong }) {
  if (!MA_CO_LICH_SU.has(ma)) {
    throw new AppError('API này chưa có lịch sử gọi', { status: 404, errorCode: 'NO_HISTORY' });
  }
  // ⚠ Thiếu bảng/lỗi đọc ⇒ trả rỗng thay vì ném lỗi: đây là màn TRA CỨU, hỏng nó không được
  //   chặn người dùng bật/tắt API (cùng tinh thần fail-open của `utils/caiDatApi`).
  try {
    const { rows, total } = await repo.lichSu({
      ma, date, search, offset, limit, loc, ketQua: repo.KET_QUA.has(ketQua) ? ketQua : '', soLuong,
    });
    // Hàng đợi tự gửi lại (06/11/2026): kênh này có trong hàng đợi không + gửi tới lần thứ mấy ⇒ ô Kết quả của dòng lỗi
    //   ghi "chờ tự gửi lại (lần k/5)" / "đã gửi đủ 5 lần".
    const job = require('../../jobs/erpTuGuiLai.job');
    const tuGuiLai = job.KENH.includes(ma)
      ? { co: true, toi_da: job.trangThai().toi_da, chay: !!job.trangThai().chay_tren_may } : { co: false };
    return { items: rows, meta: buildMeta(page, limit, total), tu_gui_lai: tuGuiLai };
  } catch (e) {
    console.warn(`[cai-dat-api] Không đọc được lịch sử ${ma}: ${e.message}`);
    return { items: [], meta: buildMeta(page, limit, 0) };
  }
}

module.exports = { danhSach, luu, thuKetNoi, lichSu, MA_CO_LICH_SU };

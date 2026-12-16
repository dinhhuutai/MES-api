'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GHI VẾT MỌI LƯỢT GỌI API ERP — nguồn cho trang *Hệ thống > Cài đặt API* (nút "Lịch sử").
//
// Vì sao cần: trước đây 2 API đẩy/kéo chỉ để lại `console.log` trên máy chủ ⇒ muốn biết
// "hôm qua gửi cái gì lên ERP, IDMES bao nhiêu" thì phải SSH đọc log. Mà **IDMES là khóa đối
// soát 2 bên** (MES ↔ ERP) nên bắt buộc phải tra được từ giao diện.
//
// ⚠ KHÔNG thêm bảng — dùng `audit_log` (forward-only, đã có sẵn). Khối lượng rất nhẹ:
//   ~2 dòng / 1 tem in ra, mà prod hiện chỉ ~26 tem / 7 ngày.
//
// ⚠⚠ HÌNH DẠNG `gia_tri_moi` THỐNG NHẤT cho MỌI dòng mới (cả thành công lẫn lỗi):
//     { id_mes, ma_tem, url, thanh_cong, so_lan_thu, thoi_gian_ms, gui, nhan, loi }
//   Nhờ vậy màn lịch sử chỉ cần 1 cách đọc. Dòng CŨ (trước 15/08/2026) có hình dạng khác
//   ({id_mes, ma_tem} khi thành công · {loi, payload} khi lỗi) ⇒ hàm đọc phải COALESCE,
//   xem `caidatapi.repository.lichSu`.
//
// ⚠ MỌI LỖI ĐỀU BỊ NUỐT: đây là bước ghi vết, hỏng nó KHÔNG được kéo theo lỗi cho luồng in tem.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../config/db');

// `ten_bang` của từng API. `ERP_GHI_IN_TEM` cố ý giữ 'tem' + `id_ban_ghi = tem.id` để dòng lịch sử
// còn LIÊN KẾT được với tem (và tương thích với các dòng đã ghi từ 14/08/2026).
// ⚠ 3 API thêm 04/09/2026: `ERP_GUI_PHIEU_GIAO` gắn `giao_hang`+id phiếu, `ERP_GUI_PHAN_LOAI_LOI` gắn
//   `tem`+id tem để dòng lịch sử còn liên kết được với bản ghi; API XIN SỐ thì lúc gọi chưa có bản ghi
//   nào nên để `erp_api` (cùng lý do với `ERP_BARCODE_TEM`).
const TEN_BANG = {
  ERP_BARCODE_TEM: 'erp_api',
  // 2 API mã tem riêng (06/09/2026) — lúc gọi thì tem CHƯA tồn tại nên không gắn được vào bảng `tem`.
  ERP_BARCODE_TEM_17: 'erp_api',
  ERP_BARCODE_TEM_13: 'erp_api',
  ERP_GHI_IN_TEM: 'tem',
  ERP_LAY_ID_PHIEU_GIAO: 'erp_api',
  ERP_GUI_PHIEU_GIAO: 'giao_hang',
  ERP_GUI_PHAN_LOAI_LOI: 'tem',
  // ⚠ Gắn theo LƯỢT SỬA (`sua.id`), KHÔNG theo tem con: khi API mã tem 17 tắt thì nhiều lượt cộng dồn
  //   vào CÙNG 1 tem con — khóa theo tem là lượt thứ hai bị coi như "đã gửi" và mất luôn.
  ERP_GUI_SUA_DAT: 'sua',
  // Gắn theo LƯỢT NHẬN SỬA (`nhan_sua.id`, 26/11/2026) — 1 tem nhận nhiều lượt; khóa chống gửi trùng mỗi lượt.
  ERP_GUI_NHAN_SUA: 'nhan_sua',
  // GN tích tem giao JQ0 (16/12/2026) — gắn `tem`+id tem; nguồn (15/17) nằm ở `gui.Maquet`, lượt tích = dòng sau `tem.tg_tich_giao`.
  ERP_GUI_TICH_GIAO: 'tem',
  // Gắn theo LƯỢT KIỂM (`kcs.id`) — 1 tem có thể kiểm nhiều lượt; khóa chống gửi trùng mỗi lượt.
  ERP_GUI_KIEM_PHAM: 'kcs',
  // Gắn theo LƯỢT OQC (`oqc.id`, 02/10/2026) — 1 tem có thể OQC nhiều lượt/nhiều nguồn; khóa chống gửi trùng.
  ERP_GUI_OQC: 'oqc',
  // Release 1 / kế hoạch lệnh (04/10/2026) — 1 lượt có thể nhiều lệnh (inset) ⇒ `id_ban_ghi` = lệnh ĐẦU,
  //   danh sách mã lệnh nằm ở `ma_tem` (tìm được ở Lịch sử) + chuỗi `gui.DsRelease`.
  ERP_GUI_RELEASE_1: 'lenh_san_xuat',
  // Tem 13 gia công (27/09/2026) — gắn `tem`+id tem: mỗi tem 1 lượt gửi, khóa chống gửi trùng theo tem.
  ERP_GUI_TEM_GIA_CONG: 'tem',
  // Lượt KÉO phần in đã sửa thông tin (GN) — không gắn bản ghi nào; ID kết nối sinh mỗi lượt.
  ERP_DS_SUA_THONG_TIN: 'erp_api',
  // Đọc thông số in của HSKT (13/12/2026) — 1 lượt hỏi nhiều HSKT nên không gắn 1 bản ghi.
  ERP_LAY_DINH_MUC_HSKT: 'erp_api',
  // GN hủy vải — 1 lượt có thể nhiều phần in nên không gắn 1 bản ghi; ID kết nối sinh mỗi lượt (`HV-…`).
  ERP_GUI_DS_HUY_VAI: 'erp_api',
  // Báo ERP hủy chứng từ theo IDMES (14/10/2026) — bản ghi bị hủy thuộc nhiều bảng khác nhau (tem · kcs · sua ·
  //   oqc · giao_hang) nên để `erp_api`; `id_ban_ghi` = id bản ghi bị hủy, kênh nằm ở `gui.Nguon`.
  ERP_GUI_HUY_IDMES: 'erp_api',
  // Hủy kế hoạch lệnh theo IDMES (18/10/2026) — `id_ban_ghi` = lệnh ĐẦU của lượt bị hủy, `ma_tem` = danh sách mã
  //   lệnh của lượt đó, `id_mes` = IDMES bị hủy (khóa "đã hủy rồi" ở `release1Erp.huyKeHoachCu`).
  ERP_GUI_HUY_RELEASE_1: 'lenh_san_xuat',
};

// Cắt bớt phản hồi ERP trước khi lưu — tránh 1 lần lỗi bất thường nhồi cả trang HTML vào audit_log.
const DAI_TOI_DA_PHAN_HOI = 2000;
function gonPhanHoi(v) {
  if (v == null) return null;
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s.length > DAI_TOI_DA_PHAN_HOI ? `${s.slice(0, DAI_TOI_DA_PHAN_HOI)}…(cắt bớt)` : s;
  } catch { return String(v).slice(0, DAI_TOI_DA_PHAN_HOI); }
}

// ⚠⚠ MẤT DÒNG LỊCH SỬ (03/11/2026, ca thật 6 tem — ERP CÓ phiếu mà MES không có dòng nào): câu INSERT hỏng thì bản cũ
//   chỉ in log máy chủ rồi thôi; lúc pool kẹt (`config/db` chờ kết nối tối đa 15 s) là mất luôn. Hệ quả không chỉ là
//   thiếu 1 dòng: không có nút "Gửi lại", Sửa tem báo `CHUA_GUI_ERP`, hủy tem không có IDMES để báo ERP nên ERP giữ
//   phiếu của tem đã hủy. Nay lần đầu hỏng ⇒ thử lại Ở NỀN (không `await`: nhiều chỗ gọi `ghiLog` nằm trong luồng
//   người đang bấm, vd xin mã tem), dòng giữ đúng giờ của lượt gọi. Hết lượt thử ⇒ in NGUYÊN dòng ra log để còn bù tay.
const THU_LAI_MS = [5000, 15000, 30000, 60000, 120000];

// ⚠ 26/11/2026 — HÀNG CHỜ HỦY PHIẾU IN TEM (`utils/erpChoHuy.js`): ghi xong 1 dòng SF0 THÀNH CÔNG mà tem đã bị hủy ở MES
//   (lượt SF0 xong SAU lúc hủy: đang chạy lúc hủy / lỗi rồi được gửi lại) ⇒ báo ERP hủy IDMES đó ngay. Nạp lười (erpChoHuy →
//   erpHuy → erpApiChung → file này). Không bao giờ ném.
//   Chạy NGOÀI bối cảnh "tự gửi lại" (`exit`) — dòng báo hủy không phải lần gửi lại của hàng đợi.
function sauGhiThanhCong(maApi, idBanGhi) {
  if (maApi !== 'ERP_GHI_IN_TEM') return;
  try { boiCanhTuGuiLai.exit(() => require('./erpChoHuy').sauGuiThanhCong(maApi, idBanGhi)); } catch (e) {
    console.error(`[erp-api-log] ✗ Hàng chờ hủy sau lượt ${maApi} ${idBanGhi}: ${e.message}`);
  }
}

// ─── HÀNG ĐỢI TỰ GỬI LẠI (06/11/2026, `jobs/erpTuGuiLai.job.js`) ─────────────────────────────────────────────────
// Job gửi lại bằng CHÍNH hàm "Gửi lại ERP" của từng kênh (`caidatapi/guiLai.js`) — không luồn tham số qua 7 kênh mà bọc
//   lượt gọi trong `chayTuGuiLai({ lan }, fn)`: mọi dòng lịch sử ghi trong lượt đó tự mang `gia_tri_moi.tu_gui_lai =
//   { lan }` (lần gửi thứ mấy của IDMES) ⇒ màn Lịch sử ghi "tự gửi lại". AsyncLocalStorage đi theo mọi `await` bên trong.
const { AsyncLocalStorage } = require('async_hooks');
const boiCanhTuGuiLai = new AsyncLocalStorage();
const chayTuGuiLai = (info, fn) => boiCanhTuGuiLai.run(info, fn);
const SQL_GHI = `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
   VALUES ($1, $2, $3, $4::jsonb, $5, COALESCE($6::timestamptz, CURRENT_TIMESTAMP), $5)`.replace(/\s+/g, ' ');

function thuLaiNen(thamSo, maApi, lan = 0) {
  if (lan >= THU_LAI_MS.length) {
    console.error(`[erp-api-log] ✗ BỎ CUỘC sau ${lan + 1} lần, MẤT dòng lịch sử ${maApi}: ${JSON.stringify(thamSo)}`);
    return;
  }
  const hen = setTimeout(async () => {
    try {
      await query(SQL_GHI, thamSo);
      console.warn(`[erp-api-log] ✓ Đã ghi bù lịch sử ${maApi} (tem/bản ghi ${thamSo[1]}) ở lần thử lại ${lan + 1}`);
      if (thamSo[2] === maApi) sauGhiThanhCong(maApi, thamSo[1]); // dòng thành công (không phải `_LOI`)
    } catch (e) {
      console.error(`[erp-api-log] ✗ Thử lại ${lan + 1} vẫn không ghi được lịch sử ${maApi}: ${e.message}`);
      thuLaiNen(thamSo, maApi, lan + 1);
    }
  }, THU_LAI_MS[lan]);
  if (hen.unref) hen.unref();
}

/**
 * Ghi 1 lượt gọi API ERP.
 * @param {string} maApi      'ERP_BARCODE_TEM' | 'ERP_GHI_IN_TEM'
 * @param {object} o
 *  - thanhCong {boolean}
 *  - idBanGhi  {string}  id gắn vào audit (tem.id với ghi-in-tem; barcode/'-' với lấy mã tem)
 *  - idMes     {number}  ⚠ khóa đối soát MES ↔ ERP — luôn cố gắng điền
 *  - maTem     {string}
 *  - url       {string}  gọi ĐI ĐÂU (bài học 11/08: lỗi chỉ ghi "timeout" nên rất khó tìm)
 *  - soLanThu  {number}  đã thử mấy lần mới xong/mới bỏ
 *  - cacLanLoi {array}   các lần thử hỏng trong lượt (`erpThuLai.ghiLanLoi`)
 *  - thoiGianMs{number}
 *  - gui       {object}  payload gửi lên (null với API chỉ GET)
 *  - nhan      {any}     phản hồi nhận về — LƯU CẢ KHI LỖI (xem `erpGhiInTem.goiMotLan`)
 *  - erpMessage     {string} `message` ERP trả về (cả 2 nhánh)
 *  - erpError       {string} `error` ERP trả về ở nhánh lỗi — câu của SQL Server
 *  - erpReturnValue {number} mã RETURN của stored procedure (0 = OK). ⚠ Router ERP vẫn trả
 *                            `success: true` khi proc trả mã khác 0 ⇒ phải lưu riêng để rà.
 *  - loi       {string}
 *  - actorId   {string}
 */
async function ghiLog(maApi, o = {}) {
  let thamSo = null;
  const luc = new Date().toISOString();
  // Lượt lỗi (đã hết các lần thử của lượt) ⇒ gom báo tài khoản Quản trị (19/11/2026, `utils/erpLoiBaoAdmin.js`).
  if (!o.thanhCong) {
    require('./erpLoiBaoAdmin').ghiNhan({ maApi, maTem: o.maTem, idMes: o.idMes, idBanGhi: o.idBanGhi, loi: o.erpError || o.loi || o.erpMessage, soLanThu: o.soLanThu });
  }
  try {
    thamSo = [
        TEN_BANG[maApi] || 'erp_api',
        String(o.idBanGhi || '-'),
        o.thanhCong ? maApi : `${maApi}_LOI`,
        JSON.stringify({
          id_mes: o.idMes ?? null,
          ma_tem: o.maTem ?? null,
          url: o.url ?? null,
          thanh_cong: !!o.thanhCong,
          so_lan_thu: o.soLanThu ?? null,
          thoi_gian_ms: o.thoiGianMs ?? null,
          gui: o.gui ?? null,
          nhan: gonPhanHoi(o.nhan),
          // ⚠ 3 khóa dưới nâng từ trong `nhan` ra mức trên cùng để màn Lịch sử đọc thẳng — cùng lý
          //   do đã làm với `id_mes`. Khóa vắng mặt ở dòng CŨ ⇒ bên đọc phải chịu được `null`.
          erp_message: o.erpMessage ?? null,
          erp_error: o.erpError ?? null,
          erp_return_value: o.erpReturnValue ?? null,
          loi: o.loi ?? null,
          // Lượt "Sửa & gửi lại" (21/10/2026, `caidatapi/suaGuiLai.js`): { ly_do, tu_dong, doi: {trường: {cu, moi}} }.
          //   Chỉ ghi khi có ⇒ dòng thường giữ nguyên hình dạng.
          ...(o.suaTay ? { sua_tay: o.suaTay } : {}),
          // Các lần thử HỎNG trong lượt (26/10/2026, `utils/erpThuLai.ghiLanLoi`): [{ lan, tg, ms, timeout, loi }].
          //   Dòng thành công có mảng này ⇒ "thành công ở lần thử `so_lan_thu`, các lần trước lỗi".
          ...(o.cacLanLoi && o.cacLanLoi.length ? { cac_lan_loi: o.cacLanLoi } : {}),
          // Lần gửi do hàng đợi tự gửi lại (06/11/2026) — xem `chayTuGuiLai` ở trên.
          ...(boiCanhTuGuiLai.getStore() ? { tu_gui_lai: boiCanhTuGuiLai.getStore() } : {}),
        // jsonb từ chối ký tự NUL (lỗi 22P05, thử lại bao nhiêu cũng hỏng) — phản hồi ERP có NUL thì bỏ ký tự đó.
        }).replace(/(?<!\\)\\u0000/g, ''),
        o.actorId || null,
    ];
    await query(SQL_GHI, [...thamSo, null]);
    if (o.thanhCong) sauGhiThanhCong(maApi, o.idBanGhi);
  } catch (e) {
    console.error(`[erp-api-log] ✗ Không ghi được lịch sử ${maApi}: ${e.message}${thamSo ? ' — sẽ thử lại ở nền' : ''}`);
    if (thamSo) thuLaiNen([...thamSo, luc], maApi);
  }
}

module.exports = { ghiLog, TEN_BANG, THU_LAI_MS, chayTuGuiLai };

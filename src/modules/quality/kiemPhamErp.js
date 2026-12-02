'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI KẾT QUẢ KIỂM KCS (KIỂM PHẨM) SANG ERP — POST /gui-erp-kiem-pham (24/09/2026).
//
// ⚠⚠ CHƯA CÓ HỢP ĐỒNG THAM SỐ RIÊNG của proc bên ERP ⇒ dùng CÙNG 20 trường với `ghi-in-tem` (khuôn
//   sửa đạt `suaDatErp.js`, người dùng từng chốt "tham số giống tem 15"): tái dùng `duLieuGhiInTem`
//   + `taoPayload` + `ghiInTem({ maApi })`. ERP đòi tham số khác thì lỗi của proc sẽ hiện nguyên văn
//   ở Hệ thống › Cài đặt API › Lịch sử ("expects parameter '@pXxx'") — sửa đúng chỗ `taoPayload` dưới.
//   · `BarcodeIn` = mã tem 15 được kiểm · `Barcode17` = tem 17 của lượt giao trước ('' nếu không) · `Soluong` = SL ĐẠT ·
//     `Soluongloi` = SL HƯ · `SOLUONGTHIEU` = SL thiếu.
//
// ⚠ GỬI ĐÚNG 1 LẦN MỖI LƯỢT KIỂM — khóa chống trùng = `kcs.id` (`audit_log ten_bang='kcs'`).
// ⚠ KHÔNG BAO GIỜ NÉM LỖI (bên gọi không `await`) — hỏng chiều đẩy không được chặn việc xác nhận KCS.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../../config/db');
const env = require('../../config/env');
const { ghiInTem, taoPayload, laMaTemErp, ghiChuaCoMaErp } = require('../../utils/erpGhiInTem');
const { ghiLog } = require('../../utils/erpApiLog');
const { ngayCtDaGui } = require('../../utils/erpNgayGio');
const { thuCua } = require('../../utils/erpThuLai');
const { capIdMes } = require('../../utils/idMes');
const { apPhanCongSf0 } = require('../../utils/phanCongSf0');
const prodRepo = require('../production/production.repository');
const { maNgayCaHomNay } = require('./suaDatErp');
// Lazy: quality.repository ← quality.service ← file này (tránh vòng require lúc nạp).
const qaRepo = () => require('./quality.repository');

const MA_API = 'ERP_GUI_KIEM_PHAM';

async function daGuiThanhCong(kcsId) {
  const { rows } = await query(
    `SELECT 1 FROM audit_log WHERE ten_bang = 'kcs' AND id_ban_ghi = $1 AND hanh_dong = $2 LIMIT 1`,
    [String(kcsId), MA_API]
  );
  return rows.length > 0;
}

// Mốc nhập lượt kiểm theo giờ VN, đúng định dạng các trường ngày của `ghi-in-tem` ('YYYY/MM/DD HH24:MI:SS').
//   Không đọc được ⇒ lùi về BÂY GIỜ (giờ VN) — thà có ngày hôm nay còn hơn gửi NULL.
async function mocNhapKcs(kcsId) {
  try {
    const { rows } = await query(
      `SELECT to_char(COALESCE((SELECT created_date FROM kcs WHERE id = $1), now()) AT TIME ZONE 'Asia/Ho_Chi_Minh',
              'YYYY/MM/DD HH24:MI:SS') AS moc`, [kcsId]);
    return rows[0] ? rows[0].moc : null;
  } catch { return null; }
}

/**
 * Gửi 1 lượt kiểm. Trả { ok, bo_qua?, ly_do?, error? }.
 * @param {string} kcsId
 * @param {string} temId  tem 15 được kiểm
 * @param {{dat:number, hu:number, thieu:number}} sl
 */
// `opts.guiLai` (nút "Gửi lại ERP" ở Cài đặt API › Lịch sử, 26/09/2026): bỏ qua chặn "đã gửi thành công"
//   và DÙNG LẠI `opts.idMes` cũ ⇒ proc `MES_spr_MES2Sh6` xóa phiếu SH6 cùng `Soctcu` rồi tạo lại (không đẻ phiếu trùng).
// `opts.ngayCt` / `opts.ngayCa`: Ngày CT + mã ngày ca của lần gửi trước. Gửi lại mà dòng cũ không có Ngày CT ⇒ ngày của lượt kiểm.
// ⚠⚠ LƯỢT KCS GIAO TRƯỚC (đã tách tem 17: kiểm một phần / chốt sau giao trước — mig 122) — 1 phiếu Sh6, KHÔNG gọi SK6.
//   25/11/2026 (người dùng gửi proc Sh6 mới có `@pBarcode17`: "truyền tem 17 nếu có giao trước, còn không thì để trống"):
//   `BarcodeIn` = TEM 15 được kiểm (như mọi lượt — proc lấy 10 số sau làm nhãn 16) · `Barcode17` = mã TEM 17 của lượt
//   giao trước, lượt không tách ⇒ ''. Thân phiếu dựng từ tem 15 (ngày ca, giờ SX, chuyền, tổ, đợt, phân công SF0);
//   SL = đạt / hư / thiếu của lượt. Tem 17 đã hủy (OQC trả về) ⇒ `Barcode17` ''. (19/11–25/11 `BarcodeIn` mang tem 17
//   vì proc chưa có tham số riêng — ĐÃ BỎ; gửi lại cùng IDMES ⇒ proc ghi đè phiếu theo thân mới.)
async function guiKiemPham(kcsId, temId, { dat = 0, hu = 0, thieu = 0 } = {}, actorId = null, opts = {}) {
  if (!kcsId || !temId) return { ok: false, bo_qua: true, ly_do: 'THIEU_DU_LIEU' };
  if (!opts.guiLai && await daGuiThanhCong(kcsId)) return { ok: true, bo_qua: true, ly_do: 'DA_GUI' };

  const moc = await mocNhapKcs(kcsId);
  const ngayCt = opts.guiLai ? (opts.ngayCt || ngayCtDaGui(moc)) : null;
  const [r] = await prodRepo.duLieuGhiInTem([{ temId, dotVaiId: null }], ngayCt);
  if (!r) return { ok: false, bo_qua: true, ly_do: 'KHONG_DU_LIEU' };
  // Chờ có mã tem ERP cấp mới gửi (30/09/2026 — ca thật 26/09 gửi `TEM00001`).
  if (!laMaTemErp(r.ma_tem)) return ghiChuaCoMaErp(MA_API, { idBanGhi: kcsId, maTem: r.ma_tem, actorId });
  const t17 = await qaRepo().temConSongCuaLuotKcs(kcsId);
  if (t17 && !laMaTemErp(t17.ma_tem)) return ghiChuaCoMaErp(MA_API, { idBanGhi: kcsId, maTem: t17.ma_tem, actorId });

  // ⚠ Cấp IDMES SAU mọi guard — mỗi lần cấp là tiêu 1 số của dãy dùng chung.
  // ⚠⚠ 11/10/2026 — tem ĐÃ có lượt KCS bị hủy (OQC trả về KCS / Hủy xác nhận KCS) từng gửi ERP ⇒ lượt kiểm LẠI
  //   này dùng LẠI IDMES của lượt đã hủy đó: proc `MES_spr_MES2Sh6` xóa phiếu SH6 cùng `Soctcu` rồi tạo lại
  //   ⇒ ERP chỉ còn 1 phiếu cho lô hàng (trước đây mỗi lần kiểm lại đẻ thêm 1 phiếu — tem "đúp" bên ERP).
  let idMes = opts.idMes != null ? opts.idMes : null;
  let dungLaiIdMes = false;
  if (idMes == null) {
    try { idMes = await qaRepo().idMesKcsDaHuy(temId, kcsId); } catch { idMes = null; }
    dungLaiIdMes = idMes != null;
  }
  if (idMes == null) idMes = await capIdMes('gui-erp-kiem-pham');
  if (idMes == null) return { ok: false, error: 'Không cấp được IDMES' };

  const payload = taoPayload(r, { idMes, soLuong: Number(dat) || 0, soLuongHuy: Number(hu) || 0, soLuongThieu: Number(thieu) || 0 });
  // ⚠⚠ 23/11/2026 ~07:10 ERP ALTER `MES_spr_MES2Sh6` thêm `@pBarcode17 nvarchar(20)` (KHÔNG mặc định ⇒ router không truyền là
  //   MỌI lượt Sh6 lỗi 500 "expects parameter '@pBarcode17'"). `BarcodeIn` GIỮ tem 15 (`taoPayload`); `Barcode17` = tem 17 của
  //   lượt giao trước, không có ⇒ ''. Router ERP `/gui-erp-kiem-pham` phải truyền khóa này (`docs/erp-router/gui-erp-kiem-pham.js`).
  payload.Barcode17 = t17 ? t17.ma_tem : '';
  // ⚠⚠ NGƯỜI KIỂM ⇒ `dsthoin` (09/11/2026, người dùng: "gửi dữ liệu Sh6 phải là của tên người này"): người nhập ở chỗ
  //   xác nhận KCS / modal In tem (`NGUOI_KIEM_KCS` của lượt) thay cho danh sách thợ in của phiếu sản xuất. Chọn tài khoản
  //   ⇒ gửi thẳng mã số nhân viên; tên gõ tay ⇒ `chuanHoa` tra họ tên → mã như thợ in (không ra ⇒ tên gọi).
  //   Chuyền trưởng / ca trưởng vẫn của phiếu sản xuất. Lượt cũ chưa có người kiểm ⇒ giữ thợ in như trước.
  // ⚠⚠ 19/11/2026 (người dùng chốt: "Sh6 phải lấy lại ca trưởng, chuyền trưởng, thợ in của tem in SF0") — THAY luật
  //   người kiểm ở trên: 3 trường người = đúng lần gửi SF0 mới nhất của tem (`utils/phanCongSf0`). Phiếu sản xuất đã sang
  //   ca khác thì phân công hiện tại của phiếu là người của ca khác. Tem không có SF0 ⇒ giữ luật cũ (người kiểm).
  let theoSf0 = false;
  try { theoSf0 = await apPhanCongSf0(payload, temId); } catch (e) {
    console.error(`[gui-kiem-pham] ⚠ Không đọc được phân công SF0 (tem ${temId}): ${e.message}`);
  }
  if (!theoSf0) {
    try {
      const nk = await qaRepo().nguoiKiemCuaLuot(kcsId);
      if (nk) payload.dsthoin = nk.ma_nv || nk.nguoi_kiem;
    } catch (e) {
      console.error(`[gui-kiem-pham] ⚠ Không đọc được người kiểm (lượt ${kcsId}) — gửi thợ in của phiếu: ${e.message}`);
    }
  }
  // Cùng bài học `@pNgayca` của sửa đạt (23/09/2026): tem thiếu mã ngày ca ⇒ gửi lại giữ mã lần trước, lần đầu lấy NGÀY HÔM NAY.
  if (!payload.Ngayca) payload.Ngayca = opts.ngayCa || await maNgayCaHomNay(r.loai_chuyen);
  // Trường NGÀY GIỜ thiếu ⇒ lấy MỐC NHẬP KCS (người dùng chốt 26/09/2026: "ngày thì để hôm nay, có dữ
  //   liệu lúc nhập"). Proc dùng `@pDengio` làm Ngày/Giờ của phiếu chuyển giao SH6 ⇒ NULL là phiếu mất ngày.
  //   Tem có nhập giờ SX (Từ giờ/Đến giờ) thì GIỮ nguyên; `Ngayct` lần đầu = hôm nay, gửi lại giữ ngày cũ (ở trên).
  if (!payload.Tugio) payload.Tugio = moc;
  if (!payload.Dengio) payload.Dengio = moc;
  if (!payload.Ngayct) payload.Ngayct = moc ? moc.slice(0, 10) : null;

  const kq = await ghiInTem(payload, { maApi: MA_API });
  if (kq.bo_qua) return { ok: false, bo_qua: true, ly_do: 'API_DANG_TAT' };

  const p = kq.data && typeof kq.data === 'object' ? kq.data : null;
  await ghiLog(MA_API, {
    thanhCong: kq.ok,
    idBanGhi: kcsId,
    idMes,
    maTem: payload.BarcodeIn,
    url: env.erp.guiKiemPhamUrl,
    gui: kq.body,
    nhan: kq.data,
    erpMessage: p ? (p.message ?? null) : null,
    erpError: p ? (p.error ?? null) : null,
    erpReturnValue: p && p.returnValue != null ? p.returnValue : null,
    loi: kq.error || null,
    ...thuCua(kq),
    actorId,
  });
  return kq.ok ? { ok: true, id_mes: idMes, dung_lai_id_mes: dungLaiIdMes } : { ok: false, error: kq.error };
}

// Lượt KCS còn hiệu lực nhưng vừa bị OQC trả bớt hàng về (số đạt/hư đã đổi) ⇒ gửi lại ERP số MỚI với IDMES
// của lần gửi thành công trước đó. Chưa từng gửi thành công ⇒ thôi (nút "Gửi lại ERP" ở Cài đặt API đọc số
// hiện tại của lượt nên vẫn ra số đúng). Không ném lỗi.
function guiLaiSauDieuChinhNgam(k, temId, actorId) {
  guiLaiTheoLuotNgam(k.id, actorId, 'OQC trả về');
}

// Đổi NGƯỜI KIỂM sau khi Sh6 đã gửi thành công (modal In tem ở sidebar Đã hoàn thành, 09/11/2026) ⇒ gửi lại phiếu cùng
//   IDMES + Ngày CT / ngày ca lần trước với số hiện tại của lượt. Lượt đã hủy xác nhận / chưa từng gửi được ⇒ thôi. Không ném lỗi.
function guiLaiNguoiKiemNgam(kcsId, actorId) {
  guiLaiTheoLuotNgam(kcsId, actorId, 'đổi người kiểm');
}

// ĐƯỜNG CHUNG gửi lại Sh6 của 1 lượt KCS khi dữ liệu MES vừa đổi — đọc SỐ HIỆN TẠI của lượt (đã trừ OQC trả về), cùng IDMES +
//   Ngày CT / ngày ca của lần gửi thành công trước. ⚠ 23/11/2026: chưa có lần thành công nào có thể là lượt gửi ĐẦU còn đang chạy
//   (ERP chậm / deadlock, thử lại tới ~1,5 phút) và sẽ mang số CŨ ⇒ hẹn dò lại 30 s · 2′ · 5′ (gương `production.henGuiLaiSf0SauIn`).
//   Chỉ có dòng lỗi ⇒ hàng đợi tự gửi lại lo (`caidatapi/guiLai` đọc số hiện tại của lượt). Thiếu `thieu` trên lượt ⇒ suy từ chênh lệch.
const CHO_DO_MS = [30000, 120000, 300000];
async function coDongLoi(kcsId) {
  const { rows } = await query(
    "SELECT 1 FROM audit_log WHERE ten_bang = 'kcs' AND id_ban_ghi = $1 AND hanh_dong = $2 LIMIT 1", [String(kcsId), `${MA_API}_LOI`]);
  return rows.length > 0;
}
// Bản CÓ CHỜ (script `chuyenTraVeKcsSangPll`, 02/12/2026): gửi lại Sh6 số hiện tại của lượt cùng IDMES lần thành công trước;
//   chưa từng thành công ⇒ gửi như lượt mới. Trả kết quả `guiKiemPham` (hoặc { ok:false, bo_qua } khi lượt hủy / không còn).
async function guiLaiTheoLuot(kcsId, actorId) {
  const k = await qaRepo().getCancelKcsRow(kcsId);
  if (!k || k.da_huy) return { ok: false, bo_qua: true, ly_do: 'LUOT_HUY' };
  const sl = { dat: k.so_luong_dat, hu: k.so_luong_loi, thieu: Math.max(0, -(Number(k.so_luong_chenh_lech) || 0)) };
  const cu = await qaRepo().lanGuiKcsGanNhat(kcsId);
  if (!cu) return guiKiemPham(k.id, k.tem_id, sl, actorId);
  return guiKiemPham(k.id, k.tem_id, sl, actorId,
    { guiLai: true, idMes: cu.idMes, ngayCt: ngayCtDaGui(cu.ngayCt), ngayCa: cu.ngayCa });
}

function guiLaiTheoLuotNgam(kcsId, actorId, viec, lan = -1) {
  const chay = async () => {
    const cu = await qaRepo().lanGuiKcsGanNhat(kcsId);
    if (!cu) {
      if (lan + 1 < CHO_DO_MS.length && !(await coDongLoi(kcsId))) guiLaiTheoLuotNgam(kcsId, actorId, viec, lan + 1);
      return;
    }
    const k = await qaRepo().getCancelKcsRow(kcsId);
    if (!k || k.da_huy) return;
    await guiKiemPham(k.id, k.tem_id,
      { dat: k.so_luong_dat, hu: k.so_luong_loi, thieu: Math.max(0, -(Number(k.so_luong_chenh_lech) || 0)) },
      actorId, { guiLai: true, idMes: cu.idMes, ngayCt: ngayCtDaGui(cu.ngayCt), ngayCa: cu.ngayCa });
  };
  const boc = () => chay().catch((e) => {
    console.error(`[gui-kiem-pham] ✗ Gửi lại sau khi ${viec} lỗi (lượt kiểm ${kcsId}): ${e.message}`);
  });
  if (lan < 0) boc(); else setTimeout(boc, CHO_DO_MS[lan]);
}

// Mở lại lượt đã hủy xác nhận KCS (25/11/2026, `quality.service moLaiKcs`) ⇒ gửi lại Sh6 CÙNG IDMES + Ngày CT lần gửi thành
//   công trước (phiếu ERP đã bị báo hủy — proc tạo lại theo `Soctcu`). Không ném lỗi.
function guiLaiSauMoLaiNgam(kcsId, actorId) {
  guiLaiTheoLuotNgam(kcsId, actorId, 'mở lại xác nhận KCS');
}

function guiNgam(kcsId, temId, sl, actorId) {
  guiKiemPham(kcsId, temId, sl, actorId).catch((e) => {
    console.error(`[gui-kiem-pham] ✗ Lỗi ngoài dự kiến (lượt kiểm ${kcsId}): ${e.message}`);
  });
}

module.exports = { guiKiemPham, guiNgam, guiLaiSauDieuChinhNgam, guiLaiNguoiKiemNgam, guiLaiSauMoLaiNgam, guiLaiTheoLuot, daGuiThanhCong, MA_API };

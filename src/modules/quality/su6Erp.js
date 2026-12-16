'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI PHÂN LOẠI LỖI SANG ERP (SU6) = HỦY PHIẾU CŨ RỒI GỬI PHIẾU MỚI (16/12/2026).
//   Ca thật 16/12: tem 162608090743 lưu lại phân loại lỗi ⇒ MES gửi lại CÙNG IDMes 612080900 ⇒ ERP ra x2. Proc
//   `MES_spr_MES2SU6` KHÔNG xóa phiếu cùng IDMes như đã tưởng (luật 23/11 "dùng lại IDMES") mà chèn thêm.
//   Người dùng chốt: lưu lại phân loại lỗi ⇒ HỦY lần trước rồi lưu lần mới.
// LUẬT (mọi đường gửi SU6 đi qua `guiThayPhieuCu`: lưu / mở lại phân loại lỗi · nút "Gửi lại" + hàng đợi tự gửi lại ·
//   "Sửa & gửi"):
//   1. Báo ERP hủy (`erpHuy.guiHuyIdMes`, proc `MES2SF0_Huy`) MỌI IDMES SU6 đã dùng của tem (lượt thành công lẫn lỗi —
//      lượt timeout có thể đã vào ERP) mà CHƯA có lần báo hủy thành công SAU lần gửi cuối của số đó. Tuần tự.
//   2. Hủy hết được ⇒ gửi phiếu mới với IDMES MỚI (không bao giờ dùng lại số đã hủy).
//   3. Một số hủy không được (ERP lỗi / API hủy đang tắt) ⇒ KHÔNG gửi phiếu mới (gửi là x2), ghi 1 dòng
//      `ERP_GUI_PHAN_LOAI_LOI_LOI` cho IDMES mới (`so_lan_thu` 0, lý do) ⇒ hàng đợi tự gửi lại / nút "Gửi lại" lo tiếp
//      (lần sau hủy luôn số này — vô hại khi ERP chưa có, và chặn hàng đợi gửi lại số đó).
// ─────────────────────────────────────────────────────────────────────────────

const env = require('../../config/env');
const { query } = require('../../config/db');
const { capIdMes } = require('../../utils/idMes');
const { tenDangNhap } = require('../../utils/erpApiChung');
const { ghiLog } = require('../../utils/erpApiLog');
const { apiBat } = require('../../utils/caiDatApi');
const erpHuy = require('../../utils/erpHuy');

const MA_API = 'ERP_GUI_PHAN_LOAI_LOI';
const LY_DO_HUY = 'Lưu lại phân loại'; // ≤ 20 ký tự (`@pLydohuy`)

// IDMES SU6 của tem cần báo hủy trước khi gửi phiếu mới (cũ → mới).
async function idMesCanHuy(temId) {
  const { rows } = await query(
    `WITH s AS (SELECT a.gia_tri_moi->>'id_mes' AS idm, max(a.thoi_gian) AS tg FROM audit_log a
                 WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = $1 AND a.hanh_dong IN ('ERP_GUI_PHAN_LOAI_LOI', 'ERP_GUI_PHAN_LOAI_LOI_LOI')
                   AND a.gia_tri_moi->>'id_mes' ~ '^[0-9]{6,10}$' GROUP BY 1)
     SELECT s.idm FROM s WHERE NOT EXISTS (SELECT 1 FROM audit_log h WHERE h.ten_bang = 'erp_api' AND h.id_ban_ghi = $1
       AND h.hanh_dong = 'ERP_GUI_HUY_IDMES' AND h.gia_tri_moi->'gui'->>'IDMES' = s.idm AND h.thoi_gian >= s.tg)
     ORDER BY s.tg`.replace(/\s+/g, ' '), [String(temId)]);
  return rows.map((r) => Number(r.idm)).filter(erpHuy.laIdMes);
}

/**
 * Hủy các phiếu SU6 cũ của tem rồi gửi phiếu mới. KHÔNG ném lỗi.
 * @param {string} temId
 * @param {object} than   thân SU6 KHÔNG kèm IDMes: { Ngayct, nhanvien, Maquet, DsMaloi } (để ghi dòng lỗi khi chưa gửi)
 * @param {(idMes:number) => Promise<object>} gui  gọi API SU6 với IDMES mới — trả kết quả `goiErp`
 * @returns { ok, bo_qua?, error?, id_mes?, da_huy: number[] }
 */
// Xích theo tem trong RAM (PM2 1 tiến trình): 2 lượt gửi cùng tem (lưu 2 lần liền / hàng đợi trùng nút Gửi lại) chạy chồng
//   thì cả hai cùng thấy "chưa có phiếu mới" ⇒ cùng gửi ⇒ x2. Lượt sau chờ lượt trước xong mới đọc danh sách cần hủy.
const xich = new Map();
function guiThayPhieuCu(temId, than, gui, opts = {}) {
  const k = String(temId);
  const truoc = xich.get(k) || Promise.resolve();
  const lan = truoc.catch(() => {}).then(() => guiThayPhieuCuMotLan(temId, than, gui, opts));
  xich.set(k, lan);
  const don = () => { if (xich.get(k) === lan) xich.delete(k); };
  lan.then(don, don);
  return lan;
}

async function guiThayPhieuCuMotLan(temId, than, gui, { actorId = null, maHien = null } = {}) {
  if (!(await apiBat(MA_API))) return { ok: false, bo_qua: true, da_huy: [] };
  const cu = await idMesCanHuy(temId);
  const idMes = await capIdMes('gui-erp-phan-loai-loi');
  if (idMes == null) return { ok: false, error: 'Không cấp được IDMES', da_huy: [] };
  const daHuy = [];
  let loiHuy = null;
  if (cu.length) {
    const NguoiHuy = await tenDangNhap(actorId);
    for (const IDMES of cu) {
      // eslint-disable-next-line no-await-in-loop
      const r = await erpHuy.guiHuyIdMes({ IDMES, NgayHuy: new Date(), NguoiHuy, Lydohuy: LY_DO_HUY, Nguon: 'PHAN_LOAI_LOI' },
        { idBanGhi: temId, maHien, actorId });
      if (!r.ok) { loiHuy = `${r.bo_qua ? 'API báo hủy IDMES đang TẮT' : r.error || 'lỗi'} (IDMES ${IDMES})`; break; }
      daHuy.push(IDMES);
    }
  }
  if (loiHuy) {
    const loi = `Chưa hủy được phiếu phân loại lỗi cũ trên ERP — chưa gửi phiếu mới để không bị x2: ${loiHuy}`;
    console.error(`[gui-erp-phan-loai-loi] ✗ Tem ${maHien || temId}: ${loi}`);
    await ghiLog(MA_API, {
      thanhCong: false, idBanGhi: temId, idMes, maTem: maHien, url: env.erp.guiPhanLoaiLoiUrl, soLanThu: 0, thoiGianMs: 0,
      gui: { IDMes: String(idMes), ...than }, loi, actorId,
    });
    return { ok: false, error: loi, id_mes: idMes, da_huy: daHuy };
  }
  const kq = await gui(idMes);
  return { ...kq, id_mes: idMes, da_huy: daHuy };
}

module.exports = { guiThayPhieuCu, idMesCanHuy, MA_API };

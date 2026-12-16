'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI GN TÍCH TEM GIAO SANG ERP — proc `MES_spr_MES2JQ0` (16/12/2026, người dùng: "câu để gửi ERP ở chỗ tích tem để vào tem
//   chờ giao"). Router ERP `/gui-erp-tich-giao` (soạn sẵn: `docs/erp-router/gui-erp-tich-giao.js`).
//
// LUẬT (người dùng chốt 16/12/2026 — "theo nguồn"):
//   · 1 LƯỢT TÍCH của 1 tem ⇒ 1 lần gọi cho MỖI NGUỒN còn giao của tem: KCS (hàng đạt KCS) và SỬA (hàng sửa đạt) — y hệt
//     cách phiếu giao tách dòng (`utils/dongTemGiao` FE · `erpApiChung.dsTemGiao` BE).
//   · Maquet   = mã tem ĐÚNG NHÃN: nguồn KCS `15…`, nguồn Sửa `17…`, tem mã riêng (13 gia công · tem con 17) GIỮ NGUYÊN (`maTemNhan`).
//   · soluong  = SL CÒN GIAO của nguồn đó lúc tích (sổ cái `sl_oqc_dat − sl_da_giao`, tách KCS / Sửa như `listTemGiao`).
//   · Ngayct   = GIỜ TÍCH (`tem.tg_tich_giao`) — "Gửi lại" ngày sau vẫn đúng ngày tích.
//   · nhanvien = MSNV (tên đăng nhập) NGƯỜI TÍCH (`tem.nguoi_tich_giao_id`).
//   · Chống gửi trùng: (tem, Maquet) đã có dòng gửi THÀNH CÔNG sau mốc tích hiện tại ⇒ bỏ qua.
//   · BỎ TÍCH ⇒ báo ERP hủy mọi IDMES JQ0 đã gửi thành công của lượt tích đó (`erpHuy` kênh TICH_GIAO, từ mốc tích cũ).
//     Tích lại ⇒ lượt mới, IDMES mới.
//   · "Gửi lại" (Cài đặt API › Lịch sử + hàng đợi tự gửi lại) giữ IDMES cũ (khuôn chung các kênh) — chỉ khi tem VẪN đang tích
//     và dòng lịch sử thuộc lượt tích hiện tại; tem đã bỏ tích / tích lại ⇒ 409 (hàng đợi đánh dấu bỏ qua).
// ⚠ KHÔNG BAO GIỜ NÉM LỖI ở nhánh ngầm (`guiNgam` / `huyNgam`) — việc tích ở MES đã xong, ERP chỉ là bên nhận tin.
// ─────────────────────────────────────────────────────────────────────────────

const env = require('../../config/env');
const { query } = require('../../config/db');
const erp = require('../../utils/erpApiChung');
const erpHuy = require('../../utils/erpHuy');
const { ghiLog } = require('../../utils/erpApiLog');
const { capIdMes } = require('../../utils/idMes');
const { apiBat } = require('../../utils/caiDatApi');
const { laMaTemErp, ghiChuaCoMaErp } = require('../../utils/erpGhiInTem');
const { maTemNhan } = require('../../utils/temPrefix');
const { laTemSuaSql } = require('../../utils/temCon');

const MA_API = 'ERP_GUI_TICH_GIAO';
const LY_DO_HUY = 'Bỏ tích tem giao'; // ≤ 20 ký tự (`@pLydohuy`)

// Tem + SL còn giao tách nguồn (cùng biểu thức `delivery.repository.listTemGiao`).
async function docTem(temId) {
  const { rows } = await query(
    `SELECT t.id, t.ma_tem, t.trang_thai, t.da_tich_giao, t.tg_tich_giao, t.nguoi_tich_giao_id, ${laTemSuaSql('t')} AS la_tem_sua,
            GREATEST(0, (COALESCE(t.sl_oqc_dat,0)-COALESCE(t.sl_oqc_dat_sua,0)) - (COALESCE(t.sl_da_giao,0)-COALESCE(t.sl_da_giao_sua,0))) AS con_kcs,
            GREATEST(0, COALESCE(t.sl_oqc_dat_sua,0) - COALESCE(t.sl_da_giao_sua,0)) AS con_sua
       FROM tem t WHERE t.id = $1`.replace(/\s+/g, ' '), [String(temId)]);
  return rows[0] || null;
}

const maquetCua = (t, nguon) => maTemNhan(t.ma_tem, nguon === 'SUA' ? 17 : 15, null, t.la_tem_sua);
// Nguồn của 1 dòng lịch sử theo `gui.Maquet` (tiền tố 17 = Sửa; tem con 17 vốn đi nguồn KCS ⇒ so đúng mã của từng nguồn).
const nguonTheoMaquet = (t, maquet) => {
  const m = String(maquet || '').trim();
  if (m && m === maquetCua(t, 'SUA') && m !== maquetCua(t, 'KCS')) return 'SUA';
  return 'KCS';
};

async function daGuiTrongLuot(temId, maquet, tgTich) {
  const { rows } = await query(
    `SELECT 1 FROM audit_log WHERE ten_bang = 'tem' AND id_ban_ghi = $1 AND hanh_dong = $2
        AND gia_tri_moi->'gui'->>'Maquet' = $3 AND thoi_gian >= $4 LIMIT 1`.replace(/\s+/g, ' '),
    [String(temId), MA_API, String(maquet), tgTich]);
  return rows.length > 0;
}

/**
 * Gửi 1 nguồn của 1 tem đang tích. Trả { ok, bo_qua?, ly_do?, error?, id_mes? }.
 * `opts` = { guiLai, idMes, soLuong } — "Gửi lại": bỏ chặn "đã gửi" + dùng lại IDMES cũ + SL đã gửi lần trước.
 */
async function guiMotNguon(temId, nguon, actorId, opts = {}) {
  const t = await docTem(temId);
  if (!t) return { ok: false, bo_qua: true, ly_do: 'NOT_FOUND' };
  if (t.trang_thai === 'HUY') return { ok: false, bo_qua: true, ly_do: 'TEM_HUY' };
  if (!t.da_tich_giao || !t.tg_tich_giao) return { ok: false, bo_qua: true, ly_do: 'CHUA_TICH' };
  // Gửi lại ⇒ giữ SL đã gửi lần trước (SL lúc tích), không lấy SL còn giao hiện tại (có thể đã giao bớt).
  // `opts.slTich` (script gửi bù `guiBuJq0.js`) = SL lúc tích dựng lại (tem đã giao sau khi tích ⇒ còn giao hiện tại = 0).
  const slCu = Number(opts.soLuong);
  const slTich = Number(opts.slTich);
  const sl = opts.guiLai && slCu > 0 ? slCu
    : slTich > 0 ? slTich : Number(nguon === 'SUA' ? t.con_sua : t.con_kcs) || 0;
  if (!(sl > 0)) return { ok: false, bo_qua: true, ly_do: 'KHONG_SO_LUONG' };
  const maquet = maquetCua(t, nguon);
  if (!opts.guiLai && await daGuiTrongLuot(temId, maquet, t.tg_tich_giao)) return { ok: true, bo_qua: true, ly_do: 'DA_GUI' };
  if (!laMaTemErp(maquet)) return ghiChuaCoMaErp(MA_API, { idBanGhi: temId, maTem: maquet, actorId });

  // ⚠ Cấp IDMES SAU mọi guard (mỗi lần cấp tiêu 1 số của dãy dùng chung) — API tắt thì đừng tiêu số.
  if (!opts.guiLai && !(await apiBat(MA_API))) return { ok: false, bo_qua: true, ly_do: 'API_DANG_TAT' };
  const idMes = opts.idMes != null ? opts.idMes : await capIdMes('gui-erp-tich-giao');
  if (idMes == null) {
    await ghiLog(MA_API, {
      thanhCong: false, idBanGhi: temId, idMes: null, maTem: maquet, url: env.erp.guiTichGiaoUrl, soLanThu: 0, thoiGianMs: 0,
      gui: { Maquet: maquet, soluong: sl }, loi: 'Không cấp được IDMES', actorId,
    });
    return { ok: false, error: 'Không cấp được IDMES' };
  }
  const kq = await erp.guiTichGiao({
    IDMes: String(idMes),
    Ngayct: t.tg_tich_giao,
    nhanvien: await erp.tenDangNhap(t.nguoi_tich_giao_id || actorId),
    Maquet: maquet,
    soluong: sl,
  }, { temId, actorId });
  if (kq.bo_qua) return { ok: false, bo_qua: true, ly_do: 'API_DANG_TAT' };
  return kq.ok ? { ok: true, id_mes: idMes } : { ok: false, error: kq.error, id_mes: idMes };
}

// Mọi nguồn còn giao của 1 tem (KCS trước, Sửa sau).
async function guiTem(temId, actorId) {
  const kq = [];
  for (const nguon of ['KCS', 'SUA']) {
    // eslint-disable-next-line no-await-in-loop
    kq.push({ nguon, ...(await guiMotNguon(temId, nguon, actorId)) });
  }
  return kq;
}

// Bắn NGẦM sau khi tích — TUẦN TỰ từng tem (router ERP xếp hàng theo URL), không bao giờ ném.
function guiNgam(temIds = [], actorId = null) {
  const ids = (Array.isArray(temIds) ? temIds : [temIds]).filter(Boolean);
  if (!ids.length) return;
  (async () => {
    for (const id of ids) {
      try {
        await guiTem(id, actorId); // eslint-disable-line no-await-in-loop
      } catch (e) {
        console.error(`[gui-erp-tich-giao] ✗ Lỗi ngoài dự kiến (tem ${id}): ${e.message}`);
      }
    }
  })();
}

// Bỏ tích ⇒ báo ERP hủy IDMES JQ0 của lượt tích vừa bỏ (chỉ lượt gửi SAU mốc tích cũ `tgTichCu`). Ngầm, không ném.
// `tems` = [{ id, ma_tem, tg_tich_cu }] (`delivery.repository.boTichTem` RETURNING).
function huyNgam(tems = [], actorId = null) {
  const ds = (tems || []).filter((t) => t && t.id);
  if (!ds.length) return;
  (async () => {
    for (const t of ds) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await erpHuy.baoHuy('TICH_GIAO', t.id, { lyDo: LY_DO_HUY, actorId, maHien: t.ma_tem, tu: t.tg_tich_cu || null });
      } catch (e) {
        console.error(`[gui-erp-tich-giao] ✗ Không báo hủy được (tem ${t.ma_tem || t.id}): ${e.message}`);
      }
    }
  })();
}

/**
 * "Gửi lại" 1 dòng lịch sử (`caidatapi/guiLai`). Trả kết quả `guiMotNguon`; `ly_do` LUOT_CU khi dòng thuộc lượt tích trước.
 * @param {string} temId  `id_ban_ghi` của dòng
 * @param {object} d      { gui, thoi_gian, id_mes }
 */
async function guiLaiDong(temId, d, actorId) {
  const t = await docTem(temId);
  if (!t) return { ok: false, bo_qua: true, ly_do: 'NOT_FOUND' };
  if (t.trang_thai === 'HUY') return { ok: false, bo_qua: true, ly_do: 'TEM_HUY' };
  if (!t.da_tich_giao || !t.tg_tich_giao) return { ok: false, bo_qua: true, ly_do: 'CHUA_TICH' };
  if (d.thoi_gian && new Date(d.thoi_gian) < new Date(t.tg_tich_giao)) return { ok: false, bo_qua: true, ly_do: 'LUOT_CU' };
  const nguon = nguonTheoMaquet(t, d.gui && d.gui.Maquet);
  return guiMotNguon(temId, nguon, actorId, { guiLai: true, idMes: d.id_mes, soLuong: d.gui && d.gui.soluong });
}

module.exports = { MA_API, guiMotNguon, guiTem, guiNgam, huyNgam, guiLaiDong };

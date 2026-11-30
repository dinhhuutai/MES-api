'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI SỬA ĐẠT (TEM 17) SANG ERP — proc `MES_spr_MES2SK6` (21/09/2026).
//
// ⚠⚠ Proc RIÊNG, KHÔNG phải `ghi-in-tem`: tem 17 không in thêm mét vải nào, gửi qua `ghi-in-tem` là
//   ERP cộng vào SẢN LƯỢNG IN ⇒ đếm đôi (lý do tem 17 từng bị cấm gửi — §B #13 phiên 04–06/09).
//   Tham số giống hệt `ghi-in-tem` (người dùng chốt) ⇒ tái dùng `duLieuGhiInTem` + `taoPayload` +
//   `ghiInTem({ maApi })`, KHÔNG chép luồng.
//
// ⚠⚠ GỬI ĐÚNG 1 LẦN MỖI LƯỢT SỬA (người dùng chốt): khóa chống trùng = `sua.id` (id_ban_ghi của
//   `audit_log`, `ten_bang='sua'`). KHÔNG khóa theo tem con — API mã tem 17 tắt thì nhiều lượt cộng
//   dồn vào CÙNG 1 tem con, khóa theo tem là mất lượt thứ hai. In lại tem 17 KHÔNG gọi hàm này.
//   `Soluong` = SL SỬA ĐẠT CỦA LƯỢT · `Soluongloi` = SL SỬA HỦY CỦA LƯỢT (không lấy `sl_kcs_dat` của
//   tem con — ở chế độ cộng dồn đó là tổng mọi lượt).
//
// ⚠ KHÔNG BAO GIỜ NÉM LỖI khi chạy ngầm (bên gọi không `await`); `tuDong=false` (nút "Gửi lại ERP")
//   thì trả kết quả cho người bấm.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../../config/db');
const env = require('../../config/env');
const { ghiInTem, taoPayload, laMaTemErp, ghiChuaCoMaErp } = require('../../utils/erpGhiInTem');
const { ghiLog } = require('../../utils/erpApiLog');
const { thuCua } = require('../../utils/erpThuLai');
const { capIdMes } = require('../../utils/idMes');
const { apPhanCongSf0 } = require('../../utils/phanCongSf0');
const prodRepo = require('../production/production.repository');
const repo = require('./quality.repository');
const { maNgayCa, loaiCaChiTiet, caDangChay, khoaTuanIso } = require('../../utils/ca');
const { temCode, laMaErp } = require('../../utils/temPrefix');

const MA_API = 'ERP_GUI_SUA_DAT';

// ⚠⚠ `@pNgayca` BẮT BUỘC ở proc `MES_spr_MES2SK6` (ca thật 23/09/2026: gửi `Ngayca: ""` ⇒ HTTP 500
//   "expects parameter '@pNgayca', which was not supplied"). Tem 17 không do ai đứng chuyền nên KHÔNG
//   có mã ngày ca ⇒ người dùng chốt 24/09: **lấy NGÀY HÔM NAY**. Gửi đúng định dạng mã ngày ca mà tem
//   15 đang gửi (`YYMMDD` + mã ca, vd `260924C1`) — suy từ giờ hiện tại & loại ca của tuần ISO, y
//   như gợi ý "Ngày ca" ở màn Sản xuất. Lỗi gì cũng lùi về `YYMMDD` trần, không để trống.
//   ⚠ Từ 14/10/2026 "hôm nay" = NGÀY CỦA LƯỢT SỬA (`maNgayCaTaiMoc`), không phải ngày bấm gửi — xem dưới.
// `loaiChuyen` (mig 112) = loại chuyền của tem (`duLieuGhiInTem.loai_chuyen`) — tuần cài ca riêng theo loại.
async function maNgayCaHomNay(loaiChuyen = null) {
  let ymd = null;
  try {
    const planningRepo = require('../planning/planning.repository');
    const [g, modeMap] = await Promise.all([prodRepo.goiYTemMeta(null, null), planningRepo.caModeMap()]);
    if (g) {
      ymd = g.ymd;
      // 08/11/2026: đi qua `caDangChay` (lượt ca thật — ca đêm sau nửa đêm thuộc hôm trước, hoặc NGÀY KẾT THÚC khi tuần
      //   cài "ca trước", mig 125); loại ca theo tuần của ngày SX (bây giờ lùi 6 giờ), như In tem.
      const ct = loaiCaChiTiet(modeMap, `${g.nam_sx || g.nam}-${g.tuan_sx || g.tuan}`, loaiChuyen);
      const ca = caDangChay({ ymd: g.ymd, ymdSx: g.ymd_sx, gio: g.gio, phut: g.phut, loaiCa: ct.loaiCa, caDem: ct.caDem });
      return ca.ma ? `${ca.ngay}${ca.ma}` : maNgayCa(g.ymd, g.gio, g.phut, ct.loaiCa);
    }
  } catch { /* lùi xuống dưới */ }
  if (ymd) return ymd;
  const { rows } = await query(`SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh','YYMMDD') AS ymd`);
  return rows[0].ymd;
}

// MÃ NGÀY CA TẠI MỐC XÁC NHẬN SỬA của lượt (14/10/2026) — thay cho "hôm nay": nút "Gửi lại ERP" bấm ngày khác
//   từng gửi `Ngayca`/`Ngayct` của NGÀY BẤM (ca thật: lượt 13/10 gửi lại 14/10 mang `261014C1`).
// `moc` = 'YYYY/MM/DD HH:mm:ss' giờ VN (`mocXacNhanSua`). Ngày SX 06:00 → 06:00: ca đêm (C3/D2) qua nửa đêm vẫn là
//   lượt ca của HÔM TRƯỚC (cùng luật `utils/ca.js caDangChay` của In tem); loại ca theo tuần ISO của NGÀY SX.
// Mốc hỏng ⇒ lùi về cách cũ (`maNgayCaHomNay`). Lỗi đọc cấu hình ca ⇒ `YYMMDD` trần.
const p2 = (n) => String(n).padStart(2, '0');
async function maNgayCaTaiMoc(moc, loaiChuyen = null) {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})/.exec(String(moc || ''));
  if (!m) return maNgayCaHomNay(loaiChuyen);
  const [, y, mo, d, hh, mi] = m;
  const gio = Number(hh);
  const phut = Number(mi);
  const ymd = `${y.slice(2)}${mo}${d}`;
  const sx = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), gio - 6, phut));
  const ngaySx = `${sx.getUTCFullYear()}-${p2(sx.getUTCMonth() + 1)}-${p2(sx.getUTCDate())}`;
  const ymdSx = ngaySx.slice(2).replace(/-/g, '');
  try {
    const planningRepo = require('../planning/planning.repository');
    const ct = loaiCaChiTiet(await planningRepo.caModeMap(), khoaTuanIso(ngaySx), loaiChuyen);
    const ca = caDangChay({ ymd, ymdSx, gio, phut, loaiCa: ct.loaiCa, caDem: ct.caDem });
    return ca.ma ? `${ca.ngay}${ca.ma}` : ymd;
  } catch {
    return ymd;
  }
}

// Lượt sửa này đã gửi ERP THÀNH CÔNG chưa.
async function daGuiThanhCong(suaId) {
  const { rows } = await query(
    `SELECT 1 FROM audit_log WHERE ten_bang = 'sua' AND id_ban_ghi = $1 AND hanh_dong = $2 LIMIT 1`,
    [String(suaId), MA_API]
  );
  return rows.length > 0;
}

// Trạng thái gửi ERP của nhiều lượt sửa — cho sidebar "Đã hoàn thành" màn Sửa.
// Trả { [suaId]: 'OK' | 'LOI' } (lượt chưa từng gửi không có khóa).
async function trangThaiGui(suaIds = []) {
  const ids = [...new Set(suaIds.filter(Boolean).map(String))];
  if (!ids.length) return {};
  const { rows } = await query(
    `SELECT id_ban_ghi, bool_or(hanh_dong = $2) AS ok FROM audit_log
      WHERE ten_bang = 'sua' AND id_ban_ghi = ANY($1::text[]) AND hanh_dong IN ($2, $3)
      GROUP BY id_ban_ghi`.replace(/\s+/g, ' '),
    [ids, MA_API, `${MA_API}_LOI`]
  );
  return Object.fromEntries(rows.map((r) => [r.id_ban_ghi, r.ok ? 'OK' : 'LOI']));
}

async function mocXacNhanSua(suaId) {
  try {
    const { rows } = await query(
      `SELECT to_char(COALESCE((SELECT created_date FROM sua WHERE id = $1), now()) AT TIME ZONE 'Asia/Ho_Chi_Minh',
              'YYYY/MM/DD HH24:MI:SS') AS moc`, [suaId]);
    return rows[0] ? rows[0].moc : null;
  } catch { return null; }
}

// PHẦN ĐUÔI CHUNG của 1 lần gửi SK6 (lượt sửa đạt · tem 17 của lượt KCS kiểm một phần): dựng 20 tham số từ TEM 17
//   `temConId`, ngày/ca/giờ theo mốc `moc` của lượt, gửi + ghi Lịch sử với `id_ban_ghi` = `idBanGhi` (khóa chống trùng +
//   khóa báo hủy theo IDMES — `utils/erpHuy` KENH.SUA).
// DỰNG THÂN SK6 (dùng chung cho lượt gửi qua API + script SQL Server `scripts/taoSqlServerSk6SuaHuy.js`). Trả { payload, r } hoặc
//   { bo_qua, ly_do } / { chua_co_ma, ma_tem }. `idMes` do bên gọi cấp.
// `temGocChiHuy` (30/11/2026, người dùng chốt: "lượt sửa hủy hết vẫn gửi SK6, lấy barcode tem 16, số lượng không có thì 0, để
//   số lượng hủy/lỗi"): lượt CHỈ CÓ HỦY không có tem 17 ⇒ dựng từ TEM GỐC (`temConId` = id tem gốc): `BarcodeSua16` =
//   `BarcodeSua17` = NHÃN 16 · `Soluong` 0 · `Soluongloi` = SL sửa hủy · Ngày CT / ngày ca / từ giờ / đến giờ = MỐC lượt sửa
//   (không lấy giờ SX / ngày ca lúc in của tem gốc).
async function dungThanSk6({ temConId, moc, dat, huy = 0, idMes, temGocChiHuy = false }) {
  const ngayCtLuot = moc ? moc.slice(0, 10).replace(/\//g, '-') : null;
  const [r] = await prodRepo.duLieuGhiInTem([{ temId: temConId, dotVaiId: null }], ngayCtLuot);
  if (!r) return { bo_qua: true, ly_do: 'KHONG_DU_LIEU' };
  // Chờ có mã tem 17 ERP cấp mới gửi (30/09/2026). Lượt chỉ hủy: mã tem gốc phải là mã ERP (để suy nhãn 16).
  if (!laMaTemErp(r.ma_tem)) return { chua_co_ma: true, ma_tem: r.ma_tem };
  const payload = taoPayload(r, { idMes, soLuong: Number(dat) || 0, soLuongHuy: Number(huy) || 0 });
  // 19/11/2026 (người dùng chốt): ca trưởng / chuyền trưởng / thợ in = của phiếu in tem SF0 (tem GỐC của tem 17) — phân
  //   công hiện tại của phiếu sản xuất có thể đã là người ca khác. Không có SF0 ⇒ giữ như cũ.
  try { await apPhanCongSf0(payload, temConId); } catch (e) {
    console.error(`[gui-sua-dat] ⚠ Không đọc được phân công SF0 (tem ${temConId}): ${e.message}`);
  }
  if (temGocChiHuy) {
    const ma16 = temCode(r.ma_tem, 16);
    payload.BarcodeIn = ma16; // ⇒ `BarcodeSua17` (KENH.ERP_GUI_SUA_DAT.them) + cột Mã ở Lịch sử API
    payload.BarcodeSua16 = ma16;
    payload.Ngayca = await maNgayCaTaiMoc(moc, r.loai_chuyen);
    payload.Tugio = moc;
    payload.Dengio = moc;
    return { payload, r };
  }
  if (!payload.Ngayca) payload.Ngayca = await maNgayCaTaiMoc(moc, r.loai_chuyen);
  // NHÃN 16 của tem gốc (proc SK6 mới, 14/10/2026: `@pBarcodeSua16`) — chỉ suy được từ mã ERP 12 số; tem gốc mang
  //   mã MES cũ (`TEM…`) ⇒ để trống (ERP không biết mã đó). `utils/erpGhiInTem` KENH.ERP_GUI_SUA_DAT đưa vào body.
  payload.BarcodeSua16 = laMaErp(r.ma_tem_goc) ? temCode(r.ma_tem_goc, 16) : '';
  // Tem 17 không có giờ SX ⇒ Tugio/Dengio = MỐC của lượt (proc SK6 dùng `@pDengio` làm Ngày/Giờ phiếu chuyển giao —
  //   NULL là phiếu mất ngày). Không đọc được ⇒ bây giờ (giờ VN).
  if (!payload.Tugio) payload.Tugio = moc;
  if (!payload.Dengio) payload.Dengio = moc;
  return { payload, r };
}

async function guiSk6({ idBanGhi, temConId, moc, dat, huy = 0, actorId, opts = {}, temGocChiHuy = false }) {
  // Kiểm dữ liệu + mã ERP TRƯỚC khi cấp IDMES (mỗi lần cấp là tiêu 1 số của dãy dùng chung) — dựng với IDMES tạm rồi gắn số thật.
  const thu = await dungThanSk6({ temConId, moc, dat, huy, idMes: 0, temGocChiHuy });
  if (thu.bo_qua) return { ok: false, ...thu };
  if (thu.chua_co_ma) return ghiChuaCoMaErp(MA_API, { idBanGhi, maTem: thu.ma_tem, actorId });
  const idMes = opts.idMes != null ? opts.idMes : await capIdMes('gui-erp-sua-dat');
  if (idMes == null) return { ok: false, error: 'Không cấp được IDMES' };
  const { payload } = thu;
  payload.IDMES = idMes;
  const kq = await ghiInTem(payload, { maApi: MA_API });
  if (kq.bo_qua) return { ok: false, bo_qua: true, ly_do: 'API_DANG_TAT' };

  const p = kq.data && typeof kq.data === 'object' ? kq.data : null;
  await ghiLog(MA_API, {
    thanhCong: kq.ok,
    idBanGhi,
    idMes,
    maTem: payload.BarcodeIn,
    url: env.erp.guiSuaDatUrl,
    gui: kq.body,
    nhan: kq.data,
    erpMessage: p ? (p.message ?? null) : null,
    erpError: p ? (p.error ?? null) : null,
    erpReturnValue: p && p.returnValue != null ? p.returnValue : null,
    loi: kq.error || null,
    ...thuCua(kq),
    actorId,
  });
  return kq.ok ? { ok: true, id_mes: idMes } : { ok: false, error: kq.error };
}

/**
 * Gửi 1 lượt sửa. Trả { ok, bo_qua?, ly_do?, error? }.
 * @param {string} suaId
 * @param {string} actorId
 */
// `opts` = { guiLai, idMes } — nút "Gửi lại ERP" ở Cài đặt API › Lịch sử: bỏ chặn "đã gửi" và DÙNG LẠI IDMES cũ
//   (proc `MES2SK6` xóa phiếu cùng `Soctcu` rồi tạo lại ⇒ không trùng).
// ⚠ `suaId` không phải lượt sửa mà là LƯỢT KCS (dòng Lịch sử SK6 của tem 17 KCS kiểm một phần, 08/11/2026) ⇒ chuyển sang
//   `guiTem17Kcs` — để "Gửi lại ERP" + hàng đợi tự gửi lại (`caidatapi/guiLai`) chạy đúng mà không cần nhánh riêng.
async function guiSuaDat(suaId, actorId, opts = {}) {
  const s = await repo.getCancelSuaRow(suaId);
  if (!s) {
    const k = await repo.getCancelKcsRow(suaId).catch(() => null);
    if (k) return { ok: false, bo_qua: true, ly_do: 'TEM_17_GUI_BANG_SH6' }; // 19/11/2026 — xem `guiTem17Kcs`
    return { ok: false, bo_qua: true, ly_do: 'NOT_FOUND' };
  }
  if (s.da_huy) return { ok: false, bo_qua: true, ly_do: 'DA_HUY' };
  const dat = Number(s.so_luong_sua_dat) || 0;
  const huy = Number(s.so_luong_sua_huy) || 0;
  if (dat <= 0 && huy <= 0) return { ok: false, bo_qua: true, ly_do: 'KHONG_SUA_DAT' };
  if (!opts.guiLai && await daGuiThanhCong(suaId)) return { ok: true, bo_qua: true, ly_do: 'DA_GUI' };
  // Lượt CHỈ CÓ HỦY (30/11/2026): không có tem 17 ⇒ SK6 dựng từ tem gốc, mã gửi = nhãn 16 (xem `dungThanSk6`).
  if (dat <= 0) {
    return guiSk6({ idBanGhi: suaId, temConId: s.tem_id, moc: await mocXacNhanSua(suaId), dat: 0, huy, actorId, opts, temGocChiHuy: true });
  }

  // Tem con của lượt (mig 100); lượt cũ chưa neo ⇒ lùi về tem con mới nhất của tem gốc.
  let temConId = s.tem_con_id;
  if (!temConId) {
    const con = await repo.getTemConCuaGoc(s.tem_id);
    temConId = con ? con.id : null;
  }
  if (!temConId) return { ok: false, bo_qua: true, ly_do: 'KHONG_TEM_17' };

  // Mọi mốc ngày của lượt lấy theo LÚC XÁC NHẬN SỬA (không phải lúc gửi) ⇒ "Gửi lại ERP" ngày sau vẫn ra đúng ngày.
  const moc = await mocXacNhanSua(suaId);
  return guiSk6({ idBanGhi: suaId, temConId, moc, dat, huy: s.so_luong_sua_huy, actorId, opts });
}

// ─── TEM 17 CỦA LƯỢT KCS KIỂM MỘT PHẦN → SK6 (08/11/2026, người dùng chốt) ────────────────────────────────────────
// "Kiểm 1 phần: xác nhận KCS gửi Sh6 bằng tem 15 (như cũ), sinh tem 17 cho phần giao trước; in tem 17 ở sidebar Đã hoàn
//   thành trang KCS thì gọi SK6." ⇒ cùng proc + cùng 20 tham số của sửa đạt: `BarcodeSua17` = mã 17, `BarcodeSua16` =
//   nhãn 16 của tem gốc, `Soluong` = phần ĐẠT đã tách ra tem 17 (`sl_kcs_dat` của tem 17), `Soluongloi` 0 (hư của lượt đi
//   Sửa, đã nằm ở phiếu Sh6). Ngày CT / ngày ca / giờ = MỐC XÁC NHẬN lượt KCS (không phải lúc in).
//   `id_ban_ghi` Lịch sử = LƯỢT KCS ⇒ khóa "1 lần / lượt" + hủy xác nhận KCS báo hủy được (`erpHuy` KENH.SUA).
// ⚠⚠ ĐÃ BỎ 19/11/2026 (người dùng chốt: "tem 15 kiểm trước bị tách thì lấy tem 17 gửi với câu Sh6, không gọi SK6 nữa"):
//   tem 17 của lượt KCS nay báo ERP bằng phiếu Sh6 (`kiemPhamErp` — `Barcode17` = tem 17, `BarcodeIn` tem 15 từ 25/11/2026). In tem 17 không gọi hàm này nữa;
//   "Gửi lại ERP" / hàng đợi tự gửi lại các dòng SK6 cũ của lượt KCS ⇒ bỏ qua `TEM_17_GUI_BANG_SH6` (gửi lại là ERP đếm
//   đôi với Sh6). Phiếu SK6 cũ đã nằm trên ERP thì hủy bằng script SQL Server (`taoSqlServerSh6Tem17Kcs.js`).
//   Thân hàm giữ lại (không gọi) để đọc luật cũ.
async function mocNhapKcs(kcsId) {
  try {
    const { rows } = await query(
      `SELECT to_char(COALESCE((SELECT created_date FROM kcs WHERE id = $1), now()) AT TIME ZONE 'Asia/Ho_Chi_Minh',
              'YYYY/MM/DD HH24:MI:SS') AS moc`, [kcsId]);
    return rows[0] ? rows[0].moc : null;
  } catch { return null; }
}
async function guiTem17Kcs(kcsId, actorId, opts = {}) {
  const k = await repo.getCancelKcsRow(kcsId);
  if (!k) return { ok: false, bo_qua: true, ly_do: 'NOT_FOUND' };
  if (k.da_huy) return { ok: false, bo_qua: true, ly_do: 'DA_HUY' };
  const t17 = await repo.temConSongCuaLuotKcs(kcsId);
  if (!t17) return { ok: false, bo_qua: true, ly_do: 'KHONG_TEM_17' };
  if (!opts.guiLai && await daGuiThanhCong(kcsId)) return { ok: true, bo_qua: true, ly_do: 'DA_GUI' };
  const moc = await mocNhapKcs(kcsId);
  return guiSk6({ idBanGhi: kcsId, temConId: t17.id, moc, dat: Number(t17.sl_kcs_dat) || 0, huy: 0, actorId, opts });
}
function guiNgamTem17Kcs(kcsId, actorId) {
  guiTem17Kcs(kcsId, actorId).catch((e) => {
    console.error(`[gui-sua-dat] ✗ Lỗi ngoài dự kiến (tem 17 của lượt KCS ${kcsId}): ${e.message}`);
  });
}

// Bắn NGẦM sau khi xác nhận sửa — không bao giờ ném.
function guiNgam(suaId, actorId) {
  guiSuaDat(suaId, actorId).catch((e) => {
    console.error(`[gui-sua-dat] ✗ Lỗi ngoài dự kiến (lượt sửa ${suaId}): ${e.message}`);
  });
}

module.exports = {
  guiSuaDat, guiNgam, guiTem17Kcs, guiNgamTem17Kcs, trangThaiGui, daGuiThanhCong, maNgayCaHomNay, maNgayCaTaiMoc, MA_API,
  dungThanSk6, mocXacNhanSua,
};

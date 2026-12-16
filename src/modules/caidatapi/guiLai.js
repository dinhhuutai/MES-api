'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// NÚT "GỬI LẠI ERP" Ở TỪNG DÒNG *Hệ thống › Cài đặt API › Lịch sử* (26/09/2026).
//
// Chỉ 5 API ĐẨY dữ liệu mới có nút (API XIN SỐ — mã tem 15/17/13, ID phiếu giao — gọi lại là TIÊU thêm
// một số của ERP, vô nghĩa). Mỗi API gửi lại bằng CHÍNH hàm nghiệp vụ của nó (dựng lại dữ liệu mới
// nhất), KHÔNG tự chép payload cũ ⇒ các bản vá payload (vd `BarcodeSua`, `DsMaloi` = mã,SL hủy,SL sửa,SL đạt) tự áp dụng.
//
// ⚠⚠ DÙNG LẠI IDMES CŨ của dòng lịch sử: proc `MES2SK6` · `MES2SQ0` XÓA phiếu cùng `Soctcu` rồi tạo lại ⇒ gửi lại không
//   đẻ phiếu trùng bên ERP. Dòng cũ không có IDMES ⇒ cấp số mới.
//   ⚠ TRỪ SU6 (phân loại lỗi, 16/12/2026): `MES2SU6` CHÈN THÊM khi trùng IDMes (ERP ra x2) ⇒ hủy mọi IDMES cũ rồi gửi số
//   MỚI — `quality/su6Erp.guiThayPhieuCu`.
// ⚠⚠ NGÀY CHỨNG TỪ GIỮ THEO LẦN GỬI TRƯỚC, KHÔNG lấy ngày bấm nút (04/11/2026 — ca thật: phân loại lỗi 13–15/10 bấm gửi
//   lại 02/11 ⇒ ERP ghi Ngày CT 02/11). Dòng cũ không có ngày ⇒ ngày của chính lượt / phiếu. Sửa đạt + phiếu giao vốn
//   đã lấy theo lượt / ngày giao. Chỉ "Sửa tem" (`opts.ngayCt`) hoặc "Sửa & gửi" mới đổi được ngày này.
// ⚠ Phiếu giao: phải CÓ ID phiếu giao của ERP + có mã tem mới gửi — xem `delivery.service.guiLaiErp`.
// ⚠ Hàm này CÓ `await` và NÉM LỖI cho người bấm (khác nhánh ngầm): họ đang đứng chờ biết ERP nhận chưa.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../../config/db');
const AppError = require('../../utils/AppError');
const { temCode } = require('../../utils/temPrefix');
const { capIdMes } = require('../../utils/idMes');
const { ghiInTem, taoPayload, laMaTemErp } = require('../../utils/erpGhiInTem');
const { ngayCtDaGui } = require('../../utils/erpNgayGio');
const { apPhanCongSf0 } = require('../../utils/phanCongSf0');

// "Gửi lại" cũng phải chờ có mã tem ERP cấp (30/09/2026) — tem còn mang mã MES thì báo rõ, không gửi.
const chanChuaCoMa = (maTem) => {
  if (laMaTemErp(maTem)) return;
  throw new AppError(`Tem chưa có mã do ERP cấp (đang là "${maTem || 'trống'}") — không gửi sang ERP được`,
    { status: 409, errorCode: 'CHUA_CO_MA_ERP' });
};
const erp = require('../../utils/erpApiChung');

// Mã API có nút gửi lại (FE gương ở `LichSuApiPanel` hằng `CO_GUI_LAI`).
const MA_GUI_LAI = new Set([
  'ERP_GHI_IN_TEM', 'ERP_GUI_PHIEU_GIAO', 'ERP_GUI_PHAN_LOAI_LOI', 'ERP_GUI_SUA_DAT', 'ERP_GUI_KIEM_PHAM',
  'ERP_GUI_TEM_GIA_CONG', 'ERP_GUI_DS_HUY_VAI', 'ERP_GUI_OQC', 'ERP_GUI_RELEASE_1', 'ERP_GUI_HUY_IDMES',
  'ERP_GUI_HUY_RELEASE_1', 'ERP_GUI_NHAN_SUA', 'ERP_GUI_TICH_GIAO',
]);

const soHoacNull = (v) => { const n = Number(v); return v == null || v === '' || !Number.isFinite(n) ? null : n; };

async function docDong(ma, auditId) {
  const { rows } = await query(
    `SELECT id, id_ban_ghi, hanh_dong, gia_tri_moi, thoi_gian FROM audit_log
      WHERE id::text = $1 AND hanh_dong IN ($2, $3)`, [String(auditId), ma, `${ma}_LOI`]);
  return rows[0] || null;
}

// IDMES của dòng cũ — hình dạng JSON đổi qua từng giai đoạn nên dò đủ chỗ.
function idMesCu(g = {}) {
  const gui = g.gui || g.payload || {};
  return soHoacNull(g.id_mes ?? gui.IDMES ?? gui.IDMes);
}

const loiNeu = (kq, ten) => {
  if (kq && kq.ok) return;
  if (kq && kq.bo_qua && (!kq.ly_do || kq.ly_do === 'API_DANG_TAT')) {
    throw new AppError(`API "${ten}" đang TẮT ở Hệ thống › Cài đặt API`, { status: 409, errorCode: 'API_DANG_TAT' });
  }
  if (kq && kq.bo_qua) {
    throw new AppError(`Không có dữ liệu để gửi (${kq.ly_do || 'bỏ qua'})`, { status: 409, errorCode: kq.ly_do || 'THIEU_DU_LIEU' });
  }
  throw new AppError(`ERP báo lỗi: ${(kq && kq.error) || 'không rõ'}`, { status: 502, errorCode: 'ERP_LOI' });
};

// `opts.slTheoTem` (25/10/2026 — Sửa tem ở Danh sách tem in): ERP_GHI_IN_TEM lấy `Soluong` từ CHÍNH tem (số mới
//   vừa sửa) thay vì giữ số đã gửi lần trước. Ngày ca / giờ SX vốn đã dựng lại từ tem.
// `opts.giuNgayGio` (30/11/2026 — nút Gửi lại ở Cài đặt API › Lịch sử + hàng đợi tự gửi lại): MỌI trường ngày giờ của thân gửi
//   lấy lại đúng giá trị đã gửi ở dòng lịch sử này (`utils/erpGiuNgayGio.js`). Sửa tem / script không bật ⇒ như cũ.
async function guiLai(ma, auditId, actorId, opts = {}) {
  if (!opts.giuNgayGio) return guiLaiTrong(ma, auditId, actorId, opts);
  if (!MA_GUI_LAI.has(ma)) throw new AppError('API này không gửi lại được', { status: 400, errorCode: 'KHONG_GUI_LAI' });
  const d = await docDong(ma, auditId);
  if (!d) throw new AppError('Không tìm thấy dòng lịch sử', { status: 404, errorCode: 'NOT_FOUND' });
  const g = d.gia_tri_moi || {};
  return require('../../utils/erpGiuNgayGio').chay(ma, g.gui || g.payload || {}, () => guiLaiTrong(ma, auditId, actorId, opts));
}

async function guiLaiTrong(ma, auditId, actorId, opts = {}) {
  if (!MA_GUI_LAI.has(ma)) throw new AppError('API này không gửi lại được', { status: 400, errorCode: 'KHONG_GUI_LAI' });
  const d = await docDong(ma, auditId);
  if (!d) throw new AppError('Không tìm thấy dòng lịch sử', { status: 404, errorCode: 'NOT_FOUND' });
  const g = d.gia_tri_moi || {};
  // Hủy đợt READY bên ERP khi trả về GN (07/10/2026) — gửi lại ĐÚNG các cặp `code phần, IDDotReady` đã gửi,
  //   giữ ID kết nối cũ; `id_ban_ghi` = lượt trả về GN ⇒ thành công thì lượt đó chuyển "ERP đã hủy" (`gnErp`).
  //   Dòng trước 07/10/2026 chỉ có `DsPhan` (danh sách code phần, proc cũ) — proc mới không nhận nữa.
  if (ma === 'ERP_GUI_DS_HUY_VAI') {
    const gui = g.gui || {};
    if (!gui.DsPhanDotVai) {
      throw new AppError('Dòng lịch sử dạng cũ (chỉ có danh sách code phần) — proc hủy mới nhận cặp code phần + IDDotReady, không gửi lại được',
        { status: 409, errorCode: 'DONG_CU' });
    }
    const p = String(gui.DsPhanDotVai).split(',').map((s) => s.trim());
    const cap = [];
    for (let i = 0; i + 1 < p.length; i += 2) cap.push({ codePhan: p[i], idDotReady: p[i + 1] });
    if (!cap.length) throw new AppError('Dòng lịch sử không có cặp code phần + IDDotReady', { status: 409, errorCode: 'THIEU_DU_LIEU' });
    const idBanGhi = d.id_ban_ghi && d.id_ban_ghi !== '-' ? d.id_ban_ghi : null;
    const kq = await erp.guiDsHuyVai(cap, { actorId, idKetNoi: gui.IDKetNoi || g.id_mes || null, idBanGhi });
    loiNeu(kq, 'Gửi hủy đợt READY (trả về GN)');
    if (idBanGhi) await require('../suathongtin/gnErp').danhDauGuiLaiThanhCong(idBanGhi, kq.id_ket_noi, actorId);
    return { ok: true };
  }
  // Báo ERP hủy chứng từ theo IDMES (14/10/2026) — gửi lại ĐÚNG thân đã gửi (IDMES · ngày hủy · người hủy · lý do):
  //   việc hủy ở MES đã xong từ lúc đó, đây chỉ là báo lại cho ERP. Xem `utils/erpHuy.js`.
  //   18/10/2026: cùng khuôn cho hủy kế hoạch lệnh (`ERP_GUI_HUY_RELEASE_1`).
  if (ma === 'ERP_GUI_HUY_IDMES' || ma === 'ERP_GUI_HUY_RELEASE_1') {
    const gui = g.gui || {};
    if (gui.IDMES == null) throw new AppError('Dòng lịch sử không có IDMES — không gửi lại được', { status: 409, errorCode: 'THIEU_DU_LIEU' });
    const erpHuy = require('../../utils/erpHuy');
    const kq = await erpHuy.guiHuyIdMes(gui, {
      idBanGhi: d.id_ban_ghi && d.id_ban_ghi !== '-' ? d.id_ban_ghi : null, maHien: g.ma_tem || null, actorId, maApi: ma,
    });
    loiNeu(kq, ma === 'ERP_GUI_HUY_RELEASE_1' ? 'Báo ERP hủy kế hoạch lệnh' : 'Báo ERP hủy chứng từ');
    return { ok: true };
  }
  // Release 1 / kế hoạch lệnh (04/10/2026) — gửi lại ĐÚNG thân đã gửi (IDMES + DsRelease cũ), xem
  //   `planning/release1Erp.guiLai` vì sao không dựng lại từ dữ liệu hiện tại.
  if (ma === 'ERP_GUI_RELEASE_1') {
    const release1Erp = require('../planning/release1Erp');
    // ⚠ 23/11/2026: thân cũ chỉ còn đúng khi nó vẫn là kế hoạch MỚI NHẤT của các lệnh trong lượt. Lệnh đã HỦY, hoặc đã có lượt
    //   Release 1 mới hơn gửi thành công (lập lại kế hoạch / gửi lại sau hủy — IDMES mới) ⇒ gửi lại thân cũ là dựng lại kế hoạch
    //   cũ bên ERP ⇒ chặn 409 `CO_KE_HOACH_MOI`.
    const dsMa = release1Erp.maLenhTuDs((g.gui || {}).DsRelease).split(',').map((s) => s.trim()).filter(Boolean);
    if (dsMa.length) {
      const { rows: [c] } = await query(
        `SELECT (SELECT string_agg(ma_lenh_san_xuat, ', ') FROM lenh_san_xuat WHERE ma_lenh_san_xuat = ANY($1::text[]) AND trang_thai = 'HUY') AS huy,
                (SELECT string_agg(DISTINCT a.gia_tri_moi->>'ma_tem', ' | ') FROM audit_log a WHERE a.hanh_dong = 'ERP_GUI_RELEASE_1'
                   AND a.thoi_gian > $2 AND string_to_array(replace(COALESCE(a.gia_tri_moi->>'ma_tem', ''), ' ', ''), ',') && $1::text[]) AS moi`
          .replace(/\s+/g, ' '), [dsMa, d.thoi_gian]);
      if (c && (c.huy || c.moi)) {
        throw new AppError(c.huy ? `Lệnh ${c.huy} đã hủy — không gửi lại kế hoạch cũ`
          : `Đã có lượt Release 1 mới hơn gửi thành công (${c.moi}) — gửi lại lượt cũ sẽ đè kế hoạch mới bên ERP`,
        { status: 409, errorCode: 'CO_KE_HOACH_MOI' });
      }
    }
    const kq = await release1Erp.guiLai(g.gui, { idBanGhi: d.id_ban_ghi, actorId });
    if (kq && kq.bo_qua && kq.ly_do === 'THIEU_DU_LIEU') {
      throw new AppError('Dòng lịch sử không có dữ liệu đã gửi (DsRelease) — không gửi lại được', { status: 409, errorCode: 'THIEU_DU_LIEU' });
    }
    loiNeu(kq, 'Gửi dữ liệu Release 1');
    return { ok: true };
  }
  const id = d.id_ban_ghi;
  if (!id || id === '-') throw new AppError('Dòng lịch sử không gắn bản ghi nào — không gửi lại được', { status: 409, errorCode: 'THIEU_DU_LIEU' });

  if (ma === 'ERP_GUI_PHIEU_GIAO') {
    // Lazy require: delivery.service nạp nhiều module, tránh vòng require khi app khởi động.
    const delivery = require('../delivery/delivery.service');
    // ⚠ CHỈ lấy `gui.IDMES` — dòng cũ (trước 30/09/2026) ghi `id_mes` = MÃ PHIẾU giao, đem dùng làm IDMES là sai.
    return delivery.guiLaiErp(id, actorId, soHoacNull((g.gui || {}).IDMES));
  }

  if (ma === 'ERP_GUI_SUA_DAT') {
    const suaDatErp = require('../quality/suaDatErp');
    const kq = await suaDatErp.guiSuaDat(id, actorId, { guiLai: true, idMes: idMesCu(g) });
    if (kq && kq.bo_qua && kq.ly_do === 'TEM_17_GUI_BANG_SH6') {
      throw new AppError('Tem 17 của lượt KCS nay báo ERP bằng phiếu Sh6 (mã tem 17) — không gửi SK6 nữa. Gửi lại dòng "Gửi kiểm KCS" của lượt này.',
        { status: 409, errorCode: 'TEM_17_GUI_BANG_SH6' });
    }
    loiNeu(kq, 'Gửi sửa đạt');
    return { ok: true };
  }

  // Nhận sửa JH0 (26/11/2026) — dựng lại từ lượt `nhan_sua` (mốc nhận giữ nguyên ⇒ ngày CT không đổi), giữ IDMES cũ.
  if (ma === 'ERP_GUI_NHAN_SUA') {
    const kq = await require('../quality/nhanSuaErp').guiNhanSua(id, actorId, { guiLai: true, idMes: idMesCu(g) });
    if (kq && kq.bo_qua && kq.ly_do === 'DA_HUY') {
      throw new AppError('Lượt nhận sửa này đã bị hủy — không gửi lại', { status: 409, errorCode: 'DA_HUY' });
    }
    loiNeu(kq, 'Gửi nhận sửa');
    return { ok: true };
  }

  // GN tích tem giao JQ0 (16/12/2026) — chỉ khi tem VẪN đang tích và dòng thuộc lượt tích hiện tại; giữ IDMES + SL cũ.
  if (ma === 'ERP_GUI_TICH_GIAO') {
    const kq = await require('../delivery/tichGiaoErp').guiLaiDong(id, { gui: g.gui || {}, thoi_gian: d.thoi_gian, id_mes: idMesCu(g) }, actorId);
    const LY = {
      CHUA_TICH: 'Tem đã được bỏ tích giao — không gửi lại',
      LUOT_CU: 'Dòng này thuộc lượt tích trước (tem đã bỏ tích rồi tích lại) — không gửi lại',
      TEM_HUY: 'Tem đã hủy — không gửi lại',
    };
    if (kq && kq.bo_qua && LY[kq.ly_do]) throw new AppError(LY[kq.ly_do], { status: 409, errorCode: kq.ly_do });
    loiNeu(kq, 'Gửi tích tem giao');
    return { ok: true };
  }

  if (ma === 'ERP_GUI_KIEM_PHAM') {
    const qaRepo = require('../quality/quality.repository');
    const kiemPhamErp = require('../quality/kiemPhamErp');
    const k = await qaRepo.getCancelKcsRow(id);
    if (!k) throw new AppError('Lượt KCS không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    if (k.da_huy) throw new AppError('Lượt KCS này đã bị hủy xác nhận — không gửi lại', { status: 409, errorCode: 'DA_HUY' });
    const gui = g.gui || {};
    const thieu = soHoacNull(gui.SOLUONGTHIEU) ?? Math.max(0, -(Number(k.so_luong_chenh_lech) || 0));
    const kq = await kiemPhamErp.guiKiemPham(id, k.tem_id,
      { dat: k.so_luong_dat, hu: k.so_luong_loi, thieu }, actorId,
      { guiLai: true, idMes: idMesCu(g), ngayCt: ngayCtDaGui(gui.Ngayct), ngayCa: gui.Ngayca || null });
    loiNeu(kq, 'Gửi kiểm KCS');
    return { ok: true };
  }

  // OQC bốc mẫu (02/10/2026) — dựng lại từ lượt `oqc` (lượt đã hủy xác nhận / không qua giao ⇒ 409).
  if (ma === 'ERP_GUI_OQC') {
    const oqcErp = require('../quality/oqcErp');
    const gui = g.gui || {};
    const kq = await oqcErp.guiOqc(id, actorId,
      { guiLai: true, idMes: idMesCu(g), ngayCt: ngayCtDaGui(gui.Ngayct), ngayCa: gui.Ngayca || null });
    if (kq && kq.bo_qua && kq.ly_do === 'DA_HUY') {
      throw new AppError('Lượt OQC này đã bị hủy xác nhận — không gửi lại', { status: 409, errorCode: 'DA_HUY' });
    }
    loiNeu(kq, 'Gửi kết quả OQC');
    return { ok: true };
  }

  if (ma === 'ERP_GUI_PHAN_LOAI_LOI') {
    const plRepo = require('../quality/phanloailoi.repository');
    const phieu = await plRepo.getPhieuTheoTem(id);
    const { rows: t } = await query('SELECT ma_tem, COALESCE(sl_kcs_dat, 0)::int AS sl_kcs_dat FROM tem WHERE id = $1', [id]);
    if (!t[0]) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    const dsLoi = phieu ? erp.dsMaLoi(phieu.dong, t[0].sl_kcs_dat) : '';
    if (!dsLoi) throw new AppError('Tem chưa có phiếu phân loại lỗi (có mã lỗi) — không có dữ liệu để gửi', { status: 409, errorCode: 'THIEU_DU_LIEU' });
    chanChuaCoMa(t[0].ma_tem);
    // ⚠⚠ 16/12/2026: proc SU6 KHÔNG ghi đè theo IDMes (gửi lại cùng số ⇒ ERP x2) ⇒ báo hủy mọi phiếu SU6 cũ của tem rồi gửi
    //   phiếu mới với IDMES MỚI (`quality/su6Erp.guiThayPhieuCu`) — khác các kênh còn lại (giữ IDMES).
    const than = {
      // Giữ nguyên Ngày CT (cả giờ) của lần gửi trước; dòng không có ⇒ lúc lưu phiếu phân loại.
      Ngayct: (g.gui || {}).Ngayct || phieu.updated_date || phieu.created_date,
      nhanvien: await erp.tenDangNhap(actorId),
      Maquet: temCode(t[0].ma_tem, 16), DsMaloi: dsLoi,
    };
    const { guiThayPhieuCu } = require('../quality/su6Erp');
    const kq = await guiThayPhieuCu(id, than,
      (idMes) => erp.guiPhanLoaiLoi({ IDMes: String(idMes), ...than }, { temId: id, actorId }), { actorId, maHien: than.Maquet });
    if (kq.bo_qua) throw new AppError('API "Gửi phân loại lỗi" đang TẮT ở Hệ thống → Cài đặt API', { status: 409, errorCode: 'API_DANG_TAT' });
    loiNeu(kq, 'Gửi phân loại lỗi');
    return { ok: true };
  }

  // ERP_GHI_IN_TEM · ERP_GUI_TEM_GIA_CONG — dựng lại từ tem + GIỮ các số lượng đã gửi lần trước (tem gia
  //   công báo ĐẠT/HỦY riêng, không suy lại được từ tem). Ngày chứng từ giữ ngày cũ nếu có.
  const prodRepo = require('../production/production.repository');
  const cu = g.gui || g.payload || {};
  // `opts.ngayCt` (27/10/2026 — Sửa tem đổi ngày chứng từ) thắng ngày CT đã gửi lần trước.
  // ⚠ 11/12/2026 (người dùng: "không đổi thì phải giữ nguyên cái cũ"): SF0 tem sản xuất không truyền ngày ⇒ ngày CT HIỆN TẠI
  //   của tem (`ngayCtHienTaiCuaTem` — lần đổi / gửi mới nhất, kể cả lượt lỗi; thiếu ⇒ ngày in tem), KHÔNG lùi về `now()`.
  let ngayCt = opts.ngayCt || null;
  if (!ngayCt && ma === 'ERP_GHI_IN_TEM') ngayCt = await prodRepo.ngayCtHienTaiCuaTem(id).catch(() => null);
  if (!ngayCt) ngayCt = ngayCtDaGui(cu.Ngayct);
  // Tem gia công nhận theo code phần có `tem.dot_vai_ve_id` (mig 095) — dùng đúng đợt đó; thiếu cột thì đợt đại diện.
  let dotVaiId = null;
  try {
    const { rows: dv } = await query('SELECT dot_vai_ve_id FROM tem WHERE id = $1', [id]);
    dotVaiId = (dv[0] && dv[0].dot_vai_ve_id) || null;
  } catch { dotVaiId = null; }
  const [r] = await prodRepo.duLieuGhiInTem([{ temId: id, dotVaiId }], ngayCt);
  if (!r) throw new AppError('Không đọc được dữ liệu tem — không gửi lại được', { status: 409, errorCode: 'THIEU_DU_LIEU' });
  chanChuaCoMa(r.ma_tem);
  const ten = ma ==='ERP_GUI_TEM_GIA_CONG' ? 'Gửi dữ liệu tem gia công' : 'Báo ERP mỗi lần in tem';
  const idMes = idMesCu(g) ?? await capIdMes(ma === 'ERP_GUI_TEM_GIA_CONG' ? 'gui-tem-gia-cong' : 'ghi-in-tem');
  // Tem sản xuất có dòng vải hủy / thiếu gắn tem (mig 118) ⇒ gửi đúng số của sổ (đã sửa ở tem thì gửi số mới);
  // chưa có dòng nào / chưa có cột ⇒ giữ số đã gửi lần trước như cũ.
  let vaiTem = null;
  if (ma === 'ERP_GHI_IN_TEM') {
    try { vaiTem = await prodRepo.vaiCuaTem(id); } catch { vaiTem = null; }
  }
  const coVaiTem = !!(vaiTem && vaiTem.so_dong > 0);
  // ⚠⚠ 23/11/2026: SF0 tem SẢN XUẤT (`ERP_GHI_IN_TEM`) LUÔN gửi SL HIỆN TẠI của tem (`r.so_luong` — lúc in cũng gửi đúng số
  //   này), KHÔNG giữ `Soluong` của dòng cũ. Giữ số cũ làm ERP bị đè số trước khi Sửa tem: hàng đợi tự gửi lại lượt in tem
  //   lỗi (tem 152608085192: in 847 → lượt gửi lúc in deadlock → Sửa 846 → hàng đợi gửi lại 847) · Vải hủy/thiếu theo tem /
  //   Mở lại tem / nút "Gửi lại ERP" lấy dòng cũ trước lúc Sửa xong (152608083463: Sửa 219 rồi đường vải gửi lại 98).
  //   `opts.slTheoTem` còn để tương thích.
  // Tem gia công (23/11/2026): số theo SỔ CÁI tem hiện tại — đạt = `sl_kcs_dat`, hủy = `sl_kcs_huy` (hủy + lỗi vải), thiếu =
  //   −`sl_chenh_lech` (DATABASE.md §5 — đúng thứ lúc nhận hàng gửi; đo prod 23/11: 11/11 tem khớp số đã gửi). Lỗi đọc ⇒ số cũ.
  let gc = null;
  if (ma === 'ERP_GUI_TEM_GIA_CONG') {
    try {
      const { rows: t } = await query(
        'SELECT sl_kcs_dat, sl_kcs_huy, sl_chenh_lech FROM tem WHERE id = $1 AND sl_kcs_dat IS NOT NULL', [id]);
      gc = t[0] || null;
    } catch { gc = null; }
  }
  const payload = taoPayload(r, {
    idMes,
    soLuong: ma === 'ERP_GHI_IN_TEM' ? null : gc ? Number(gc.sl_kcs_dat) || 0 : soHoacNull(cu.Soluong),
    soLuongHuy: gc ? Number(gc.sl_kcs_huy) || 0 : coVaiTem ? vaiTem.huy : (soHoacNull(cu.Soluongloi) || 0),
    soLuongThieu: gc ? Math.max(0, -(Number(gc.sl_chenh_lech) || 0)) : coVaiTem ? vaiTem.thieu : (soHoacNull(cu.SOLUONGTHIEU) || 0),
  });
  // ⚠ 19/11/2026: SF0 gửi lại (kể cả từ Sửa tem) GIỮ ca trưởng / chuyền trưởng / thợ in của lần gửi LÚC IN — thân dựng từ
  //   phân công HIỆN TẠI của phiếu mang người ca sau (ca thật 152608084040: in 012401261, gửi lại thành 012201060). Tem có
  //   phân công riêng ⇒ giữ thân dựng từ phân công riêng (`utils/phanCongSf0`).
  if (ma === 'ERP_GHI_IN_TEM') await apPhanCongSf0(payload, id, { giuKhiRieng: true });
  const kq = await ghiInTem(payload, { maApi: ma });
  if (kq.bo_qua) loiNeu({ bo_qua: true, ly_do: 'API_DANG_TAT' }, ten);
  await prodRepo.logGhiInTem(id, kq.ok, kq.body, kq.error, actorId, kq.data, ma, kq);
  loiNeu(kq, ten);
  return { ok: true };
}

module.exports = { guiLai, MA_GUI_LAI, docDong, idMesCu, loiNeu };

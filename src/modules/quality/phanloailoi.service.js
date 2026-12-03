'use strict';

const { ganCongDoan } = require('../../utils/thongTinLichSu');

// ─────────────────────────────────────────────────────────────────────────────
// PHÂN LOẠI LỖI — nghiệp vụ (mig 075).
//
// ⚠⚠ ĐÂY LÀ NGUỒN CHÍNH THỨC CỦA PHẦN CHIA SỬA / HỦY (người dùng chốt 10/08/2026):
//   lưu phiếu ⇒ `tem.sl_kcs_sua = Σ sửa`, `tem.sl_kcs_huy = Σ hủy` (ĐẶT THẲNG, không cộng dồn).
//   KCS vẫn là nơi chốt tổng ĐẠT / HƯ; trang này chỉ CHIA LẠI phần hư đó.
//
// Bất biến giữ sổ cái §11.4 luôn cân:
//   · `so_luong`, `sl_chenh_lech`, `sl_kcs_dat` KHÔNG đụng ⇒ tổng cần kiểm không đổi.
//   · Σ(sửa + hủy) BẮT BUỘC = SL hư hiện tại (`sl_kcs_sua + sl_kcs_huy`) ⇒ `con_kcs` không đổi.
//   · Không được hạ `sửa` xuống dưới phần SỬA ĐÃ XỬ LÝ (`sl_sua_dat + sl_sua_huy`) — phần đó đã đi
//     tiếp sang OQC/giao, hạ xuống sẽ làm `con_sua` ÂM.
// ─────────────────────────────────────────────────────────────────────────────

const { withTransaction } = require('../../config/db');
const AppError = require('../../utils/AppError');
const { maTemUngVien, temCode } = require('../../utils/temPrefix');
const { guiPhanLoaiLoi, tenDangNhap, dsMaLoi } = require('../../utils/erpApiChung');
const { capIdMes } = require('../../utils/idMes');
const { laMaTemErp, ghiChuaCoMaErp } = require('../../utils/erpGhiInTem');
const erpHuy = require('../../utils/erpHuy');
const sockets = require('../../sockets');
const repo = require('./phanloailoi.repository');
const qualityRepo = require('./quality.repository');

const soNguyen = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
};

// PHÂN LOẠI LẠI SAU OQC TRẢ VỀ (02/12/2026; từ 03/12 cờ chép từ lần OQC trả về KCS khi KCS kiểm lại ra hư — `recordKcs`): gắn lý do ·
//   lỗi OQC (`checklist_list`) · người / giờ của cờ `qc_tra_ve` 'OQC_PLL' chưa xử lý vào dòng (`tra_ve`)
//   ⇒ FE dựng khối "OQC trả về" trên đầu + badge. Cờ tắt khi lưu phân loại (`luu`).
async function ganTraVe(ds) {
  const ids = ds.filter((r) => r && r.oqc_tra_ve && r.tem_id).map((r) => r.tem_id);
  if (!ids.length) return;
  const rm = await qualityRepo.activeReturnsMap('OQC_PLL', ids);
  ds.forEach((r) => { if (rm[r.tem_id]) r.tra_ve = rm[r.tem_id]; });
}

// + badge công đoạn của phần in 2 công đoạn dưới mã tem (30/11/2026, `ganCongDoan` — theo `tem_id` + `ma_phan`).
async function danhSach(q) {
  const kq = await repo.listTheoNgay(q);
  const ds = Array.isArray(kq) ? kq : (kq && (kq.items || kq.rows));
  if (Array.isArray(ds)) { await ganCongDoan(ds); await ganTraVe(ds); }
  return kq;
}

// Quét mã vạch / gõ tay → trả thông tin tem + phiếu đã có (nếu có).
// ⚠ `maTemUngVien` thử ĐÚNG NGUYÊN VĂN trước rồi mới tới mã gốc suy ra — bắt buộc từ 06/09/2026 vì
//   tem 17/13 nay có mã RIÊNG của ERP, không còn suy được từ mã tem 15 (xem `utils/temPrefix.js`).
async function traTem(code) {
  const ds = maTemUngVien(code);
  if (!ds.length) throw new AppError('Chưa nhập mã tem', { status: 422, errorCode: 'NO_CODE' });
  const tem = await repo.timTemDePhanLoai(ds);
  if (!tem) throw new AppError(`Không tìm thấy tem "${code}"`, { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai === 'HUY') throw new AppError(`Tem ${tem.ma_tem} đã bị HỦY`, { status: 409, errorCode: 'TEM_HUY' });
  const phieu = await repo.getPhieuTheoTem(tem.tem_id);
  await ganTraVe([tem]);
  return { tem, phieu };
}

async function chiTiet(temId) {
  const tem = await repo.timTemDePhanLoai(temId);
  if (tem) await ganTraVe([tem]);
  return { tem, phieu: await repo.getPhieuTheoTem(temId) };
}

// ─── LƯU PHIẾU ───────────────────────────────────────────────────────────────
async function luu(temId, { dong = [], ghiChu = '' } = {}, actorId) {
  const rows = (Array.isArray(dong) ? dong : [])
    .map((d) => ({ ...d, soLuongSua: soNguyen(d.soLuongSua), soLuongHuy: soNguyen(d.soLuongHuy) }))
    .filter((d) => d.loaiLoiId && (d.soLuongSua > 0 || d.soLuongHuy > 0));
  if (!rows.length) throw new AppError('Chưa nhập dòng lỗi nào có số lượng', { status: 422, errorCode: 'NO_ROW' });

  const sd = await qualityRepo.getTemLedger(temId);
  if (!sd) throw new AppError('Không tìm thấy tem', { status: 404, errorCode: 'NOT_FOUND' });

  const slHu = Number(sd.sl_kcs_sua || 0) + Number(sd.sl_kcs_huy || 0);
  if (slHu <= 0) {
    throw new AppError('Tem này KCS chưa ghi nhận số lượng hư nào — không có gì để phân loại', { status: 409, errorCode: 'KHONG_CO_HU' });
  }

  const tongSua = rows.reduce((s, d) => s + d.soLuongSua, 0);
  const tongHuy = rows.reduce((s, d) => s + d.soLuongHuy, 0);
  if (tongSua + tongHuy !== slHu) {
    throw new AppError(
      `Tổng sửa + hủy (${tongSua} + ${tongHuy} = ${tongSua + tongHuy}) phải bằng đúng SL hư KCS đã ghi (${slHu})`,
      { status: 422, errorCode: 'LECH_TONG' }
    );
  }

  // Phần SỬA đã xử lý xong thì không được hạ dưới nó (nếu không `con_sua` âm).
  const daXuLySua = Number(sd.sl_sua_dat || 0) + Number(sd.sl_sua_huy || 0);
  if (tongSua < daXuLySua) {
    throw new AppError(
      `Đã sửa xong ${daXuLySua} pcs của tem này rồi — tổng SỬA không được nhỏ hơn ${daXuLySua}`,
      { status: 409, errorCode: 'DA_SUA_ROI' }
    );
  }
  // Nhận sửa (mig 132, `utils/choSua.js`): tổ sửa đã nhận bao nhiêu thì tổng SỬA không được nhỏ hơn số đó.
  const [so] = await qualityRepo.soSuaCuaTem([temId]);
  const daNhan = so && so.sl_nhan_sua != null ? Number(so.da_nhan) || 0 : 0;
  if (tongSua < daNhan) {
    throw new AppError(
      `Tổ sửa đã nhận ${daNhan} pcs của tem này — tổng SỬA không được nhỏ hơn ${daNhan} (hủy lượt nhận sửa ở Hệ thống › Chờ nhận sửa trước)`,
      { status: 409, errorCode: 'DA_NHAN_SUA' }
    );
  }

  await withTransaction(async (client) => {
    const phieuId = await repo.upsertPhieuTx(
      client, temId, { ghiChu, slHu, slSua: tongSua, slHuy: tongHuy }, actorId
    );
    await repo.replaceChiTietTx(client, phieuId, rows, actorId);
    await repo.datChiaSuaHuyTx(client, temId, { sua: tongSua, huy: tongHuy }, actorId);
    // Trạng thái tem = công đoạn kém tiến độ nhất còn hàng — phải tính lại vì `con_sua` vừa đổi.
    await qualityRepo.recomputeTemStageMany(client, [temId], actorId);
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('tem', $1, 'PHAN_LOAI_LOI', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
      [String(temId),
        JSON.stringify({ sl_kcs_sua: sd.sl_kcs_sua, sl_kcs_huy: sd.sl_kcs_huy }),
        JSON.stringify({ sl_kcs_sua: tongSua, sl_kcs_huy: tongHuy, sl_hu: slHu, so_dong: rows.length, ghi_chu: ghiChu || null }),
        actorId]
    );
  });
  // Phân loại lại xong phần OQC trả về (02/12/2026) ⇒ tắt cờ 'OQC_PLL' ⇒ phần sửa vào Chờ nhận sửa (`utils/choSua.js`), tem rời
  //   khối "OQC trả về". Σ phiếu = toàn bộ hư hiện tại (chặn `LECH_TONG` ở trên) ⇒ phần trả về chắc chắn đã nằm trong phiếu.
  await qualityRepo.resolveReturns('OQC_PLL', temId);
  sockets.emit('quality:updated', { temId, stage: 'PHAN_LOAI_LOI' });

  // ─── ĐẨY SANG ERP (API `ERP_GUI_PHAN_LOAI_LOI`, 04/09/2026) ────────────────
  // ⚠⚠ CỐ Ý KHÔNG `await`: phiếu đã ghi xong vào MES rồi, ERP chỉ là bên nhận tin. Timeout 10s × 3
  //   lần ⇒ xấu nhất ~33s — chặn response từng ấy là hỏng thao tác của người phân loại.
  //   `guiPhanLoaiLoi` không bao giờ ném lỗi; hỏng thì đã có vết ở *Cài đặt API > Lịch sử*.
  guiErpPhanLoaiLoi(temId, { rows, tongSua, tongHuy, slHu, ghiChu }, actorId);

  return { tem_id: temId, tong_sua: tongSua, tong_huy: tongHuy, sl_hu: slHu };
}

// Dựng payload rồi bắn sang ERP. Tách hàm riêng để `luu` không phình và để chỗ này chịu trách nhiệm
// đọc thêm dữ liệu mô tả (mã tem / mã lỗi / tên biện pháp) mà bảng chi tiết chỉ lưu id.
// ⚠ Bọc try/catch toàn bộ: kể cả câu đọc dữ liệu mô tả hỏng cũng KHÔNG được kéo theo lỗi cho `luu`.
// IDMES của lần gửi phân loại lỗi gần nhất của tem (thành công hoặc lỗi) mà CHƯA bị báo hủy sang ERP; không có ⇒ null.
async function idMesPhanLoaiCu(temId) {
  const { query } = require('../../config/db');
  const { rows } = await query(
    `SELECT a.gia_tri_moi->>'id_mes' AS idm FROM audit_log a
      WHERE a.ten_bang = 'tem' AND a.id_ban_ghi = $1 AND a.hanh_dong IN ('ERP_GUI_PHAN_LOAI_LOI', 'ERP_GUI_PHAN_LOAI_LOI_LOI')
        AND a.gia_tri_moi->>'id_mes' ~ '^[0-9]+$'
        AND NOT EXISTS (SELECT 1 FROM audit_log h WHERE h.ten_bang = 'erp_api' AND h.id_ban_ghi = $1 AND h.hanh_dong IN ('ERP_GUI_HUY_IDMES', 'ERP_GUI_HUY_IDMES_LOI')
                         AND h.gia_tri_moi->'gui'->>'IDMES' = a.gia_tri_moi->>'id_mes')
      ORDER BY a.thoi_gian DESC LIMIT 1`.replace(/\s+/g, ' '), [String(temId)]);
  return rows[0] ? Number(rows[0].idm) : null;
}

async function guiErpPhanLoaiLoi(temId, { rows }, actorId) {
  try {
    const ct = await repo.chiTietGuiErp(temId, rows);
    if (!ct) return;
    const dsLoi = dsMaLoi(ct.dong, ct.sl_kcs_dat);
    if (!dsLoi) {
      console.warn(`[gui-erp-phan-loai-loi] ⏭ Tem ${ct.ma_tem}: không dòng nào có MÃ LỖI — bỏ qua lời gọi ERP`);
      return;
    }
    // Chờ có mã tem ERP cấp mới gửi (30/09/2026) — `Maquet` = mã tem đổi tiền tố 16, tem mã MES thì ERP không biết.
    if (!laMaTemErp(ct.ma_tem)) {
      await ghiChuaCoMaErp('ERP_GUI_PHAN_LOAI_LOI', { idBanGhi: temId, maTem: ct.ma_tem, actorId });
      return;
    }
    // ⚠ 23/11/2026: lưu lại phiếu (sửa phân loại) ⇒ DÙNG LẠI IDMES của lần gửi trước của tem — proc ERP ghi theo IDMes
    //   (cùng IDMes ⇒ xóa phiếu cũ rồi tạo lại); xin IDMES mới mỗi lần lưu làm ERP ra 2 phiếu cho 1 tem (đo prod 23/11: 5 tem).
    //   IDMES đã báo hủy (Hủy phân loại lỗi) ⇒ xin số mới.
    const idMes = (await idMesPhanLoaiCu(temId)) ?? await capIdMes('gui-erp-phan-loai-loi');
    if (idMes == null) return;
    await guiPhanLoaiLoi({
      IDMes: String(idMes),
      Ngayct: ct.ngay_phan_loai,
      nhanvien: await tenDangNhap(actorId),
      // ⚠ Người phân loại quét NHÃN HÀNG LỖI (tiền tố `16`), không phải mã tem in (`15`) — người dùng
      //   chốt 16/09/2026. DB vẫn lưu mã gốc; chỉ chuỗi GỬI ERP mang tiền tố công đoạn.
      Maquet: temCode(ct.ma_tem, 16),
      DsMaloi: dsLoi,
    }, { temId, actorId });
  } catch (e) {
    console.error(`[gui-erp-phan-loai-loi] ✗ Không gửi được (tem ${temId}): ${e.message}`);
  }
}

// ─── Danh mục biện pháp xử lý ────────────────────────────────────────────────
const dsBienPhap = (q) => repo.listBienPhap(q);

// ─── HỦY PHÂN LOẠI LỖI (14/10/2026) ─────────────────────────────────────────
// Đưa tem về "CHƯA phân loại": xóa phiếu + chi tiết, đặt lại phần chia sửa / hủy như TRƯỚC lần phân loại đầu
// của đợt này (`repo.chiaTruocPhanLoai`; không tra được ⇒ toàn bộ hư về SỬA — đúng trạng thái KCS để lại),
// rồi báo ERP hủy các phiếu phân loại lỗi đã gửi (`utils/erpHuy.js` — mỗi lần lưu là 1 IDMES).
// ⚠ Bất biến sổ cái như `luu`: tổng hư không đổi (`con_kcs` giữ nguyên), và phần SỬA sau khi hủy không được
//   nhỏ hơn phần ĐÃ SỬA XONG (`sl_sua_dat + sl_sua_huy`) — nếu không `con_sua` âm.
async function huy(temId, lyDo, actorId) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do hủy phân loại lỗi', { status: 422, errorCode: 'NO_LY_DO' });
  const sd = await qualityRepo.getTemLedger(temId);
  if (!sd) throw new AppError('Không tìm thấy tem', { status: 404, errorCode: 'NOT_FOUND' });
  const phieu = await repo.getPhieuTheoTem(temId);
  if (!phieu) {
    throw new AppError('Tem này chưa có phiếu phân loại lỗi — không có gì để hủy', { status: 409, errorCode: 'CHUA_PHAN_LOAI' });
  }

  const mocTruoc = await repo.mocHuyGanNhat(temId);
  const slHu = Number(sd.sl_kcs_sua || 0) + Number(sd.sl_kcs_huy || 0);
  const goc = await repo.chiaTruocPhanLoai(temId, mocTruoc);
  // Số gốc chỉ dùng được khi TỔNG HƯ chưa đổi từ đó tới giờ (KCS kiểm thêm lượt ⇒ lệch ⇒ dồn hết về SỬA).
  const dich = goc && goc.sua + goc.huy === slHu ? goc : { sua: slHu, huy: 0 };
  // ⚠ 25/10/2026 (người dùng chốt): tem đã có lượt Sửa ĐƯỢC XÁC NHẬN (còn hiệu lực) thì KHÔNG hủy phân loại
  //   lỗi — phải hủy xác nhận Sửa trước (hủy xác nhận đảo `sl_sua_dat/huy` về 0 ⇒ lúc đó mới hủy được).
  //   Bản cũ chỉ chặn khi phần sửa sau hủy < phần đã sửa (`DA_SUA_ROI`).
  const daXuLySua = Number(sd.sl_sua_dat || 0) + Number(sd.sl_sua_huy || 0);
  if (daXuLySua > 0) {
    throw new AppError(`Tem này đã xác nhận sửa ${daXuLySua} pcs — hủy xác nhận Sửa trước rồi mới hủy phân loại lỗi`,
      { status: 409, errorCode: 'DA_XAC_NHAN_SUA' });
  }
  // Nhận sửa (mig 132): đã nhận sửa (chưa sửa) ⇒ hủy lượt nhận trước — không thì hàng đang ở màn Sửa mà phiếu đã mất.
  const [so] = await qualityRepo.soSuaCuaTem([temId]);
  if (so && so.sl_nhan_sua != null && (Number(so.da_nhan) || 0) > 0) {
    throw new AppError(`Tổ sửa đã nhận ${so.da_nhan} pcs của tem này — hủy lượt nhận sửa (Hệ thống › Chờ nhận sửa) trước rồi mới hủy phân loại lỗi`,
      { status: 409, errorCode: 'DA_NHAN_SUA' });
  }

  await withTransaction(async (client) => {
    await repo.xoaPhieuTx(client, phieu.id);
    await repo.datChiaSuaHuyTx(client, temId, dich, actorId);
    await qualityRepo.recomputeTemStageMany(client, [temId], actorId);
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('tem', $1, 'HUY_PHAN_LOAI_LOI', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`.replace(/\s+/g, ' '),
      [String(temId),
        JSON.stringify({
          sl_kcs_sua: sd.sl_kcs_sua, sl_kcs_huy: sd.sl_kcs_huy, ghi_chu: phieu.ghi_chu || null,
          dong: (phieu.dong || []).map((d) => ({
            loai_loi_id: d.loai_loi_id, ma_loi: d.ma_loi, bien_phap_id: d.bien_phap_id || null,
            so_luong_sua: d.so_luong_sua, so_luong_huy: d.so_luong_huy, ghi_chu: d.ghi_chu || null,
          })),
        }),
        JSON.stringify({ sl_kcs_sua: dich.sua, sl_kcs_huy: dich.huy, sl_hu: slHu, ly_do: ly, ma_tem: sd.ma_tem || null }),
        actorId]
    );
  });

  // Báo ERP hủy MỌI phiếu phân loại lỗi đã gửi của đợt này (chỉ các lượt gửi SAU lần hủy trước) — chạy ngầm.
  erpHuy.baoHuyNgam('PHAN_LOAI_LOI', temId, {
    lyDo: ly, actorId, maHien: sd.ma_tem ? temCode(sd.ma_tem, 16) : null, tu: mocTruoc,
  });
  sockets.emit('quality:updated', { temId, stage: 'PHAN_LOAI_LOI', huy: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: temId, ma_tem: sd.ma_tem || null, sl_hu: slHu, sl_kcs_sua: dich.sua, sl_kcs_huy: dich.huy };
}

// ─── MỞ LẠI PHÂN LOẠI LỖI ĐÃ HỦY (25/11/2026, người dùng: "kcs, phân loại lỗi, sửa khi hủy vẫn cho mở lại được") ─────────
// Tab ở *Hệ thống › Hủy lệnh xác nhận*. Mở lại = LƯU LẠI ĐÚNG phiếu đã hủy từ ảnh chụp ở dòng `HUY_PHAN_LOAI_LOI` (ghi chú +
//   các dòng mã lỗi / biện pháp / SL sửa / SL hủy) bằng CHÍNH `luu` ⇒ cùng mọi chốt chặn (Σ = SL hư hiện tại, không hạ dưới
//   phần đã sửa / đã nhận sửa), ghi đè chia sửa / hủy, gửi ERP SU6 (IDMES cũ đã báo hủy ⇒ số mới). Chỉ lần hủy là sự kiện
//   phân loại CUỐI của tem + tem chưa phân loại lại (`repo.MO_DUOC_SQL`). Lý do bắt buộc; vết `MO_LAI_PHAN_LOAI_LOI`.
async function moLai(huyId, lyDo, actorId) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do mở lại', { status: 422, errorCode: 'NO_LY_DO' });
  const h = await repo.getHuyPhanLoai(huyId);
  if (!h) throw new AppError('Không tìm thấy lần hủy phân loại lỗi này', { status: 404, errorCode: 'NOT_FOUND' });
  if (!h.mo_duoc) {
    throw new AppError('Tem đã được phân loại lại / mở lại sau lần hủy này — không mở lại được', { status: 409, errorCode: 'DA_PHAN_LOAI_LAI' });
  }
  const anh = h.gia_tri_cu || {};
  const dong = (Array.isArray(anh.dong) ? anh.dong : []).map((d) => ({
    loaiLoiId: d.loai_loi_id, bienPhapId: d.bien_phap_id || null,
    soLuongSua: d.so_luong_sua, soLuongHuy: d.so_luong_huy, ghiChu: d.ghi_chu || null,
  }));
  if (!dong.length) {
    throw new AppError('Phiếu đã hủy không có dòng mã lỗi nào — phân loại lại ở màn Phân loại lỗi', { status: 409, errorCode: 'KHONG_CO_DONG' });
  }
  const temId = h.tem_id;
  const tem = await qualityRepo.getTemLedger(temId);
  if (!tem) throw new AppError('Không tìm thấy tem', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai === 'HUY') throw new AppError(`Tem ${tem.ma_tem} đã bị hủy — không mở lại được`, { status: 409, errorCode: 'TEM_HUY' });
  const kq = await luu(temId, { dong, ghiChu: anh.ghi_chu || '' }, actorId); // ném 422 LECH_TONG khi SL hư đã đổi
  const { query } = require('../../config/db');
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, 'MO_LAI_PHAN_LOAI_LOI', $2::jsonb, $3, clock_timestamp(), $3)`.replace(/\s+/g, ' '),
    [String(temId), JSON.stringify({ huy_audit_id: h.id, huy_luc: h.thoi_gian, ly_do: ly, ma_tem: tem.ma_tem, so_dong: dong.length }), actorId]);
  return { ...kq, ma_tem: tem.ma_tem };
}
const listMoLai = (q) => repo.listDaHuyPhanLoai(q);

async function taoBienPhap(d, actorId) {
  const ma = String(d.maBienPhap || '').trim().toUpperCase();
  if (!ma || !String(d.tenBienPhap || '').trim()) {
    throw new AppError('Thiếu mã hoặc tên biện pháp', { status: 422, errorCode: 'VALIDATION_ERROR' });
  }
  if (await repo.existsMaBienPhap(ma)) throw new AppError(`Mã "${ma}" đã tồn tại`, { status: 409, errorCode: 'MA_TRUNG' });
  const id = await repo.createBienPhap({ ...d, maBienPhap: ma }, actorId);
  return { id };
}

const suaBienPhap = (id, d, actorId) => repo.updateBienPhap(id, d, actorId);
const doiTrangThaiBienPhap = (id, active, actorId) => repo.setBienPhapActive(id, active, actorId);

module.exports = {
  danhSach, traTem, chiTiet, luu, huy, moLai, listMoLai,
  dsBienPhap, taoBienPhap, suaBienPhap, doiTrangThaiBienPhap,
  guiErpPhanLoaiLoi, // export để kiểm thực payload + gửi lại bằng tay khi ERP lỗi
};

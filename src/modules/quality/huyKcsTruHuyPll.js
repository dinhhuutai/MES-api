'use strict';

// ─── HỦY LƯỢT KCS CÓ HƯ MÀ PHÂN LOẠI LỖI ĐÃ CHUYỂN SANG HỦY (11/12/2026, người dùng chốt — ca tem 152608089561) ─────────
// Hủy xác nhận KCS mặc định trừ phần hư của lượt vào phần SỬA (`sl_kcs_sua`). Nhưng Phân loại lỗi có thể đã chia lại phần hư
//   đó sang HỦY (`sl_kcs_huy`), còn phần sửa thì đã nhận / sửa xong hết ⇒ trừ vào sửa sẽ hạ sửa dưới phần đã xử lý ⇒ bị chặn
//   `CONSUMED_SUA`, không còn đường nào trong app trừ gỡ cả chuỗi OQC → Sửa → Nhận sửa → PLL → KCS.
// Luật: phần sửa của lượt KHÔNG trừ được (vì sẽ hạ sửa dưới SÀN = max(đã sửa xong, đã nhận sửa)) ⇒ TRỪ VÀO PHẦN HỦY của phiếu PLL:
//   · `x` = phần trừ sang hủy = min(sửa của lượt, sàn − (sửa hiện tại − sửa của lượt)); còn lại trừ sửa như cũ.
//   · Sổ cái tem: sửa −= (sửa lượt − x) · hủy −= (hủy lượt + x) · đạt / chênh đảo như cũ.
//   · Phiếu PLL: bớt đúng các số đó trên các dòng (từ dòng CUỐI lên), dòng về 0 / 0 thì bỏ; đầu phiếu ghi lại SL hư / sửa / hủy.
//     Chỉ áp khi phiếu KHỚP sổ cái (Σ sửa = `sl_kcs_sua`, Σ hủy = `sl_kcs_huy`) — lệch thì không đoán, chặn như cũ.
//   · ERP: gửi lại phân loại lỗi CÙNG IDMES (proc ghi đè phiếu) RỒI báo hủy phiếu kiểm phẩm (Sh6) của lượt.
//   · Vết: dấu `HUY_XAC_NHAN` của lượt mang `tru_huy_pll` (x, số đã trừ, ảnh phiếu trước / sau) + dòng `tem`
//     `PHAN_LOAI_LOI_TRU_HUY_KCS`. Lượt hủy kiểu này KHÔNG mở lại tự động (`moLaiKcs` chặn) — kiểm lại ở màn KCS.
// Dùng ở `quality.service.cancelKcs` và script `scripts/huyKcsTruHuyPll.js`. Module này chỉ dựa vào hàm repo đã có.

const AppError = require('../../utils/AppError');
const erpHuy = require('../../utils/erpHuy');
const pllRepo = require('./phanloailoi.repository');
const repo = require('./quality.repository');

const N = (v) => Number(v) || 0;
const AUDIT_PHIEU = 'PHAN_LOAI_LOI_TRU_HUY_KCS';

// Sàn của phần SỬA: đã sửa xong (đạt + hủy) và đã nhận sửa (mig 132 — `soSuaCuaTem`, không có cột ⇒ 0).
async function sanSua(tem, client) {
  const daXuLy = N(tem.sl_sua_dat) + N(tem.sl_sua_huy);
  const [so] = await repo.soSuaCuaTem([tem.id || tem.tem_id], client);
  const daNhan = so && so.sl_nhan_sua != null ? N(so.da_nhan) : 0;
  return { daXuLy, daNhan, san: Math.max(daXuLy, daNhan) };
}

const anhPhieu = (phieu) => (phieu ? {
  id: phieu.id, ghi_chu: phieu.ghi_chu || null,
  dong: (phieu.dong || []).map((d) => ({
    loai_loi_id: d.loai_loi_id, ma_loi: d.ma_loi || null, bien_phap_id: d.bien_phap_id || null,
    so_luong_sua: N(d.so_luong_sua), so_luong_huy: N(d.so_luong_huy), ghi_chu: d.ghi_chu || null,
  })),
} : null);

// Bớt `giam` khỏi cột `cot` của các dòng, từ dòng cuối lên. Trả false nếu không đủ.
function botDong(dong, cot, giam) {
  let con = giam;
  for (let i = dong.length - 1; i >= 0 && con > 0; i -= 1) {
    const bot = Math.min(dong[i][cot], con);
    dong[i][cot] -= bot;
    con -= bot;
  }
  return con === 0;
}

// Lập kế hoạch (CHỈ ĐỌC). `luot` = { sua, huy } của lượt KCS (sửa = kiểm − đạt − hủy). `tem` = sổ cái tem (sl_kcs_sua,
//   sl_kcs_huy, sl_sua_dat, sl_sua_huy). `phieu` = `pllRepo.getPhieuTheoTem`. Trả:
//   · null — không cần luật này (trừ sửa như cũ vẫn không hạ dưới sàn);
//   · { ap: false, ly_do } — cần mà không áp được;
//   · { ap: true, x, sua, huy, dong, tong } — `sua` / `huy` = số trừ khỏi sổ cái, `dong` = dòng phiếu mới (bỏ dòng 0/0).
function lapKeHoach({ luot, tem, phieu, san }) {
  const sua = N(luot.sua);
  const huy = N(luot.huy);
  const suaSau = N(tem.sl_kcs_sua) - sua;
  if (suaSau >= san) return null;
  const x = san - suaSau;
  if (x > sua) return { ap: false, ly_do: 'Phần sửa đã xử lý nhiều hơn phần hư còn lại kể cả khi trừ hết vào hủy' };
  if (!phieu) return { ap: false, ly_do: 'Tem chưa có phiếu phân loại lỗi' };
  const dong = (phieu.dong || []).map((d) => ({
    loaiLoiId: d.loai_loi_id, bienPhapId: d.bien_phap_id || null, maLoi: d.ma_loi || null,
    soLuongSua: N(d.so_luong_sua), soLuongHuy: N(d.so_luong_huy), ghiChu: d.ghi_chu || null,
  }));
  const tongSua = dong.reduce((s, d) => s + d.soLuongSua, 0);
  const tongHuy = dong.reduce((s, d) => s + d.soLuongHuy, 0);
  if (tongSua !== N(tem.sl_kcs_sua) || tongHuy !== N(tem.sl_kcs_huy)) {
    return { ap: false, ly_do: `Phiếu phân loại lỗi (sửa ${tongSua} · hủy ${tongHuy}) lệch sổ cái tem (sửa ${N(tem.sl_kcs_sua)} · hủy ${N(tem.sl_kcs_huy)})` };
  }
  const truSua = sua - x;
  const truHuy = huy + x;
  if (truHuy > tongHuy) {
    return { ap: false, ly_do: `Phiếu phân loại lỗi chỉ có ${tongHuy} pcs hủy, cần trừ ${truHuy}` };
  }
  if (!botDong(dong, 'soLuongSua', truSua) || !botDong(dong, 'soLuongHuy', truHuy)) {
    return { ap: false, ly_do: 'Không đủ số trên các dòng phiếu phân loại lỗi để trừ' };
  }
  const con = dong.filter((d) => d.soLuongSua > 0 || d.soLuongHuy > 0);
  return {
    ap: true, x, sua: truSua, huy: truHuy, dong: con,
    tong: { sua: tongSua - truSua, huy: tongHuy - truHuy, hu: tongSua - truSua + tongHuy - truHuy },
  };
}

// Đọc + lập kế hoạch cho 1 lượt KCS (ngoài transaction). `r` = `repo.getCancelKcsRow`.
async function docKeHoach(r) {
  const luot = { sua: N(r.so_luong_kiem) - N(r.so_luong_dat) - N(r.so_luong_huy), huy: N(r.so_luong_huy) };
  const tem = { id: r.tem_id, sl_kcs_sua: r.sl_kcs_sua, sl_kcs_huy: r.sl_kcs_huy, sl_sua_dat: r.sl_sua_dat, sl_sua_huy: r.sl_sua_huy };
  const { san, daXuLy } = await sanSua(tem);
  const phieu = await pllRepo.getPhieuTheoTem(r.tem_id);
  return { luot, san, daXuLy, phieu, kh: lapKeHoach({ luot, tem, phieu, san }) };
}

// Ghi trong transaction (sau khi khóa tem): KIỂM LẠI kế hoạch trên số vừa khóa — khác ⇒ ném `DA_DOI`.
//   Ghi phiếu PLL (đầu phiếu + dòng; hết dòng ⇒ xóa phiếu) + dòng vết `tem`. Sổ cái tem do nơi gọi trừ (`addKcsLedger`).
async function apDungPhieuTx(client, { r, luot, kh, phieu, actorId }) {
  const sd = await repo.getTemLedger(r.tem_id, { client, khoa: true });
  if (!sd || sd.trang_thai === 'HUY') throw new AppError(`Tem ${r.ma_tem} đã bị hủy`, { status: 409, errorCode: 'TEM_HUY' });
  const { san } = await sanSua(sd, client);
  const phieuMoi = await pllRepo.getPhieuTheoTem(r.tem_id);
  const lai = lapKeHoach({ luot, tem: sd, phieu: phieuMoi, san });
  if (!lai || !lai.ap || lai.x !== kh.x || lai.sua !== kh.sua || lai.huy !== kh.huy
    || JSON.stringify(lai.dong) !== JSON.stringify(kh.dong)) {
    throw new AppError('Số liệu tem / phiếu phân loại lỗi vừa đổi — tải lại rồi hủy lại', { status: 409, errorCode: 'DA_DOI' });
  }
  if (kh.dong.length) {
    const phieuId = await pllRepo.upsertPhieuTx(client, r.tem_id,
      { ghiChu: phieu.ghi_chu || '', slHu: kh.tong.hu, slSua: kh.tong.sua, slHuy: kh.tong.huy }, actorId);
    await pllRepo.replaceChiTietTx(client, phieuId, kh.dong, actorId);
  } else {
    await pllRepo.xoaPhieuTx(client, phieu.id);
  }
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('tem', $1, $2, $3::jsonb, $4::jsonb, $5, clock_timestamp(), $5)`.replace(/\s+/g, ' '),
    [String(r.tem_id), AUDIT_PHIEU,
      JSON.stringify({ sl_kcs_sua: sd.sl_kcs_sua, sl_kcs_huy: sd.sl_kcs_huy, phieu: anhPhieu(phieu) }),
      JSON.stringify({ kcs_id: r.id, ma_tem: r.ma_tem, x: kh.x, tru_sua: kh.sua, tru_huy: kh.huy,
        sl_kcs_sua: N(sd.sl_kcs_sua) - kh.sua, sl_kcs_huy: N(sd.sl_kcs_huy) - kh.huy, xoa_phieu: !kh.dong.length,
        dong: kh.dong.map((d) => ({ ma_loi: d.maLoi, so_luong_sua: d.soLuongSua, so_luong_huy: d.soLuongHuy })) }),
      actorId]);
}

// Phần ghi vào dấu `HUY_XAC_NHAN` của lượt (`logCancelQc` … them).
const vetHuy = (kh, phieu) => ({
  tru_huy_pll: { x: kh.x, tru_sua: kh.sua, tru_huy: kh.huy, phieu_cu: anhPhieu(phieu),
    dong_moi: kh.dong.map((d) => ({ ma_loi: d.maLoi, so_luong_sua: d.soLuongSua, so_luong_huy: d.soLuongHuy })) },
});

// ERP SAU khi ghi xong (tuần tự, không ném lỗi): gửi lại PLL cùng IDMES (hết dòng ⇒ báo hủy phiếu PLL) RỒI báo hủy Sh6 của lượt.
//   `require` muộn `phanloailoi.service` (tránh vòng nạp). Trả kết quả để script in ra.
async function guiErpSau({ r, kh, lyDo, actorId }) {
  const kq = {};
  try {
    if (kh.dong.length) {
      const pll = require('./phanloailoi.service');
      await pll.guiErpPhanLoaiLoi(r.tem_id, { rows: kh.dong }, actorId);
      kq.pll = 'đã gửi lại (xem Cài đặt API › Lịch sử)';
    } else {
      kq.pll = await erpHuy.baoHuy('PHAN_LOAI_LOI', r.tem_id, { lyDo, actorId, maHien: r.ma_tem });
    }
  } catch (e) { kq.pll = `lỗi: ${e.message}`; }
  try {
    kq.kcs = await erpHuy.baoHuy('KCS', r.id, { lyDo, actorId, maHien: r.ma_tem });
  } catch (e) { kq.kcs = `lỗi: ${e.message}`; }
  return kq;
}

module.exports = { lapKeHoach, docKeHoach, apDungPhieuTx, vetHuy, guiErpSau, AUDIT_PHIEU };

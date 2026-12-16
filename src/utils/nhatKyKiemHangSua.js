'use strict';

// ─── NHẬT KÝ KIỂM HÀNG SỬA (Excel của trang Báo cáo sửa hàng, khuôn tờ ERP cùng tên) — hàm THUẦN ─────────────────────
// Dữ liệu thô: `modules/production/nhatKyKiemHangSua.js`. 1 dòng / TEM GỐC, gồm:
//   · tem có lượt XÁC NHẬN SỬA (người làm, chưa hủy xác nhận) trong kỳ (ngày SX 06:00 → 06:00), và
//   · tem CÒN TỒN chưa xác nhận sửa tới hết kỳ (đã phân loại lỗi) — kể cả tồn từ trước kỳ.
// Cột (khớp tờ ERP mẫu: tem phân loại 27/11, nhận sửa + xác nhận 78/95 ngày 30/11 ⇒ Tồn đầu 95 · Đã sửa 95 · Nhận 95 · Đạt 78 · Tồn cuối 17):
//   TONG   = xác nhận trong kỳ (đạt + hủy) + còn tồn cuối kỳ            (phần tem phải sửa của kỳ)
//   SỬA    : Phải sửa = phần phân loại TRONG kỳ · Tồn đầu = TONG − Phải sửa · Đã sửa = xác nhận sửa trong kỳ (đạt + hủy) ·
//            Tồn cuối = chưa xác nhận sửa cuối kỳ (chờ nhận + đang sửa) — CÙNG luật khối Kết quả sửa của màn Báo cáo sửa hàng
//            (`utils/baoCaoSuaHang.suKienPhanLoai`, 16/12/2026) ⇒ Tồn đầu + Phải sửa − Đã sửa = Tồn cuối.
//   KIỂM   : Nhận = tem NHẬN SỬA TRONG kỳ · Đạt / Hủy = lượt xác nhận trong kỳ · Tồn cuối = đã nhận sửa mà chưa xác nhận ·
//            Tồn đầu = Tồn cuối + Đạt + Hủy − Nhận (16/12/2026, người dùng: "nhận / xác nhận từ mấy ngày trước thì phải nằm ở
//            Tồn đầu") ⇒ khớp Tồn đầu + Nhận − Đạt − Hủy = Tồn cuối. Nhận trong kỳ vượt phần đó (dữ liệu lệch) ⇒ cắt về.
//            Bảng `nhan_sua` chưa có (chưa bật Nhận sửa) ⇒ như cũ: Nhận = Đã sửa, Tồn đầu trống.
// Tồn CUỐI KỲ dựng LÙI từ sổ cái hiện tại (= còn sửa hiện nay + xác nhận sau kỳ − phân loại thêm sau kỳ) ⇒ kỳ chứa hôm nay
//   luôn bằng đúng sổ cái (màn Sửa + Chờ nhận sửa).
// Lượt do script "[HỆ THỐNG" dọn KHÔNG tính là xác nhận sửa (tem chỉ có lượt hệ thống ⇒ không lên dòng).
// Thời hạn giao = ngày phân loại lỗi + 2 ngày · Số ngày trễ = hạn giao − ngày xong (còn tồn ⇒ ngày cuối kỳ), ÂM = trễ.

const { dsThoCuaDong } = require('./thoIn');
const { nhomCuaLoai, NHOM } = require('./baoCaoSanXuat');
const { congNgay } = require('./khoangNgay');
const { mocKy } = require('./baoCaoSuaHang');

const GIO = 3600e3;
const SO_NGAY_HAN = 2;
const so = (v) => Number(v) || 0;
const duong = (v) => Math.max(0, so(v));
const ms = (v) => { const t = v == null ? NaN : Date.parse(v); return Number.isFinite(t) ? t : null; };
const mang = (v) => (Array.isArray(v) ? v : []);
// Ngày LỊCH giờ VN của 1 mốc (ô "Thời gian PL lỗi" của tờ ERP là ngày lịch).
const ngayVn = (t) => new Date(t + 7 * GIO).toISOString().slice(0, 10);
const cachNgay = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / (24 * GIO));
const TEN_NHOM = { ...Object.fromEntries(NHOM.map((n) => [n.key, n.label])), KHAC: 'Khác' };

function dungDong(r, { tu, den, denNgay }) {
  const luot = mang(r.sua).map((s) => ({ ...s, t: ms(s.tg), dat: duong(s.dat), huy: duong(s.huy) })).filter((s) => s.t != null);
  const trongKy = luot.filter((s) => s.t >= tu && s.t < den && !s.ht);
  const dat = trongKy.reduce((a, s) => a + s.dat, 0);
  const huy = trongKy.reduce((a, s) => a + s.huy, 0);
  const xlSau = luot.filter((s) => s.t >= den).reduce((a, s) => a + s.dat + s.huy, 0);

  // Mốc phân loại lỗi (audit, cũ → mới): phần SỬA của phiếu tại từng mốc.
  const pl = mang(r.pll).map((p) => ({ t: ms(p.tg), sua: duong(p.sua) })).filter((p) => p.t != null).sort((a, b) => a.t - b.t);
  if (!pl.length && ms(r.tg_pll) != null) pl.push({ t: ms(r.tg_pll), sua: duong(r.sl_kcs_sua) });
  const tai = (moc) => pl.filter((p) => p.t < moc).reduce((_, p) => p.sua, 0);
  const suaDau = tai(tu); const suaCuoi = tai(den); const suaNay = pl.length ? pl[pl.length - 1].sua : 0;

  const conNay = duong(so(r.sl_kcs_sua) - so(r.cho_pll) - so(r.sl_sua_dat) - so(r.sl_sua_huy));
  const daPhanLoai = pl.some((p) => p.t < den);
  const ton = daPhanLoai ? duong(conNay + xlSau - duong(suaNay - suaCuoi)) : 0;
  const tong = dat + huy + ton;
  if (!tong) return null;

  const phaiSua = Math.min(tong, duong(suaCuoi - suaDau));
  const chuaNhan = Math.min(ton, duong(r.cho_nhan) + duong(r.nhan_sau));
  const daSua = dat + huy;
  const tonCuoiKiem = ton - chuaNhan;
  const coNhanKy = r.nhan_ky != null;
  const nhanKiem = coNhanKy ? Math.min(duong(r.nhan_ky), tonCuoiKiem + dat + huy) : tong - chuaNhan;
  const kiemTonDau = coNhanKy ? tonCuoiKiem + dat + huy - nhanKiem : 0;
  const tgPll = pl.filter((p) => p.t < den && p.sua > 0).pop() || pl[0] || null;
  const ngayPll = tgPll ? ngayVn(tgPll.t) : null;
  const hanGiao = ngayPll ? congNgay(ngayPll, SO_NGAY_HAN) : null;
  const luotCuoi = trongKy[trongKy.length - 1];
  const ngayXong = ton > 0 || !luotCuoi ? denNgay : ngayVn(luotCuoi.t);
  const khacNhau = (ds) => [...new Set(ds.map((x) => String(x || '').trim()).filter(Boolean))];
  const nhom = nhomCuaLoai(r.ma_loai_chuyen);
  const dsTho = dsThoCuaDong(r);
  return {
    tem_id: r.tem_id, ma_tem: r.ma_tem, ma_lenh_san_xuat: r.ma_lenh_san_xuat || null,
    khach: r.khach || null, po: r.po || null, ma_hang: r.ma_hang || null, ma_phan: r.ma_phan || null,
    mau_vai: r.mau_vai || null, kich_vai: r.kich_vai || null, kich_phim: r.kich_phim || null,
    tinh_chat_in: r.tinh_chat_in || null, sldh: so(r.so_luong_don_hang) || null,
    ton_dau: tong - phaiSua, phai_sua: phaiSua, da_sua: daSua, ton_cuoi_sua: ton,
    kiem_ton_dau: kiemTonDau, nhan: nhanKiem, dat, huy, ton_cuoi_kiem: tonCuoiKiem, tong_ton: ton,
    nguoi_sua: khacNhau(trongKy.map((s) => s.nguoi_sua)).join(', ') || null,
    nhan_vien_kiem: khacNhau(trongKy.map((s) => s.nguoi_sua || s.nguoi)).join(', ') || null,
    tg_kiem: trongKy.map((s) => new Date(s.t).toISOString()),
    ngay_pll: ngayPll, han_giao: hanGiao, so_ngay_tre: hanGiao ? cachNgay(hanGiao, ngayXong) : null,
    ma_chuyen: r.ma_chuyen || null, ten_chuyen: r.ten_chuyen || null, nhom, ten_nhom: TEN_NHOM[nhom] || nhom,
    ca: r.ca || null, ngc: r.ngc || null, to: r.ma_to || null, tho: dsTho[0], tho_ds: dsTho.join(', '),
    ghi_chu: khacNhau(trongKy.map((s) => s.ghi_chu)).join(' · ') || null,
  };
}

const soTuNhien = (a, b) => String(a || '').localeCompare(String(b || ''), 'vi', { numeric: true, sensitivity: 'base' });

function dungNhatKyKiemHangSua({ tuNgay, denNgay, rows = [] }) {
  const ky = { ...mocKy(tuNgay, denNgay), denNgay };
  const items = rows.map((r) => dungDong(r, ky)).filter(Boolean)
    .sort((a, b) => soTuNhien(a.khach, b.khach) || soTuNhien(a.po, b.po) || soTuNhien(a.ma_hang, b.ma_hang)
      || soTuNhien(a.ma_phan, b.ma_phan) || soTuNhien(a.ma_tem, b.ma_tem));
  return { tu_ngay: tuNgay, den_ngay: denNgay, items };
}

module.exports = { dungNhatKyKiemHangSua, SO_NGAY_HAN };

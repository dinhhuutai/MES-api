'use strict';

const service = require('./quality.service');
const plService = require('./phanloailoi.service');
const nhanSuaService = require('./nhansua.service');
const asyncHandler = require('../../utils/asyncHandler');
const { ok } = require('../../utils/response');
const AppError = require('../../utils/AppError');
const { ngayHomNayVN } = require('../../utils/khoangNgay');
const { nhoDoc } = require('../../utils/cacheDoc');
const { thamSoLichSu } = require('../../utils/lichSuTim');

// Gom bộ lọc chung cho danh sách tem KCS/Sửa/OQC (có khoảng ngày ngayTu/ngayDen).
const candFilters = (q) => {
  const { search, khach, don, maHang, mauVai, kichVai, kichPhim, ngc, maChuyen, ngay, ngayTu, ngayDen } = q;
  return { search: search || '', filters: { khach, don, maHang, mauVai, kichVai, kichPhim, ngc, maChuyen, ngay, ngayTu, ngayDen } };
};

// Danh sách KCS / Sửa / OQC dùng chung kết quả giữa mọi người xem (`utils/cacheDoc.js` — ghi là hết hiệu lực ngay).
const dsTem = (nhom, ham) => asyncHandler(async (req, res) => {
  const f = candFilters(req.query);
  return ok(res, await nhoDoc(nhom, f, () => ham(f)));
});
const kcsCandidates = dsTem('quality.kcs', (f) => service.listKcsCandidates(f));
// Excel tồn chưa kiểm (khuôn ERP) — chỉ tải khi bấm xuất ⇒ không cache. `gomDangPhoi=0` ⇒ chỉ tem đã khô.
const kcsTonChuaKiem = asyncHandler(async (req, res) => ok(res, await service.tonChuaKiemKcs({
  ...candFilters(req.query), gomDangPhoi: String(req.query.gomDangPhoi ?? '1') !== '0',
  // 15/11/2026: TAT_CA | DA_KHO (đã phơi xong) | CHUA_KHO (chưa phơi xong) — có thì thắng `gomDangPhoi`.
  phoi: ['TAT_CA', 'DA_KHO', 'CHUA_KHO'].includes(String(req.query.phoi || '')) ? String(req.query.phoi) : null,
  // Lọc theo NGÀY CHỨNG TỪ của tem (hộp xuất Excel) — chỉ nhận đúng dạng YYYY-MM-DD.
  ctTu: /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.ctTu || '')) ? req.query.ctTu : null,
  ctDen: /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.ctDen || '')) ? req.query.ctDen : null,
  // Giờ (HH:MM) ghép với ngày CT — mốc tem = ngày CT + giờ in tem.
  gioTu: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.query.gioTu || '')) ? req.query.gioTu : null,
  gioDen: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.query.gioDen || '')) ? req.query.gioDen : null,
})));
const recordKcs = asyncHandler(async (req, res) =>
  ok(res, await service.recordKcs(req.params.temId, req.body, req.user.id), 'Đã ghi nhận KCS'));
const gopTem = asyncHandler(async (req, res) =>
  ok(res, await service.gopTem(req.body, req.user.id), 'Đã gộp tem'));

const suaCandidates = dsTem('quality.sua', (f) => service.listSuaCandidates(f));
// NHẬN SỬA (mig 132) — trang Hệ thống › Chờ nhận sửa + nút "Nhận sửa" ở màn Sửa.
const choNhanSua = dsTem('quality.sua-cho-nhan', (f) => nhanSuaService.listChoNhan(f));
const ngayHop = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
const lichSuNhanSua = asyncHandler(async (req, res) => {
  const tuNgay = ngayHop(req.query.tuNgay) || ngayHomNayVN();
  return ok(res, await nhanSuaService.lichSuNhan({
    tuNgay, denNgay: ngayHop(req.query.denNgay) || tuNgay, search: String(req.query.search || '').trim(),
    trangThai: ['SONG', 'HUY'].includes(req.query.trangThai) ? req.query.trangThai : '',
    moiNgay: req.query.moiNgay === '1' || req.query.moiNgay === 'true',
  }));
});
const moLaiNhanSua = asyncHandler(async (req, res) =>
  ok(res, await nhanSuaService.moLaiNhanSua(req.params.id, (req.body || {}).lyDo, req.user.id), 'Đã mở lại lượt nhận sửa'));
const nhanSua = asyncHandler(async (req, res) => {
  const r = await nhanSuaService.nhanSua(req.body || {}, req.user.id);
  return ok(res, r, `Đã nhận sửa ${r.so_tem} tem · ${r.tong_sl} pcs`);
});
const huyNhanSua = asyncHandler(async (req, res) =>
  ok(res, await nhanSuaService.huyNhanSua(req.params.id, (req.body || {}).lyDo, req.user.id), 'Đã hủy lượt nhận sửa'));
const recordSua = asyncHandler(async (req, res) =>
  ok(res, await service.recordSua(req.params.temId, req.body, req.user.id), 'Đã ghi nhận sửa'));

const oqcCandidates = dsTem('quality.oqc', (f) => service.listOqcCandidates(f));
const recordOqc = asyncHandler(async (req, res) =>
  ok(res, await service.recordOqc(req.params.temId, req.body, req.user.id), 'Đã ghi nhận OQC'));
const oqcReturn = asyncHandler(async (req, res) => {
  const r = await service.returnOqcToKcs(req.params.temId, req.body, req.user.id);
  return ok(res, r, `Đã trả tem về ${r.nguon === 'SUA' ? 'Sửa' : 'KCS'}`);
});

// Hủy xác nhận KCS / Sửa / OQC (lỡ xác nhận lộn / nhập sai số) — trang Hủy lệnh xác nhận
const todayD = () => ngayHomNayVN();
const cancelKcsList = asyncHandler(async (req, res) => ok(res, await service.listCancelKcs(req.query.date || todayD())));
const cancelSuaList = asyncHandler(async (req, res) => ok(res, await service.listCancelSua(req.query.date || todayD())));
const cancelOqcList = asyncHandler(async (req, res) => ok(res, await service.listCancelOqc(req.query.date || todayD())));
const cancelKcs = asyncHandler(async (req, res) =>
  ok(res, await service.cancelKcs(req.params.id, (req.body.lyDo || '').trim() || null, req.user.id), 'Đã hủy xác nhận KCS'));
const cancelSua = asyncHandler(async (req, res) =>
  ok(res, await service.cancelSua(req.params.id, (req.body.lyDo || '').trim() || null, req.user.id), 'Đã hủy xác nhận Sửa'));
const cancelOqc = asyncHandler(async (req, res) =>
  ok(res, await service.cancelOqc(req.params.id, (req.body.lyDo || '').trim() || null, req.user.id), 'Đã hủy xác nhận OQC'));
// Ghi nhận trả về cho lượt OQC đã xác nhận (03/12/2026).
const oqcGhiNhanTraVe = asyncHandler(async (req, res) => {
  const r = await service.ghiNhanTraVeLuotOqc(req.params.id, req.body || {}, req.user.id);
  return ok(res, r, `Đã ghi nhận ${r.so_lan} lần trả về`);
});

// MỞ LẠI lượt đã hủy xác nhận KCS / Sửa + phân loại lỗi đã hủy (25/11/2026) — trang Hủy lệnh xác nhận. Lý do bắt buộc (service).
//   Danh sách: `?date=` (ngày HỦY) hoặc `?search=` (mã tem / code phần, mọi ngày).
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idHopLe = (v) => { if (!RE_UUID.test(String(v || ''))) throw new AppError('Mã bản ghi không hợp lệ', { status: 422, errorCode: 'VALIDATION' }); return v; };
const qDaHuy = (q) => ({ date: q.date || todayD(), search: String(q.search || '').trim().slice(0, 60) });
const moLaiKcsList = asyncHandler(async (req, res) => ok(res, await service.listMoLaiKcs(qDaHuy(req.query))));
const moLaiSuaList = asyncHandler(async (req, res) => ok(res, await service.listMoLaiSua(qDaHuy(req.query))));
const moLaiKcs = asyncHandler(async (req, res) =>
  ok(res, await service.moLaiKcs(idHopLe(req.params.id), req.body && req.body.lyDo, req.user.id), 'Đã mở lại lượt KCS'));
const moLaiSua = asyncHandler(async (req, res) =>
  ok(res, await service.moLaiSua(idHopLe(req.params.id), req.body && req.body.lyDo, req.user.id), 'Đã mở lại lượt Sửa'));
const plMoLaiList = asyncHandler(async (req, res) => {
  const q = qDaHuy(req.query);
  ok(res, await plService.listMoLai({ ngay: q.date, search: q.search }));
});
const plMoLai = asyncHandler(async (req, res) =>
  ok(res, await plService.moLai(idHopLe(req.params.huyId), req.body && req.body.lyDo, req.user.id), 'Đã mở lại phân loại lỗi'));

// Xóa mềm TEM SỬA (mig 055) — tab "Hủy tem sửa" / "Mở lại tem sửa" ở trang Hủy lệnh xác nhận
const temSuaList = asyncHandler(async (req, res) => ok(res, await service.listTemSuaCancelable({ search: req.query.search || '' })));
const temSuaDeletedList = asyncHandler(async (req, res) => ok(res, await service.listTemSuaDeleted({ search: req.query.search || '' })));
const temSuaHuy = asyncHandler(async (req, res) => {
  const r = await service.huyTemSua(req.body.temIds || [], req.body.lyDo, req.user.id);
  return ok(res, r, `Đã hủy ${r.so_tem} tem sửa`);
});
const temSuaMo = asyncHandler(async (req, res) => {
  const r = await service.moTemSua(req.body.temIds || [], req.body.lyDo, req.user.id);
  return ok(res, r, `Đã mở lại ${r.so_tem} tem sửa`);
});

// Lịch sử QC trả về (toggle 3 loại)
const traVeDanhSach = asyncHandler(async (req, res) => ok(res, await service.traVeDanhSach(req.query)));
const qcTraVeHistory = asyncHandler(async (req, res) =>
  ok(res, await service.qcTraVeHistory(req.query.loai || 'READY', req.query.date || ngayHomNayVN())));

const today = () => ngayHomNayVN();
const temHanhTrinh = asyncHandler(async (req, res) => ok(res, await service.temHanhTrinh(req.params.temId)));
// Sidebar Lịch sử: có ngày ⇒ theo ngày; không ngày + `q` ⇒ tìm mọi ngày theo mã tem / code phần (`utils/lichSuTim`).
const kcsHistory = asyncHandler(async (req, res) => ok(res, await service.kcsHistory(thamSoLichSu(req.query))));
const suaHistory = asyncHandler(async (req, res) => ok(res, await service.suaHistory(thamSoLichSu(req.query))));
const oqcHistory = asyncHandler(async (req, res) => ok(res, await service.oqcHistory(thamSoLichSu(req.query))));

// Sidebar Đã hoàn thành (20/11/2026): cùng luật Lịch sử — không ngày + `q` ⇒ tìm mọi ngày theo mã tem / code phần.
const kcsDone = asyncHandler(async (req, res) => ok(res, await service.kcsDone(thamSoLichSu(req.query))));
const suaDone = asyncHandler(async (req, res) => ok(res, await service.suaDone(thamSoLichSu(req.query))));
const luuNguoiSua = asyncHandler(async (req, res) =>
  ok(res, await service.luuNguoiSua(req.body?.items, req.user.id), 'Đã lưu người sửa'));
const luuNguoiKiemKcs = asyncHandler(async (req, res) =>
  ok(res, await service.luuNguoiKiemKcs(req.body?.items, req.user.id), 'Đã lưu người kiểm'));
const guiLaiErpSua = asyncHandler(async (req, res) =>
  ok(res, await service.guiLaiErpSua(req.params.suaId, req.user.id), 'Đã gửi sửa đạt sang ERP'));
const oqcDone = asyncHandler(async (req, res) => ok(res, await service.oqcDone(thamSoLichSu(req.query))));
// Danh sách finish (03/10/2026) — `?tuNgay=&denNgay=` (ngày OQC, giờ VN, tối đa 62 ngày) `&heThong=1` gồm cả hàng
// script hệ thống tự chạy đến giao. Luật: `utils/danhSachFinish.js`.
const { khoangNgayTuQuery } = require('../../utils/khoangNgay');
const { danhSachFinish } = require('./danhSachFinish');
const finishPhanIn = require('./finishPhanIn');
const oqcFinishList = asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 62);
  const heThong = ['1', 'true'].includes(String(req.query.heThong || '').trim());
  // `nguon=SX` (Xác nhận chạy): 18/11/2026 finish theo 7 điều kiện (`utils/dieuKienFinish.js`); `cheDo=CHUA` = phần in chưa
  //   finish (khoảng ngày = ngày chạy hoàn tất). Chế độ OQC cũ giữ `danhSachFinish.js`.
  const nguon = String(req.query.nguon || '').toUpperCase() === 'SX' ? 'SX' : 'OQC';
  if (nguon === 'SX') {
    const cheDo = String(req.query.cheDo || '').toUpperCase() === 'CHUA' ? 'CHUA' : 'FINISH';
    // `tatCa=1` (chỉ Chưa finish — người dùng "Xóa" ô ngày): mọi phần in đã xác nhận chạy mà chưa finish, mọi ngày.
    const tatCa = cheDo === 'CHUA' && ['1', 'true'].includes(String(req.query.tatCa || '').trim());
    // Tất cả + `lo` (22/12/2026): tải theo lượt — FE gọi lo=0 rồi lo=1… kèm `stamp` (`finishPhanIn.danhSachChuaFinishLo`).
    if (tatCa && req.query.lo !== undefined) {
      return ok(res, await finishPhanIn.danhSachChuaFinishLo(den, { lo: req.query.lo, stamp: req.query.stamp }));
    }
    return ok(res, await finishPhanIn.danhSachFinishPhanIn(tu, den, heThong, cheDo, tatCa));
  }
  return ok(res, await danhSachFinish(tu, den, heThong, nguon));
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idPhanIn = (req) => {
  const id = String(req.params.phanInId || '');
  if (!UUID_RE.test(id)) throw new AppError('Mã phần in không hợp lệ', { status: 400, errorCode: 'INVALID_ID' });
  return id;
};
// Chuyển finish (người dùng) · Hủy chuyển finish / Mở – đóng điều kiện (admin) — luật `utils/dieuKienFinish.js`.
const finishChuyen = asyncHandler(async (req, res) =>
  ok(res, await finishPhanIn.chuyenFinish(idPhanIn(req), req.body?.lyDo, req.user.id), 'Đã chuyển finish'));
// Chờ bổ sung (1 hoặc nhiều phần in): `{ ids, cho, ghiChu?, conNua? }` — không gửi `ghiChu` ⇒ giữ ghi chú cũ.
const finishChoBoSung = asyncHandler(async (req, res) => {
  const { ids, cho, ghiChu, conNua } = req.body || {};
  if (!Array.isArray(ids) || ids.some((x) => !UUID_RE.test(String(x || '')))) {
    throw new AppError('Mã phần in không hợp lệ', { status: 400, errorCode: 'INVALID_ID' });
  }
  const dat = cho !== false && cho !== 'false';
  return ok(res, await finishPhanIn.datChoBoSung(ids, { cho: dat, ghiChu, conNua: conNua === true }, req.user.id),
    dat ? 'Đã ghi nhận chờ bổ sung' : 'Đã bỏ chờ bổ sung');
});
const finishHuyChuyen = asyncHandler(async (req, res) =>
  ok(res, await finishPhanIn.huyChuyenFinish(idPhanIn(req), req.body?.lyDo, req.user.id), 'Đã hủy chuyển finish'));
const finishMoDieuKien = asyncHandler(async (req, res) => {
  const mo = req.body?.mo !== false && req.body?.mo !== 'false';
  return ok(res, await finishPhanIn.datMoDieuKien(idPhanIn(req), mo, req.body?.lyDo, req.user.id),
    mo ? 'Đã mở điều kiện finish' : 'Đã đóng điều kiện finish');
});
const finishDsMoDieuKien = asyncHandler(async (req, res) => {
  const { tu, den } = khoangNgayTuQuery(req.query, 62);
  return ok(res, await finishPhanIn.danhSachMoDieuKien({ tuNgay: tu, denNgay: den, q: req.query.q }));
});
const inlineDone = asyncHandler(async (req, res) => ok(res, await service.inlineDone(req.query.date || today())));

// QC in-line
const inlineCandidates = asyncHandler(async (req, res) => ok(res, await service.listInlineCandidates(req.query.search || '')));
const inlineLoaiLoi = asyncHandler(async (req, res) => ok(res, await service.listLoaiLoi()));
const inlineHistory = asyncHandler(async (req, res) => ok(res, await service.inlineHistory(thamSoLichSu(req.query))));
const recordInline = asyncHandler(async (req, res) =>
  ok(res, await service.recordQcInline(req.params.phieuId, req.body, req.user.id), 'Đã ghi nhận QC in-line'));

// Danh mục lỗi
const loaiLoiList = asyncHandler(async (req, res) => ok(res, await service.listLoaiLoiAll(req.query.search || '')));
const loaiLoiCreate = asyncHandler(async (req, res) => ok(res, await service.createLoaiLoi(req.body, req.user.id), 'Đã thêm loại lỗi'));
const loaiLoiUpdate = asyncHandler(async (req, res) => ok(res, await service.updateLoaiLoi(req.params.id, req.body, req.user.id), 'Đã cập nhật loại lỗi'));
const loaiLoiToggle = asyncHandler(async (req, res) => ok(res, await service.toggleLoaiLoi(req.params.id, req.body.active, req.user.id), 'Đã đổi trạng thái'));

// Danh mục trường hợp giao đặc biệt
const giaoDacBietActive = asyncHandler(async (req, res) => ok(res, await service.listGiaoDacBiet()));
const giaoDacBietList = asyncHandler(async (req, res) => ok(res, await service.listGiaoDacBietAll(req.query.search || '')));
const giaoDacBietCreate = asyncHandler(async (req, res) => ok(res, await service.createGiaoDacBiet(req.body, req.user.id), 'Đã thêm trường hợp'));
const giaoDacBietUpdate = asyncHandler(async (req, res) => ok(res, await service.updateGiaoDacBiet(req.params.id, req.body, req.user.id), 'Đã cập nhật trường hợp'));
const giaoDacBietToggle = asyncHandler(async (req, res) => ok(res, await service.toggleGiaoDacBiet(req.params.id, req.body.active, req.user.id), 'Đã đổi trạng thái'));

// ─── PHÂN LOẠI LỖI (mig 075) ─────────────────────────────────────────────────
const plList = asyncHandler(async (req, res) => {
  const { ngay = '', search = '', tinhTrang = '', page = 1, limit = 20 } = req.query;
  const tt = ['CHUA', 'DA'].includes(String(tinhTrang).toUpperCase()) ? String(tinhTrang).toUpperCase() : '';
  ok(res, await plService.danhSach({ ngay, search, tinhTrang: tt, page: Number(page) || 1, limit: Math.min(Number(limit) || 20, 200) }));
});
const plTraTem = asyncHandler(async (req, res) => ok(res, await plService.traTem(req.query.code || '')));
const plChiTiet = asyncHandler(async (req, res) => ok(res, await plService.chiTiet(req.params.temId)));
const plLuu = asyncHandler(async (req, res) => ok(res, await plService.luu(req.params.temId, req.body, req.user.id), 'Đã lưu phân loại lỗi'));
const plHuy = asyncHandler(async (req, res) =>
  ok(res, await plService.huy(req.params.temId, req.body && req.body.lyDo, req.user.id), 'Đã hủy phân loại lỗi — tem về chưa phân loại'));
// ─── HỦY NGAY TẠI "LỊCH SỬ" CỦA MÀN (14/10/2026) — lý do BẮT BUỘC; cùng service với trang Hủy lệnh xác nhận ───
const lyDoBatBuoc = (req) => {
  const ly = String((req.body && req.body.lyDo) || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do hủy', { status: 422, errorCode: 'NO_LY_DO' });
  return ly;
};
const cancelKcsLichSu = asyncHandler(async (req, res) =>
  ok(res, await service.cancelKcs(req.params.id, lyDoBatBuoc(req), req.user.id), 'Đã hủy xác nhận KCS'));
const cancelSuaLichSu = asyncHandler(async (req, res) =>
  ok(res, await service.cancelSua(req.params.id, lyDoBatBuoc(req), req.user.id), 'Đã hủy xác nhận Sửa'));
const cancelOqcLichSu = asyncHandler(async (req, res) =>
  ok(res, await service.cancelOqc(req.params.id, lyDoBatBuoc(req), req.user.id), 'Đã hủy xác nhận OQC'));

const bpList = asyncHandler(async (req, res) => ok(res, await plService.dsBienPhap({ search: req.query.search || '', all: req.query.all === '1' })));
const bpCreate = asyncHandler(async (req, res) => ok(res, await plService.taoBienPhap(req.body, req.user.id), 'Đã thêm biện pháp'));
const bpUpdate = asyncHandler(async (req, res) => { await plService.suaBienPhap(req.params.id, req.body, req.user.id); ok(res, null, 'Đã cập nhật'); });
const bpToggle = asyncHandler(async (req, res) => { await plService.doiTrangThaiBienPhap(req.params.id, req.body.active !== false, req.user.id); ok(res, null, 'Đã cập nhật'); });

// DỌN TEM ĐẾN GIAO — KHÔNG GỬI ERP (03/12/2026, chỉ admin) — xem `donDenGiao.js`.
const donDenGiao = require('./donDenGiao');
const donDenGiaoXem = asyncHandler(async (req, res) => ok(res, await donDenGiao.xemTruoc(req.query.ma)));
const donDenGiaoMot = asyncHandler(async (req, res) => {
  const b = req.body || {};
  ok(res, await donDenGiao.donMot(b.temGocId, b.lyDo, req.user.id), 'Đã dọn tem đến giao (không gửi ERP)');
});
const donDenGiaoLuot = asyncHandler(async (req, res) => ok(res, await donDenGiao.dsLuot({ tim: req.query.tim, soNgay: req.query.soNgay })));
const donDenGiaoHoanTac = asyncHandler(async (req, res) => {
  const b = req.body || {};
  ok(res, await donDenGiao.hoanTac(b.nguon, b.lyDo, req.user.id), 'Đã hoàn tác lượt dọn tem');
});

module.exports = {
  plList, plTraTem, plChiTiet, plLuu, bpList, bpCreate, bpUpdate, bpToggle,
  kcsCandidates, kcsTonChuaKiem, recordKcs, gopTem, suaCandidates, recordSua, oqcCandidates, recordOqc,
  choNhanSua, lichSuNhanSua, nhanSua, huyNhanSua, moLaiNhanSua,
  kcsHistory, suaHistory, oqcHistory,
  kcsDone, suaDone, oqcDone, oqcFinishList, finishChuyen, finishChoBoSung, finishHuyChuyen, finishMoDieuKien, finishDsMoDieuKien, inlineDone, luuNguoiSua, luuNguoiKiemKcs, guiLaiErpSua,
  inlineCandidates, inlineLoaiLoi, inlineHistory, recordInline,
  loaiLoiList, loaiLoiCreate, loaiLoiUpdate, loaiLoiToggle,
  giaoDacBietActive, giaoDacBietList, giaoDacBietCreate, giaoDacBietUpdate, giaoDacBietToggle,
  oqcReturn, qcTraVeHistory, traVeDanhSach, temHanhTrinh,
  cancelKcsList, cancelSuaList, cancelOqcList, cancelKcs, cancelSua, cancelOqc, oqcGhiNhanTraVe,
  moLaiKcsList, moLaiSuaList, moLaiKcs, moLaiSua, plMoLaiList, plMoLai,
  cancelKcsLichSu, cancelSuaLichSu, cancelOqcLichSu, plHuy,
  temSuaList, temSuaDeletedList, temSuaHuy, temSuaMo,
  donDenGiaoXem, donDenGiaoMot, donDenGiaoLuot, donDenGiaoHoanTac,
};

const service = require('./phaninadmin.service');
const moLaiLuongSv = require('./moLaiLuong');
const asyncHandler = require('../../utils/asyncHandler');
const { ok } = require('../../utils/response');

const traCuu = asyncHandler(async (req, res) =>
  ok(res, await service.traCuu(req.query.q || req.query.search || '')));

const chiTiet = asyncHandler(async (req, res) =>
  ok(res, await service.chiTiet(req.params.phanInId)));

// Sửa từ TRANG Quản trị phần in ⇒ `khoa: true` — tự khóa đồng bộ ERP của phần in (mig 116).
const suaPhanIn = asyncHandler(async (req, res) =>
  ok(res, await service.suaPhanIn(req.params.phanInId, req.body, req.user.id, { khoa: true }), 'Đã cập nhật phần in'));

const suaDotVai = asyncHandler(async (req, res) =>
  ok(res, await service.suaDotVai(req.params.dotVaiId, req.body, req.user.id, { khoa: true }), 'Đã cập nhật đợt vải'));

const datKhoaErp = asyncHandler(async (req, res) => {
  const khoa = req.body.khoa === true;
  return ok(res, await service.datKhoaErp(req.params.phanInId, khoa, req.user.id),
    khoa ? 'Đã khóa đồng bộ ERP' : 'Đã mở khóa — lượt đồng bộ ERP kế tiếp sẽ cập nhật lại phần in này');
});

// Luồng sản xuất (mig 126): In thường · In kiếng · In + ép · Logo + đánh dấu ép trước.
const datLuongSx = asyncHandler(async (req, res) =>
  ok(res, await service.datLuongSx(req.params.phanInId, req.body, req.user.id), 'Đã đổi luồng sản xuất'));

// Bỏ 1 công đoạn của phần in 2 công đoạn (11/11/2026): body { bo: 'IN'|'EP_UI', lyDo, doiPa, xemTruoc }.
const boCongDoan = asyncHandler(async (req, res) => {
  const r = await service.boCongDoan(req.params.phanInId, req.body || {}, req.user.id);
  if (r.xem_truoc) return ok(res, r);
  return ok(res, r, `Đã bỏ công đoạn ${r.nhan_bo} — phần in chuyển sang luồng ${r.ten_luong_moi}`);
});
// Thêm 1 công đoạn + đặt công đoạn mới vào màn đích (19/11/2026) — body.xemTruoc = chỉ dựng kế hoạch.
// Thêm đợt vải tay (ERP lỗi không gửi đợt) cho phần in đã có + đặt vào màn đích (19/11/2026) — mọi luồng.
const themDotVai = asyncHandler(async (req, res) => {
  const r = await service.themDotVai(req.params.phanInId, req.body || {}, req.user.id);
  if (r.xem_truoc) return ok(res, r);
  return ok(res, r, `Đã thêm đợt ${r.ket_qua.loai} ${r.ket_qua.ma_dot_vai} (${r.ket_qua.so_luong}) — ${r.ket_qua.cong_doan}`);
});
const themCongDoan = asyncHandler(async (req, res) => {
  const r = await service.themCongDoan(req.params.phanInId, req.body || {}, req.user.id);
  if (r.xem_truoc) return ok(res, r);
  return ok(res, r, `Đã thêm công đoạn ${r.nhan_them} — phần in chuyển sang luồng ${r.ten_luong_moi}`);
});

const datGiaiDoan = asyncHandler(async (req, res) => {
  const r = await service.datGiaiDoan(req.params.dotVaiId, req.body, req.user.id);
  return ok(res, r, `Đã đưa đợt vải về ${r.nhan}`);
});

const luiVe = asyncHandler(async (req, res) => {
  const r = await service.luiVe(req.params.phanInId, req.params.lenhId, req.body || {}, req.user.id);
  if (r.xem_truoc) return ok(res, r);
  return ok(res, r, r.loi ? `Dừng ở bước ${r.xong.length + 1}/${r.tong}: ${r.loi.message}` : `Đã lùi lệnh về đích (${r.tong} bước)`);
});

// Mở lại luồng đã hủy (24/12/2026) — xem `moLaiLuong.js`.
const xemLuongDaHuy = asyncHandler(async (req, res) => ok(res, await moLaiLuongSv.docLuong(req.params.phanInId)));
const moLaiLuong = asyncHandler(async (req, res) => {
  const r = await moLaiLuongSv.moLai(req.params.phanInId, req.body || {}, req.user.id);
  return ok(res, r, r.loi ? `Dừng ở "${r.loi.buoc}" (${r.xong.length}/${r.tong} bước đã mở): ${r.loi.message}` : `Đã mở lại luồng ${r.ma_lenh} (${r.tong} bước)`);
});

const huyLe = asyncHandler(async (req, res) =>
  ok(res, await service.huyLe(req.params.phanInId, req.body || {}, req.user.id), 'Đã thực hiện'));

const luuPhanCong = asyncHandler(async (req, res) =>
  ok(res, await service.luuPhanCong(req.params.phanInId, req.params.phieuId, req.body || {}, req.user.id), 'Đã lưu phân công'));

const huyPhanIn = asyncHandler(async (req, res) =>
  ok(res, await service.huyPhanIn(req.params.phanInId, req.body.lyDo, req.user.id), 'Đã hủy phần in'));

const moPhanIn = asyncHandler(async (req, res) =>
  ok(res, await service.moPhanIn(req.params.phanInId, req.user.id), 'Đã mở lại phần in'));

const huyDotVai = asyncHandler(async (req, res) =>
  ok(res, await service.huyDotVai(req.body.dotVaiIds, req.body.lyDo, req.user.id), 'Đã hủy đợt vải'));

const moDotVai = asyncHandler(async (req, res) =>
  ok(res, await service.moDotVai(req.body.dotVaiIds, req.user.id), 'Đã mở lại đợt vải'));

const huyMucReady = asyncHandler(async (req, res) =>
  ok(res, await service.huyMucReady(req.params.phanInId, req.body.muc, req.user.id), 'Đã hủy xác nhận READY'));

// Sửa kế hoạch (26/10/2026) — lệnh (qua `planning.replan`) · kế hoạch tạm (qua `planning.updateKeHoachTam`).
const xemKeHoachLenh = asyncHandler(async (req, res) =>
  ok(res, await service.xemKeHoachLenh(req.params.phanInId, req.params.lenhId)));
const suaKeHoachLenh = asyncHandler(async (req, res) => {
  const r = await service.suaKeHoachLenh(req.params.phanInId, req.params.lenhId, req.body || {}, req.user.id);
  return ok(res, r, r.tho_in_chua_luu ? 'Đã sửa kế hoạch (chưa lưu được thợ in — DB chưa chạy migration 111)' : 'Đã sửa kế hoạch lệnh');
});
const suaKeHoachTam = asyncHandler(async (req, res) =>
  ok(res, await service.suaKeHoachTam(req.params.phanInId, req.params.ktId, req.body || {}, req.user.id), 'Đã sửa kế hoạch tạm'));

// Rút 1 đợt khỏi lệnh (đang chạy) · tách 1 kế hoạch đã gộp ra để hủy (02/12/2026) — body { lyDo, huyDot? }.
const rutDot = asyncHandler(async (req, res) => {
  const r = await service.rutDot(req.params.phanInId, req.params.lenhId, req.params.dotVaiId, req.body || {}, req.user.id);
  return ok(res, r, `Đã rút đợt ${r.ma_dot_vai} khỏi lệnh ${r.ma_lenh} (SL release ${r.sl_release_cu} → ${r.sl_release_moi})`
    + (req.body && req.body.huyDot ? (r.da_huy_dot ? ' · đã hủy đợt vải' : ` · CHƯA hủy được đợt: ${r.huy_loi || 'lỗi'}`) : ''));
});
const tachGop = asyncHandler(async (req, res) => {
  const r = await service.tachGop(req.params.phanInId, req.params.lenhId, req.params.nguonId, req.body || {}, req.user.id);
  return ok(res, r, `Đã tách ${r.tach} (${r.sl_tach}) khỏi lệnh ${r.goc} — SL release ${r.sl_release_cu} → ${r.sl_release_moi}`);
});

module.exports = {
  traCuu, chiTiet, suaPhanIn, suaDotVai, datKhoaErp, datLuongSx, boCongDoan, themCongDoan, themDotVai, datGiaiDoan, luiVe, huyLe, luuPhanCong, huyPhanIn, moPhanIn,
  xemLuongDaHuy, moLaiLuong, huyDotVai, moDotVai, huyMucReady, xemKeHoachLenh, suaKeHoachLenh, suaKeHoachTam, rutDot, tachGop,
};

'use strict';

const { withTransaction } = require('../../config/db');
const repo = require('./delivery.repository');
const qualityRepo = require('../quality/quality.repository'); // dùng chung: người xác nhận trạm trước
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const tracking = require('../workflow/tracking.service');
// 2 API ERP của phiếu giao (04/09/2026) — helper KHÔNG BAO GIỜ ném lỗi, xem `utils/erpApiChung.js`.
const erp = require('../../utils/erpApiChung');
const erpHuy = require('../../utils/erpHuy');
const env = require('../../config/env');
const { ghiLog } = require('../../utils/erpApiLog');
const { capIdMes } = require('../../utils/idMes');
const { apiBat } = require('../../utils/caiDatApi');
const { taoIdKetNoi } = require('../../utils/idKetNoi');
const { ngayHomNayVN } = require('../../utils/khoangNgay');
const { ganThongTinPhanIn } = require('../../utils/thongTinLichSu');
const { maTemNhan } = require('../../utils/temPrefix');
const { chuoiNgc } = require('../../utils/nhaGiaCong');

// Dùng chung 2 màn (xem `repo.listTemGiao`): `SAN_SANG` = Giao hàng · `CHO_TICH` = Tích tem giao hàng.
async function dsTemGiao(q = {}, cheDo) {
  const { search, ngayTu, ngayDen, hanTu, hanDen, tichTu, tichDen, tem, khach, don, maHang, mauVai, kichVai, kichPhim, ngc } = q;
  const nap = cheDo === 'CHO_TICH' ? repo.listTemChoTich : repo.listTemSanSang;
  const ngay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const rows = await nap({
    search: search || '',
    filters: { tem, khach, don, maHang, mauVai, kichVai, kichPhim, ngc },
    ngayTu: ngayTu || '', ngayDen: ngayDen || '',
    // "Ngày giao" (= hạn giao) — 14/10/2026. Chỉ nhận đúng 'YYYY-MM-DD' (chuỗi lạ ⇒ bỏ lọc, không lỗi 500).
    hanTu: ngay(hanTu), hanDen: ngay(hanDen),
    tichTu: ngay(tichTu), tichDen: ngay(tichDen),
  });
  // Gắn "người xác nhận trạm trước" (Giao ← OQC) — query nhẹ theo tem_id.
  const pc = await qualityRepo.prevConfirmerByTems(rows.map((r) => r.tem_id));
  const map = new Map(pc.map((x) => [x.tem_id, x]));
  rows.forEach((r) => { r.nguoi_truoc = (map.get(r.tem_id) || {}).nguoi_oqc || null; });
  return rows;
}

const listTemSanSang = (q = {}) => dsTemGiao(q, 'SAN_SANG');

// Tem tồn từ KCS (đã kiểm phẩm, chưa giao) — modal ở màn Giao hàng (14/10/2026). Xem `repo.listTonKcs`.
// ⚠ 16/12/2026 nút "Tồn từ KCS" đã bỏ khỏi màn Giao (thay bằng "Tem chưa giao") — endpoint giữ lại, chưa nơi nào gọi.
const listTonKcs = () => repo.listTonKcs();

// DANH SÁCH TEM CHƯA GIAO (16/12/2026 — modal ở màn Giao hàng, khuôn "BÁO CÁO GIAO HÀNG"): đúng tập *Danh sách tem giao*
//   (GN đã tích, còn giao), lọc thêm NGÀY TÍCH (`tichTu`/`tichDen`). Gắn IDMES JQ0 đã gửi của lượt tích hiện tại theo
//   từng nguồn (`id_mes_jq0_kcs` / `id_mes_jq0_sua`) — cột "Soct".
async function listTemChuaGiao(q = {}) {
  const rows = await dsTemGiao(q, 'SAN_SANG');
  const map = await repo.idMesTichGiao(rows.map((r) => r.tem_id));
  rows.forEach((r) => {
    const ma = (pre) => maTemNhan(r.ma_tem, pre, null, r.la_tem_sua);
    r.id_mes_jq0_kcs = map[`${r.tem_id}|${ma(15)}`] || null;
    r.id_mes_jq0_sua = map[`${r.tem_id}|${ma(17)}`] || null;
  });
  return rows;
}

// BÁO CÁO DOANH THU (16/12/2026) — trang *Giao hàng › Báo cáo doanh thu*. Xem `repo.baoCaoDoanhThu`.
//   `cheDo` CHUA_GIAO (tem đã tích chưa giao, lọc ngày tích; trống ⇒ mọi ngày) | DA_GIAO (phiếu đã giao, lọc ngày giao — bắt buộc).
async function baoCaoDoanhThu(q = {}) {
  const ngay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
  const cheDo = q.cheDo === 'DA_GIAO' ? 'DA_GIAO' : 'CHUA_GIAO';
  const tuNgay = ngay(q.tuNgay);
  const denNgay = ngay(q.denNgay);
  if (cheDo === 'DA_GIAO' && (!tuNgay || !denNgay)) {
    throw new AppError('Chọn khoảng ngày giao', { status: 422, errorCode: 'THIEU_NGAY' });
  }
  if (tuNgay && denNgay && tuNgay > denNgay) throw new AppError('Từ ngày phải trước đến ngày', { status: 422, errorCode: 'SAI_NGAY' });
  const rows = await repo.baoCaoDoanhThu({ cheDo, tuNgay, denNgay });
  rows.forEach((r) => {
    const gia = r.don_gia == null || r.don_gia === '' ? NaN : Number(r.don_gia);
    r.doanh_thu = Number.isFinite(gia) ? Math.round(Number(r.so_luong) * gia * 100) / 100 : null;
  });
  return { che_do: cheDo, tu_ngay: tuNgay, den_ngay: denNgay, items: rows };
}

// ─── CHỐT CHẶN "BÁN HÀNG TÍCH TEM" (mig 092) ─────────────────────────────────────────────────
// Một endpoint phục vụ 2 tab của trang *Tích tem giao hàng*: `daTich` = tab "Đã tích" (để BỎ tích
// khi bấm nhầm) — cố ý KHÔNG bắt tab đó gọi `/tem-san-sang`, route kia gác `DELIVERY_*` mà bán hàng
// thường chỉ có `TICH_GIAO`.
// `co_cot` cho FE biết đã chạy mig 092 chưa để hiện banner thay vì bảng trống khó hiểu.
async function listTemChoTich(q = {}) {
  const rows = await dsTemGiao(q, q && q.daTich ? 'SAN_SANG' : 'CHO_TICH');
  return { items: rows, co_cot: await repo.coCotTichGiao() };
}

function chuanIds(temIds) {
  const ids = [...new Set((Array.isArray(temIds) ? temIds : []).filter(Boolean).map(String))];
  if (!ids.length) throw new AppError('Chọn ít nhất một tem', { status: 422, errorCode: 'NO_TEM' });
  return ids;
}

async function assertCoCotTich() {
  if (!(await repo.coCotTichGiao())) {
    throw new AppError('Chưa chạy migration 092 — chưa dùng được chức năng tích tem giao hàng',
      { status: 409, errorCode: 'THIEU_MIGRATION' });
  }
}

// Tích: mở khóa cho màn Giao hàng lập phiếu. Bấm lại tem đã tích ⇒ bỏ qua im lặng (không ghi đè mốc
// của người tích trước), số thật sự đổi trả về ở `da_tich`.
async function tichTem(temIds, actorId) {
  await assertCoCotTich();
  const ids = chuanIds(temIds);
  const rows = await withTransaction((client) => repo.tichTem(client, ids, actorId));
  if (rows.length) {
    await repo.ghiAuditTich('TICH_GIAO', rows, actorId);
    sockets.emit('delivery:updated', { stage: 'TICH', so_tem: rows.length });
    // ERP JQ0 (16/12/2026) — tem vào chờ giao: 1 lần gọi / nguồn còn giao, NGẦM (lỗi / API tắt không chặn việc tích).
    require('./tichGiaoErp').guiNgam(rows.map((r) => r.id), actorId);
  }
  return { da_tich: rows.length, bo_qua: ids.length - rows.length, tems: rows };
}

// Bỏ tích (sửa khi bấm nhầm). ⚠ Tem đã nằm trong phiếu giao thì KHÔNG bỏ được — trả rõ mã phiếu
// để người dùng biết đường xử lý, thay vì im lặng bỏ qua rồi tưởng hệ thống hỏng.
async function boTichTem(temIds, actorId) {
  await assertCoCotTich();
  const ids = chuanIds(temIds);
  const vuong = await repo.temDaVaoPhieu(ids);
  const rows = await withTransaction((client) => repo.boTichTem(client, ids, actorId));
  if (rows.length) {
    await repo.ghiAuditTich('BO_TICH_GIAO', rows, actorId);
    sockets.emit('delivery:updated', { stage: 'BO_TICH', so_tem: rows.length });
    // ERP JQ0 — báo hủy IDMES đã gửi của lượt tích vừa bỏ (ngầm).
    require('./tichGiaoErp').huyNgam(rows, actorId);
  }
  return { da_bo: rows.length, tems: rows.map(({ tg_tich_cu: _b, ...t }) => t), vuong_phieu: vuong };
}

// Quét không ra thì phải NÓI VÌ SAO (khuôn `technical.traCuuMaQuet`, §6): người quét chỉ thấy
// "không thấy mã" sẽ đi nghi máy quét hỏng trong khi lý do thật là tem chưa qua OQC / đã tích rồi.
async function traCuuTemTich(code) {
  const ma = String(code || '').trim();
  if (!ma) return { tim_thay: false, ly_do: 'RONG', mo_ta: 'Chưa nhập mã' };
  const t = await repo.traCuuTemTich(ma);
  if (!t) return { tim_thay: false, ly_do: 'KHONG_TON_TAI', mo_ta: `Không có tem nào mang mã "${ma}"` };
  const g = { tim_thay: true, ma_tem: t.ma_tem };
  if (t.trang_thai === 'HUY') return { ...g, ly_do: 'DA_HUY', mo_ta: `Tem ${t.ma_tem} đã bị HỦY` };
  if (Number(t.sl_oqc_dat) <= 0) {
    return { ...g, ly_do: 'CHUA_OQC', mo_ta: `Tem ${t.ma_tem} chưa được OQC xác nhận đạt — chưa tới lượt tích` };
  }
  if (Number(t.con_giao) <= 0) {
    return { ...g, ly_do: 'DA_GIAO_HET', mo_ta: `Tem ${t.ma_tem} đã giao hết (${t.sl_da_giao}/${t.sl_oqc_dat})` };
  }
  if (t.da_tich_giao) {
    const ai = t.nguoi_tich_giao ? ` bởi ${t.nguoi_tich_giao}` : '';
    return { ...g, ly_do: 'DA_TICH', mo_ta: `Tem ${t.ma_tem} đã được tích${ai} — xem ở màn Giao hàng` };
  }
  // Còn đủ điều kiện mà danh sách trên máy không có ⇒ dữ liệu đang cũ (khuôn `CON_O_READY`).
  return { ...g, ly_do: 'CON_CHO_TICH', mo_ta: `Tem ${t.ma_tem} vẫn đang chờ tích — dữ liệu trên máy đang cũ, đóng/mở lại danh sách` };
}

// Các đơn hàng của tem đang chọn (kèm khách).
async function donHangCuaTem(temIds) {
  const ids = [...new Set((Array.isArray(temIds) ? temIds : []).map(String))].filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  if (!ids.length) return [];
  return repo.donHangCuaTems(ids);
}

// Đơn HIỂN THỊ trên phiếu (khách · đơn ở danh sách / lịch sử / phiếu in). `dsDon` = `donHangCuaTems` (nhiều tem nhất trước).
//   · Người lập chọn ⇒ đơn đó (phải thuộc các tem, sai ⇒ 422).
//   · Không chọn mà mọi đơn CÙNG 1 KHÁCH (kể cả khác đơn) ⇒ đơn nhiều tem nhất — khách đúng, không cần hỏi.
//   · Không chọn (cùng 1 khách, hoặc FE cũ không hỏi) ⇒ TỰ LẤY ĐƠN ĐẦU TIÊN = đơn nhiều tem nhất — phiếu không bao giờ trống khách.
//   Phiếu cũ đã lưu trống đơn: câu đọc tự lấy đơn đầu tiên y hệt (`repo.DON_PHIEU_SQL`).
function donHienThi(dsDon, donChon) {
  const ids = dsDon.map((d) => String(d.id));
  if (donChon) {
    if (!ids.includes(String(donChon))) {
      throw new AppError('Đơn hàng chọn để hiển thị không thuộc các tem của phiếu — đóng modal rồi mở lại', { status: 422, errorCode: 'DON_KHONG_THUOC_TEM' });
    }
    return String(donChon);
  }
  return ids[0] || null;
}

// 1 PHIẾU GIAO CHỈ 1 KHÁCH HÀNG (lập phiếu · xem trước · thêm tem vào phiếu). So theo TÊN khách, không theo id: danh mục có
//   khách trùng tên 2 dòng (vd SL). Gương FE `delivery/utils/motKhach.js`. Phiếu 2 khách lập trước đây vẫn xem / in lại được.
function chanNhieuKhach(dsDon) {
  const ten = new Map();
  dsDon.forEach((d) => { const k = String(d.ten_khach_hang || '').trim(); if (k) ten.set(k.toUpperCase(), k); });
  if (ten.size > 1) {
    throw new AppError(`1 phiếu giao chỉ được 1 khách hàng — các tem đang thuộc ${ten.size} khách: ${[...ten.values()].join(', ')}. Tách ra mỗi khách 1 phiếu.`,
      { status: 409, errorCode: 'NHIEU_KHACH' });
  }
}

// Chuẩn hóa dòng phiếu từ body: `items` [{ temId, nguon, soLuong, klg }] hoặc kiểu cũ `temIds` (giao hết phần còn lại).
function dongTuBody(items, temIds) {
  return Array.isArray(items) && items.length
    ? items.map((it) => ({ temId: it.temId, nguon: it.nguon === 'SUA' ? 'SUA' : 'KCS', soLuong: it.soLuong != null ? Number(it.soLuong) : null,
      klg: it.klg }))
    : (Array.isArray(temIds) ? temIds.map((t) => ({ temId: t, nguon: 'KCS', soLuong: null })) : []);
}

// XEM TRƯỚC phiếu lúc lập (modal In phiếu giao) — dựng ĐÚNG dữ liệu `getDetail` của phiếu thật (đầu phiếu theo đơn hiển thị +
//   dòng tem), KHÔNG ghi gì, chưa có số phiếu. FE dựng tờ bằng chính đường in (`printPhieuGiao`) ⇒ xem sao in vậy.
async function xemTruocPhieu({ items, donHangId: donChon, giaoHangTai, ghiChu }) {
  const list = dongTuBody(items, null).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x.temId || '')));
  if (list.length === 0) throw new AppError('Chọn ít nhất một tem để xem phiếu', { status: 422, errorCode: 'NO_TEM' });
  const dsDon = await repo.donHangCuaTems([...new Set(list.map((x) => String(x.temId)))]);
  chanNhieuKhach(dsDon);
  const donHangId = donHienThi(dsDon, donChon);
  const [dau, tems] = await Promise.all([
    repo.dauPhieuTheoDon(donHangId),
    repo.dongXemTruoc(list.map((x) => ({ ...x, soLuong: Number.isFinite(x.soLuong) ? Math.round(x.soLuong) : 0, klg: Number(x.klg) > 0 ? Number(x.klg) : null }))),
  ]);
  const bayGio = new Date().toISOString();
  return { id: null, ma_phieu_giao: '', ngay_giao: bayGio, created_date: bayGio, trang_thai: 'XEM_TRUOC',
    ghi_chu: ghiChu || null, giao_hang_tai: giaoHangTai || '', ...dau, don_hang_id: donHangId, tems };
}

async function getDetail(giaoHangId) {
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const [tems, ls] = await Promise.all([repo.getGiaoHangTems(giaoHangId), repo.lichSuGuiPhieu(giaoHangId)]);
  // Phiếu lỡ có ≥ 2 IDMES còn hiệu lực ⇒ hộp Gửi lại ERP bắt người bấm tự chọn giữ số / cấp số mới.
  return { ...gh, tems, erp_nhieu_id: ls.filter((r) => !r.da_huy).length > 1 };
}

// items: [{ temId, soLuong }] — soLuong = SL giao lần này (không nhập → giao hết phần còn lại).
// Vẫn nhận temIds (mảng id) để tương thích: giao hết phần còn lại của mỗi tem.
//
// ⚠⚠ `xacNhan = true` ⇒ TẠO PHIẾU RỒI CHỐT LUÔN (người dùng chốt 08/09/2026: "in phiếu = xác nhận
//   giao"): cộng sổ cái `sl_da_giao`, tem sang DONE_DELIVERY, đẩy phiếu sang ERP. Nhờ vậy tem RỜI
//   màn *Danh sách tem giao* ngay khi in xong — muốn lấy lại thì dùng *Hủy phiếu giao* ở Hệ thống.
//   Bỏ trống ⇒ giữ luồng 2 bước như trước (tạo phiếu, xác nhận sau).
// ⚠ `giaoHangTai` = ô người lập gõ lúc IN (gợi ý sẵn từ `khach_hang.dia_chi_giao`, sửa được). Lưu vào
//   CHÍNH phiếu (mig 099) chứ không suy ngược từ khách hàng: khách đổi địa chỉ thì phiếu CŨ phải giữ
//   nguyên địa điểm đã giao. Thiếu migration ⇒ repository tự bỏ qua, không chặn việc lập phiếu.
// ⚠ Tem ≥ 2 khách ⇒ chặn (`chanNhieuKhach`); cùng khách khác đơn ⇒ tự lấy đơn hiển thị (`donHienThi`). Kiểm TRƯỚC khi xin số ERP.
async function createGiaoHang({ items, temIds, ngayGiao, ghiChu, giaoHangTai, xacNhan, donHangId: donChon }, actorId) {
  const list = dongTuBody(items, temIds);
  if (list.length === 0) throw new AppError('Chọn ít nhất một tem để giao', { status: 422, errorCode: 'NO_TEM' });
  const temIdList = [...new Set(list.map((x) => x.temId))];
  const dsDon = await repo.donHangCuaTems(temIdList);
  chanNhieuKhach(dsDon);
  const donHangId = donHienThi(dsDon, donChon);
  const maPhieu = await layMaPhieuGiao(actorId);

  // ⚠ 21/10/2026 — 2 người in phiếu cho CÙNG tem cùng lúc: bản cũ tạo phiếu ở transaction này rồi mới chốt giao ở
  //   transaction khác ⇒ cả 2 phiếu cùng thấy "còn giao 500" và cùng cộng sổ (giao 1.000). Nay khóa tem trước khi
  //   tính số còn giao, và khi `xacNhan` thì CHỐT GIAO NGAY TRONG CÙNG transaction (`chotGiaoTx` kiểm lại số) —
  //   người sau chờ, đọc số mới, thiếu thì báo lỗi và KHÔNG để lại phiếu treo.
  const id = await withTransaction(async (client) => {
    await repo.khoaTemTx(client, temIdList);
    const ghId = await repo.createGiaoHang(client, {
      maPhieu, donHangId, ngayGiao, ghiChu,
      giaoHangTai: typeof giaoHangTai === 'string' ? giaoHangTai.trim().slice(0, 500) || null : null,
    }, actorId);
    for (const it of list) await repo.addTem(client, ghId, it.temId, it.soLuong, it.nguon, actorId);
    // KLG hàng RCS (mig 102) nhập ở modal in — ghi cùng transaction; thiếu cột thì repository bỏ qua.
    const coKlg = list.filter((it) => it.klg != null && it.klg !== '');
    if (coKlg.length) {
      await repo.setKlgDong(client, ghId, coKlg.map((it) => ({ tem_id: it.temId, nguon: it.nguon, klg: it.klg })), actorId);
    }
    if (xacNhan) await chotGiaoTx(client, ghId, actorId);
    return ghId;
  });
  sockets.emit('delivery:updated', { giaoHangId: id, stage: 'TAO' });
  if (xacNhan) return sauChotGiao(id, actorId);
  return getDetail(id);
}

// CHỐT GIAO trong 1 transaction ĐANG MỞ: khóa phiếu + tem, kiểm lại trạng thái phiếu và số còn giao của từng tem
// (đều đọc SAU khi giữ khóa) rồi mới cộng sổ cái. Chặn: bấm xác nhận 2 lần cùng lúc (cộng sổ 2 lần) · tem vừa được
// giao ở phiếu khác.
async function chotGiaoTx(client, giaoHangId, actorId) {
  const k = await repo.khoaPhieuGiaoTx(client, giaoHangId);
  if (!k) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (k.trang_thai === 'DA_GIAO') throw new AppError('Phiếu đã giao', { status: 409, errorCode: 'ALREADY' });
  if (k.trang_thai === 'HUY') throw new AppError('Phiếu đã hủy', { status: 409, errorCode: 'DA_HUY' });
  if (!k.dong.length) throw new AppError('Phiếu chưa có tem', { status: 422, errorCode: 'EMPTY' });
  const vuot = k.dong.find((d) => !(Number(d.so_luong_giao) > 0) || Number(d.so_luong_giao) > Number(d.con));
  if (vuot) {
    throw new AppError(
      `Tem ${vuot.ma_tem} vừa được giao ở phiếu khác (còn ${Number(vuot.con)} pcs để giao) — tải lại danh sách rồi chọn lại`,
      { status: 409, errorCode: 'DA_DOI' }
    );
  }
  // Cộng dồn sổ cái đã giao + đóng phiếu; tem chỉ chuyển DA_GIAO khi đã giao đủ (recompute dominant).
  await repo.applyGiaoLedger(client, giaoHangId, actorId);
  await repo.markGiaoDone(client, giaoHangId, actorId);
}

// SỐ PHIẾU GIAO — BẮT BUỘC số do ERP cấp (16/12/2026, người dùng chốt: "không lấy được ID phiếu giao thì không được giao,
//   phải chờ lấy được ID từ ERP, không lấy từ MES"). ERP lỗi / API tắt / ERP trả số trùng ⇒ BÁO LỖI, KHÔNG lập phiếu, tem
//   vẫn nằm ở Danh sách tem giao để bấm lại. (Trước đây lùi về dãy MES `PG0001` — phiếu PG cũ vẫn "Gửi lại ERP" được.)
// ⚠⚠ GỌI TRƯỚC transaction: mỗi lượt gọi TIÊU MỘT SỐ của ERP, và gọi HTTP bên trong transaction sẽ
//   giữ khóa bảng `giao_hang` suốt thời gian chờ mạng (xấu nhất ~33s với retry).
async function layMaPhieuGiao(actorId) {
  let ma = null;
  try { ma = await erp.layIdPhieuGiao(actorId); } catch (e) { ma = null; }
  if (!ma || !laIdErp(ma)) {
    throw new AppError('Chưa lấy được ID phiếu giao từ ERP (API "Lấy ID phiếu giao" lỗi hoặc đang tắt) — chưa lập phiếu, thử lại sau',
      { status: 409, errorCode: 'CHUA_CO_ID' });
  }
  if (await repo.maPhieuGiaoDaDung(ma)) {
    throw new AppError(`ERP cấp số "${ma}" nhưng MES đã có phiếu mang mã này — chưa lập phiếu, thử lại sau`,
      { status: 409, errorCode: 'TRUNG_ID' });
  }
  return ma;
}

async function listGiaoHang(q = {}) {
  // Tương thích: bên gọi cũ truyền THẲNG chuỗi tìm kiếm.
  if (typeof q === 'string') return repo.listGiaoHang({ search: q });
  return repo.listGiaoHang({
    search: q.search || '', trangThai: q.trangThai || '',
    ngayTu: q.ngayTu || '', ngayDen: q.ngayDen || '',
    nguoiTao: /^[0-9a-f-]{36}$/i.test(String(q.nguoiTao || '')) ? String(q.nguoiTao) : '',
  });
}
const nguoiLapPhieu = () => repo.nguoiLapPhieu();

const historyGiao = async (date) => ganThongTinPhanIn(await repo.historyGiaoByDate(date || ngayHomNayVN()));
const doneGiao = (date) => repo.doneGiaoByDate(date || ngayHomNayVN());

// ─── HỦY PHIẾU GIAO ───────────────────────────────────────────────────────────────────────────
// Đảo sổ cái đã giao ⇒ tem quay lại màn *Danh sách tem giao* (vẫn giữ cờ `da_tich_giao`, không bắt
// bán hàng tích lại). Phiếu chuyển `trang_thai='HUY'` — GIỮ dòng `giao_hang_tem` làm dấu vết, mọi nơi
// kiểm "tem đã vào phiếu" đều bỏ qua phiếu HỦY.
//
// ⚠ LÝ DO BẮT BUỘC (khuôn chung của mọi thao tác hủy trong hệ — §10).
// ⚠ Từ 14/10/2026 hủy xong thì BÁO ERP hủy phiếu theo IDMES đã gửi (`utils/erpHuy.js`, chạy ngầm — phiếu chưa
//   từng gửi ERP thì không gọi). Vết hủy của MES vẫn nằm ở `audit_log` `HUY_PHIEU_GIAO`.
async function huyPhieuGiao(giaoHangId, lyDo, actorId) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do hủy phiếu giao', { status: 422, errorCode: 'NO_LY_DO' });

  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai === 'HUY') throw new AppError('Phiếu đã bị hủy', { status: 409, errorCode: 'ALREADY' });

  // Guard TRƯỚC MỌI thao tác ghi: sổ cái phải đủ để trừ ngược.
  // ⚠⚠ CHỈ ÁP CHO PHIẾU `DA_GIAO` — phiếu `TAO` chưa hề cộng sổ cái nên `sl_da_giao` của nó vốn
  //   NHỎ HƠN `so_luong_giao`, chạy guard ở đó thì lần nào cũng báo "sổ cái đã thay đổi" ⇒ phiếu
  //   chưa xác nhận KHÔNG BAO GIỜ hủy được (mà `listPhieuGiaoCancelable` vẫn liệt kê nó ra, nên
  //   người dùng bấm hủy chỉ nhận được một câu lỗi khó hiểu). Guard này đo "có đủ số để TRỪ không",
  //   mà nhánh `TAO` phía dưới cố ý KHÔNG trừ gì cả.
  if (gh.trang_thai === 'DA_GIAO') {
    const thieu = await repo.temThieuSoDeHuy(giaoHangId);
    if (thieu.length) {
      throw new AppError(
        `Không hủy được: sổ cái của ${thieu.length} tem đã thay đổi (vd ${thieu[0].ma_tem} đã giao `
        + `${thieu[0].sl_da_giao} < ${thieu[0].so_luong_giao} của phiếu). Xử lý ở tem đó trước.`,
        { status: 409, errorCode: 'SO_CAI_LECH' }
      );
    }
  }

  await withTransaction(async (client) => {
    // ⚠ 21/10/2026: khóa phiếu rồi đọc lại trạng thái — 2 người bấm hủy cùng lúc thì bản cũ trừ sổ cái 2 lần.
    const k = await repo.khoaPhieuGiaoTx(client, giaoHangId);
    if (!k || k.trang_thai !== gh.trang_thai) {
      throw new AppError('Phiếu vừa được người khác xử lý — tải lại danh sách', { status: 409, errorCode: 'DA_DOI' });
    }
    // Phiếu chưa xác nhận giao thì sổ cái chưa hề cộng ⇒ KHÔNG trừ (trừ là làm âm số của tem).
    if (gh.trang_thai === 'DA_GIAO') await repo.revertGiaoLedger(client, giaoHangId, actorId);
    await repo.markGiaoHuy(client, giaoHangId, actorId);
  });

  try { await repo.insertHuyPhieuAudit(giaoHangId, gh, ly, actorId); } catch (e) { /* best-effort */ }
  erpHuy.baoHuyNgam('PHIEU_GIAO', giaoHangId, { lyDo: ly, actorId, maHien: gh.ma_phieu_giao });
  sockets.emit('delivery:updated', { giaoHangId, stage: 'HUY' });
  sockets.emit('dashboard:refresh', {});
  return getDetail(giaoHangId);
}

// ─── MỞ LẠI TÍCH GIAO / PHIẾU GIAO ĐÃ HỦY (24/12/2026 — `phaninadmin/moLaiLuong.js`) ───────────────
// Tích: giữ người + giờ tích cũ; ERP JQ0 gửi lại cùng IDMES lượt cũ (chưa từng gửi ⇒ gửi như lượt mới).
async function moLaiTich(temId, lyDo, actorId, { gomErp = null } = {}) {
  await assertCoCotTich();
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do mở lại', { status: 422, errorCode: 'NO_LY_DO' });
  const t = await withTransaction(async (client) => {
    const x = await repo.moLaiTichTx(client, temId, actorId);
    if (!x) throw new AppError('Tem không ở trạng thái mở lại tích được (đang tích / đã hủy / chưa qua OQC / đã giao hết)', { status: 409, errorCode: 'KHONG_MO_DUOC' });
    await repo.ghiMoLaiTichTx(client, x, ly, actorId);
    return x;
  });
  const gui = async () => {
    const dong = await qualityRepo.dongGuiErpCuoi('tem', temId, 'ERP_GUI_TICH_GIAO');
    if (dong) {
      try { return await require('../caidatapi/guiLai').guiLai('ERP_GUI_TICH_GIAO', dong, actorId, { giuNgayGio: true }); } catch (e) {
        if (e.errorCode !== 'LUOT_CU') throw e; // dòng của lượt tích cũ hơn ⇒ gửi như lượt mới
      }
    }
    return require('./tichGiaoErp').guiTem(temId, actorId);
  };
  if (gomErp) gomErp.push({ ten: `Tích giao tem ${t.ma_tem}`, gui });
  else gui().catch((e) => console.error(`[mo-lai-tich] ERP tem ${t.ma_tem}: ${e.message}`));
  sockets.emit('delivery:updated', { stage: 'TICH', so_tem: 1 });
  return { tem_id: temId, ma_tem: t.ma_tem };
}

// Phiếu: mọi tem của phiếu phải đang tích và còn đủ SL (tem đã giao bằng phiếu khác ⇒ chặn, không giao 2 lần). ERP: phiếu đã bị báo
//   hủy ⇒ gửi lại cùng SỐ PHIẾU, IDMES mới (`guiLaiErp`).
async function moLaiPhieuGiao(giaoHangId, lyDo, actorId, { gomErp = null } = {}) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do mở lại phiếu giao', { status: 422, errorCode: 'NO_LY_DO' });
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const ttCu = (await repo.trangThaiTruocHuyPhieu(giaoHangId)) === 'TAO' ? 'TAO' : 'DA_GIAO';
  await withTransaction(async (client) => {
    const k = await repo.khoaPhieuGiaoTx(client, giaoHangId);
    if (!k || k.trang_thai !== 'HUY') throw new AppError(`Phiếu ${gh.ma_phieu_giao} đang không bị hủy`, { status: 409, errorCode: 'CHUA_HUY' });
    if (!k.dong.length) throw new AppError(`Phiếu ${gh.ma_phieu_giao} không có tem nào`, { status: 409, errorCode: 'PHIEU_RONG' });
    const thieu = k.dong.filter((d) => Number(d.con) < Number(d.so_luong_giao));
    if (thieu.length) {
      throw new AppError(`Phiếu ${gh.ma_phieu_giao}: ${thieu.length}/${k.dong.length} tem không còn đủ hàng chờ giao (vd ${thieu[0].ma_tem} — đã giao bằng phiếu khác hoặc chưa qua OQC lại)`,
        { status: 409, errorCode: 'KHONG_DU_HANG' });
    }
    const chua = await repo.temChuaTichCuaPhieuTx(client, giaoHangId);
    if (chua.length) throw new AppError(`Phiếu ${gh.ma_phieu_giao}: tem ${chua.join(', ')} chưa tích giao`, { status: 409, errorCode: 'CHUA_TICH' });
    if (ttCu === 'DA_GIAO') await repo.applyGiaoLedger(client, giaoHangId, actorId);
    await repo.moLaiPhieuGiaoTx(client, giaoHangId, ttCu,
      { ma_phieu_giao: gh.ma_phieu_giao, trang_thai: ttCu, so_tem: k.dong.length, ly_do: ly }, actorId);
  });
  if (ttCu === 'DA_GIAO') {
    const gui = () => guiLaiErp(giaoHangId, actorId);
    if (gomErp) gomErp.push({ ten: `Phiếu giao ${gh.ma_phieu_giao}`, gui });
    else gui().catch((e) => console.error(`[mo-lai-phieu-giao] ERP ${gh.ma_phieu_giao}: ${e.message}`));
  }
  sockets.emit('delivery:updated', { giaoHangId, stage: ttCu });
  sockets.emit('dashboard:refresh', {});
  return { id: giaoHangId, ma_phieu_giao: gh.ma_phieu_giao, trang_thai: ttCu };
}

const listPhieuGiaoCancelable = (q = {}) => repo.listPhieuGiaoCancelable({ search: q.search || '' });

// ─── BỎ 1 TEM KHỎI PHIẾU GIAO (15/12/2026) ────────────────────────────────────────────────────
// Tích nhầm 1 tem vào phiếu ⇒ bỏ riêng tem đó, KHÔNG hủy cả phiếu: phiếu `DA_GIAO` trừ ngược sổ cái của dòng
//   (tem về lại Danh sách tem giao, vẫn giữ tích GN — muốn bỏ tích thì Hủy tích ở modal Tích tem), xóa dòng,
//   rồi GỬI LẠI PHIẾU SANG ERP với tem còn lại (cùng số phiếu + IDMES lượt gửi thành công gần nhất — luật
//   "gửi lại = dữ liệu MES hiện tại", §11). Lý do bắt buộc; vết ở audit `BO_TEM_PHIEU_GIAO`.
// ⚠ Phiếu chỉ còn 1 tem ⇒ bỏ tem = HỦY CẢ PHIẾU (`huyPhieuGiao`, báo ERP hủy) — phiếu 0 tem không gửi ERP được.
// ⚠ ERP gọi SAU commit và KHÔNG làm hỏng việc bỏ tem: lỗi thì trả `erp.ok=false` để FE báo, bấm "Gửi lại ERP" sau.
async function boTemKhoiPhieu(giaoHangId, dongId, lyDo, actorId) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do bỏ tem khỏi phiếu', { status: 422, errorCode: 'NO_LY_DO' });
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai === 'HUY') throw new AppError('Phiếu đã bị hủy', { status: 409, errorCode: 'DA_HUY' });

  if (Number(gh.so_tem) <= 1) {
    const kq = await huyPhieuGiao(giaoHangId, `Bỏ tem cuối: ${ly}`, actorId);
    return { ...kq, huy_ca_phieu: true };
  }
  if (!(await repo.coQuyenXoaDongPhieu())) {
    throw new AppError('Chưa cấp quyền xóa dòng phiếu giao (chạy migration 143) — chưa bỏ được tem',
      { status: 409, errorCode: 'THIEU_MIGRATION' });
  }

  const dong = await withTransaction(async (client) => {
    const k = await repo.khoaPhieuGiaoTx(client, giaoHangId);
    if (!k || k.trang_thai !== gh.trang_thai) {
      throw new AppError('Phiếu vừa được người khác xử lý — tải lại', { status: 409, errorCode: 'DA_DOI' });
    }
    if (k.dong.length <= 1) {
      throw new AppError('Phiếu chỉ còn 1 tem — tải lại rồi bỏ (sẽ hủy cả phiếu)', { status: 409, errorCode: 'DA_DOI' });
    }
    const d = await repo.docDongPhieuTx(client, giaoHangId, dongId);
    if (!d) throw new AppError('Tem không còn trong phiếu — tải lại', { status: 404, errorCode: 'NOT_FOUND' });
    if (gh.trang_thai === 'DA_GIAO') {
      const sl = Number(d.so_luong_giao) || 0;
      if ((Number(d.sl_da_giao) || 0) < sl || (d.nguon === 'SUA' && (Number(d.sl_da_giao_sua) || 0) < sl)) {
        throw new AppError(`Không bỏ được: sổ cái tem ${d.ma_tem} đã thay đổi (đã giao ${Number(d.sl_da_giao) || 0} < ${sl} của phiếu)`,
          { status: 409, errorCode: 'SO_CAI_LECH' });
      }
      await repo.truSoGiaoDong(client, d, actorId);
    }
    await repo.xoaDongPhieuTx(client, d.id);
    return d;
  });

  try { await repo.insertBoTemAudit(giaoHangId, gh, dong, ly, actorId); } catch (e) { /* best-effort */ }
  sockets.emit('delivery:updated', { giaoHangId, stage: 'BO_TEM' });
  sockets.emit('dashboard:refresh', {});

  let erpKq = null;
  if (gh.trang_thai === 'DA_GIAO') {
    try {
      const kq = await guiLaiErp(giaoHangId, actorId); // giữ IDMES cũ của phiếu (`guiErpPhieuGiao`)
      erpKq = { ok: true, ma_phieu_giao: kq.ma_phieu_giao };
    } catch (e) {
      erpKq = { ok: false, loi: e.message };
    }
  }
  return { ...(await getDetail(giaoHangId)), bo_tem: dong.ma_tem, erp: erpKq };
}

// ─── THÊM TEM VÀO PHIẾU GIAO ĐÃ LẬP (15/12/2026) ─────────────────────────────────────────────
// Ngược với Bỏ tem: quên tích 1 tem lúc lập phiếu ⇒ thêm vào CHÍNH phiếu đó (nút "+" ở panel Phiếu giao), khỏi lập phiếu mới.
//   `items` = [{ temId, nguon, soLuong }] (soLuong trống = giao hết phần còn lại của nguồn đó).
// Điều kiện từng tem (kiểm LẠI sau khi khóa phiếu + tem): chưa HỦY · đã được GN tích (mig 092; thiếu cột thì bỏ qua như
//   màn Giao) · còn giao đúng nguồn ≥ SL · CHƯA có dòng cùng nguồn trong phiếu (`addTem` ON CONFLICT sẽ GHI ĐÈ SL — với phiếu
//   đã giao là lệch sổ cái) ⇒ muốn đổi SL thì Bỏ tem rồi thêm lại.
// Phiếu `DA_GIAO` ⇒ cộng sổ cái dòng mới ngay (`congSoGiaoDong`), tem sang DONE_DELIVERY, GỬI LẠI PHIẾU SANG ERP với đủ tem
//   (cùng số phiếu + IDMES lượt gửi gần nhất — như Bỏ tem). Phiếu `TAO` chỉ thêm dòng, chốt giao như cũ.
// ⚠ ERP gọi SAU commit, lỗi không làm hỏng việc thêm: trả `erp.ok=false` để FE báo, bấm "Gửi lại ERP" sau.
async function themTemVaoPhieu(giaoHangId, items, actorId) {
  const dsGui = dongTuBody(items, null).filter((x) => /^[0-9a-f-]{36}$/i.test(String(x.temId || '')));
  const list = [...new Map(dsGui.map((x) => [`${x.temId}-${x.nguon}`, x])).values()];
  if (!list.length) throw new AppError('Chọn ít nhất một tem để thêm', { status: 422, errorCode: 'NO_TEM' });
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai === 'HUY') throw new AppError('Phiếu đã hủy — không thêm tem được', { status: 409, errorCode: 'DA_HUY' });
  const coTich = await repo.coCotTichGiao();
  const daGiao = gh.trang_thai === 'DA_GIAO';
  const temIds = [...new Set(list.map((x) => String(x.temId)))];

  const them = await withTransaction(async (client) => {
    const k = await repo.khoaPhieuGiaoTx(client, giaoHangId);
    if (!k || k.trang_thai !== gh.trang_thai) {
      throw new AppError('Phiếu vừa được người khác xử lý — tải lại', { status: 409, errorCode: 'DA_DOI' });
    }
    await repo.khoaTemTx(client, temIds);
    chanNhieuKhach(await repo.donHangCuaTems([...new Set([...k.dong.map((d) => String(d.tem_id)), ...temIds])], client));
    const daCo = new Set(k.dong.map((d) => `${d.tem_id}-${d.nguon === 'SUA' ? 'SUA' : 'KCS'}`));
    const so = await repo.soCaiTemThemTx(client, temIds, coTich);
    const out = [];
    for (const it of list) {
      const t = so.get(String(it.temId));
      if (!t) throw new AppError('Có tem không tồn tại — tải lại danh sách', { status: 404, errorCode: 'NOT_FOUND' });
      const ma = t.ma_tem;
      const tenNguon = it.nguon === 'SUA' ? 'nguồn Sửa' : 'nguồn KCS';
      if (t.trang_thai === 'HUY') throw new AppError(`Tem ${ma} đã bị hủy`, { status: 409, errorCode: 'TEM_HUY' });
      if (!t.da_tich_giao) {
        throw new AppError(`Tem ${ma} chưa được GN tích — tích ở Chờ GN tích rồi mới thêm vào phiếu`, { status: 409, errorCode: 'CHUA_TICH' });
      }
      if (daCo.has(`${it.temId}-${it.nguon}`)) {
        throw new AppError(`Tem ${ma} (${tenNguon}) đã có trong phiếu — muốn đổi SL thì Bỏ tem rồi thêm lại`, { status: 409, errorCode: 'DA_CO' });
      }
      const con = Number(it.nguon === 'SUA' ? t.con_sua : t.con_kcs) || 0;
      if (con <= 0) throw new AppError(`Tem ${ma} không còn SL chờ giao (${tenNguon})`, { status: 409, errorCode: 'HET_SL' });
      const sl = it.soLuong != null && Number(it.soLuong) > 0 ? Math.floor(Number(it.soLuong)) : con;
      if (sl > con) throw new AppError(`Tem ${ma} chỉ còn ${con} pcs chờ giao (${tenNguon}), không thêm ${sl} được`, { status: 409, errorCode: 'VUOT_SL' });
      await repo.addTem(client, giaoHangId, it.temId, sl, it.nguon, actorId);
      const dong = { tem_id: String(it.temId), ma_tem: ma, nguon: it.nguon, so_luong_giao: sl };
      if (daGiao) await repo.congSoGiaoDong(client, dong, actorId);
      daCo.add(`${it.temId}-${it.nguon}`);
      out.push(dong);
    }
    return out;
  });

  try { await repo.insertThemTemAudit(giaoHangId, gh, them, actorId); } catch (e) { /* best-effort */ }
  if (daGiao) {
    for (const t of [...new Set(them.map((x) => x.tem_id))]) {
      await tracking.moveByTem(t, 'DONE_DELIVERY', actorId).catch((e) => console.warn(`[them-tem-phieu-giao] dòng chảy ${t}: ${e.message}`));
    }
  }
  sockets.emit('delivery:updated', { giaoHangId, stage: 'THEM_TEM' });
  sockets.emit('dashboard:refresh', {});

  let erpKq = null;
  if (daGiao) {
    try {
      const kq = await guiLaiErp(giaoHangId, actorId); // giữ IDMES cũ của phiếu (`guiErpPhieuGiao`)
      erpKq = { ok: true, ma_phieu_giao: kq.ma_phieu_giao };
    } catch (e) {
      erpKq = { ok: false, loi: e.message };
    }
  }
  return { ...(await getDetail(giaoHangId)), them_tem: them, erp: erpKq };
}

async function confirmGiao(giaoHangId, actorId) {
  // Mọi kiểm tra nằm TRONG transaction (`chotGiaoTx`) — kiểm ngoài transaction thì 2 lượt bấm cùng lúc cùng lọt.
  await withTransaction((client) => chotGiaoTx(client, giaoHangId, actorId));
  return sauChotGiao(giaoHangId, actorId);
}

// Việc SAU khi chốt giao đã commit (không chặn nghiệp vụ): dòng chảy, audit, ERP, socket.
async function sauChotGiao(giaoHangId, actorId) {
  const gh = await repo.getGiaoHang(giaoHangId);
  // Theo dõi dòng chảy: các tem trong phiếu giao → trạm DONE_DELIVERY.
  const tems = await repo.getGiaoHangTems(giaoHangId);
  for (const t of tems) await tracking.moveByTem(t.tem_id || t.id, 'DONE_DELIVERY', actorId);
  // Ghi audit_log (ai giao / lúc nào / SL bao nhiêu) — best-effort, không chặn luồng giao.
  try { await repo.insertGiaoAudit(giaoHangId, gh.ma_phieu_giao, tems, actorId); } catch (e) { /* bỏ qua */ }
  // Đẩy phiếu sang ERP — CHẠY NGẦM, KHÔNG `await`: nghiệp vụ đã ghi xong vào MES, ERP chỉ là bên nhận
  // tin. `guiPhieuGiao` không bao giờ ném lỗi; hỏng thì có vết ở *Hệ thống > Cài đặt API > Lịch sử*.
  guiErpPhieuGiao(giaoHangId, actorId);
  sockets.emit('delivery:updated', { giaoHangId, stage: 'DA_GIAO' });
  sockets.emit('dashboard:refresh', {});
  return getDetail(giaoHangId);
}

// Dựng payload phiếu giao rồi bắn sang ERP.
// ⚠⚠ HỢP ĐỒNG proc `MES_spr_MES2SQ0` — ĐÚNG 4 tham số, không hơn: `IDPhieuGiao` · `Ngayct` ·
//   `user` · `DsTemGiao`. (Bản 04/09/2026 gửi 8 trường tự đặt — MaPhieuGiao/Ngaygiao/Khachhang/
//   ChiTiet[]… — nên router ERP nhận `undefined` cả 4 tham số và proc GHI RỖNG mà vẫn trả
//   `success:true`. Sửa 16/09/2026 theo router ERP người dùng gửi.)
// ⚠ Bọc try/catch TOÀN BỘ: kể cả câu đọc dữ liệu mô tả hỏng cũng không được kéo theo lỗi cho `confirmGiao`.
// ⚠ TRẢ kết quả `{ ok, error?, bo_qua? }` của `erp.guiPhieuGiao` — nhánh `confirmGiao` không `await`
//   nên không dùng tới, nhưng nút "Gửi lại ERP" thì cần để báo cho người bấm. Lỗi vẫn bị NUỐT như cũ.
// ID phiếu do ERP cấp có dạng `SQ026LA-009650`; mã MES tự sinh khi ERP lỗi là `PG0001` (`nextMaPhieuGiao`).
const laIdErp = (ma) => !!ma && !/^PG\d+$/i.test(String(ma).trim());

// Ghi 1 dòng LỖI vào lịch sử API khi CHƯA đủ điều kiện gửi — để dòng đó hiện ở *Cài đặt API › Lịch sử* kèm
//   nút "Gửi lại ERP" (nếu im lặng bỏ qua thì phiếu biến mất khỏi mọi chỗ tra cứu).
async function ghiChuaGui(giaoHangId, gh, loi, actorId) {
  await ghiLog('ERP_GUI_PHIEU_GIAO', {
    // Lượt KHÔNG gọi ERP ⇒ ID kết nối MES sinh riêng (không tiêu dãy IDMES); mã phiếu vẫn nằm trong `gui`.
    thanhCong: false, idBanGhi: giaoHangId, idMes: taoIdKetNoi('PG'), url: env.erp.guiPhieuGiaoUrl,
    gui: { IDPhieuGiao: gh.ma_phieu_giao }, loi, actorId,
  });
}

// ⚠⚠ MỖI PHIẾU GIAO ĐÚNG 1 IDMES (23/12/2026, ca SQ026LA-013755): đã từng gửi — kể cả lần đó LỖI — thì mọi lần sau (thêm / bỏ
//   tem, nút Gửi lại) dùng lại đúng số cũ (`repo.idMesCuaPhieu`), proc ERP xóa phiếu cùng số rồi ghi lại. Trước đây chỉ nhận số
//   của lần THÀNH CÔNG ⇒ ERP đang lỗi mà thêm tem là cấp số thứ 2, hai dòng lịch sử cùng được gửi lại.
// ⚠ Các lượt gửi của CÙNG phiếu xếp hàng: lượt đầu còn đang chờ ERP thì chưa có dòng lịch sử ⇒ lượt sau không thấy số cũ. Tới
//   lượt mới đọc lại phiếu + tem (thân gửi luôn là danh sách tem hiện tại).
const hangGuiPhieu = new Map(); // giao_hang.id → promise lượt gửi cuối
const guiErpPhieuGiao = (giaoHangId, actorId) => xepHangPhieu(giaoHangId, () => guiErpPhieuGiaoMotLuot(giaoHangId, actorId));
function xepHangPhieu(giaoHangId, lam) {
  const khoa = String(giaoHangId);
  const p = (hangGuiPhieu.get(khoa) || Promise.resolve()).then(lam, lam);
  hangGuiPhieu.set(khoa, p);
  const don = () => { if (hangGuiPhieu.get(khoa) === p) hangGuiPhieu.delete(khoa); };
  p.then(don, don);
  return p;
}

async function guiErpPhieuGiaoMotLuot(giaoHangId, actorId) {
  let gh = {};
  try {
    gh = await repo.getGiaoHang(giaoHangId);
    if (!gh || gh.trang_thai === 'HUY') return { ok: false, error: 'Phiếu đã hủy — không gửi ERP' };
    const tems = await repo.getGiaoHangTems(giaoHangId);
    // ⚠⚠ CHỈ GỬI KHI ĐÃ CÓ ID PHIẾU GIAO CỦA ERP + CÓ DỮ LIỆU (người dùng chốt 26/09/2026): phiếu đang mang
    //   mã MES tự sinh (ERP không cấp được số lúc lập) mà gửi đi thì `@pID` là mã ERP không hề biết. Ghi 1 dòng
    //   lỗi ⇒ bấm "Gửi lại ERP" (Cài đặt API › Lịch sử / panel phiếu giao) sẽ xin ID rồi mới gửi.
    if (!laIdErp(gh.ma_phieu_giao)) {
      const loi = `Chưa có ID phiếu giao của ERP (đang mang mã MES ${gh.ma_phieu_giao}) — bấm "Gửi lại ERP" để xin ID rồi gửi`;
      await ghiChuaGui(giaoHangId, gh, loi, actorId);
      return { ok: false, error: loi, chua_co_id: true };
    }
    const dsTem = erp.dsTemGiao(tems);
    if (!dsTem) {
      const loi = 'Phiếu không có mã tem nào để gửi';
      await ghiChuaGui(giaoHangId, gh, loi, actorId);
      return { ok: false, error: loi, thieu_du_lieu: true };
    }
    const ngc = chuoiNgc(await repo.dsNgcCuaPhieu(giaoHangId)); // `@pNGC` (23/12/2026)
    // ⚠ Cấp IDMES SAU mọi guard — mỗi lần cấp là tiêu 1 số của dãy dùng chung.
    const cu = await repo.idMesCuaPhieu(giaoHangId);
    const idMes = cu != null ? cu : await capIdMes('gui-erp-phieu-giao');
    if (idMes == null) return { ok: false, error: 'Không cấp được IDMES (ID kết nối)' };
    return await erp.guiPhieuGiao({
      IDMES: idMes,
      IDPhieuGiao: gh.ma_phieu_giao,
      // Ngày chứng từ = NGÀY GIAO của phiếu (lùi về hôm nay nếu thiếu).
      Ngayct: ngayErp(gh.ngay_giao),
      user: await erp.tenDangNhap(actorId),
      DsTemGiao: dsTem,
      NGC: ngc,
    }, { giaoHangId, actorId });
  } catch (e) {
    console.error(`[gui-erp-phieu-giao] ✗ Không gửi được (phiếu ${(gh && gh.ma_phieu_giao) || giaoHangId}): ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// ─── GỬI LẠI PHIẾU GIAO SANG ERP (bằng tay) ───────────────────────────────────────────────────
// ⚠⚠ VÌ SAO CẦN: chiều đẩy chạy NGẦM và KHÔNG BAO GIỜ ném lỗi ⇒ ERP hỏng thì phiếu vẫn giao bình
//   thường trong MES, nhưng bên ERP **không có gì cả** và chẳng ai biết cho tới khi mở
//   *Hệ thống → Cài đặt API → Lịch sử*. Trước khi có nút này, phiếu đã trượt là **mất luôn** — không
//   có đường nào đẩy lại ngoài việc sửa tay dưới DB.
//   Ca thật: 16/09 → 18/09/2026 có 3 phiếu (`SQ026LA-009547` · `-009612` · `-009650`) ăn HTTP 500
//   *"MES_spr_MES2SQ0 expects parameter '@pID', which was not supplied"* — lỗi nằm ở ROUTER ERP
//   (`request.input('pIDPhieuGiao', …)` trong khi proc khai `@pID`), payload MES gửi đã đúng hợp đồng.
//   Sửa xong bên ERP thì bấm nút này để đẩy lại 3 phiếu đó, không phải giao lại hàng.
// ⚠ Khác 2 đường gọi kia: hàm này **CÓ `await`** và TRẢ KẾT QUẢ cho người bấm (họ đang đứng chờ để
//   biết ERP đã nhận chưa) — đừng chạy ngầm ở đây.
// ⚠ CHỈ cho phiếu ĐÃ XÁC NHẬN GIAO: phiếu `TAO` chưa cộng sổ cái, phiếu `HUY` thì ERP không nên nhận.
// `idMesCu` = IDMES của dòng lịch sử được bấm "Gửi lại" (Cài đặt API) / hàng đợi. Khác số đang dùng của phiếu (phiếu cũ lỡ có
//   2 số) ⇒ 409, không gửi: gửi cả 2 số là ERP nhận 1 phiếu 2 lần. Hàng đợi gặp 409 thì bỏ qua dòng đó.
async function guiLaiErp(giaoHangId, actorId, idMesCu = null) {
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai !== 'DA_GIAO') {
    throw new AppError('Chỉ gửi lại được phiếu ĐÃ xác nhận giao', { status: 409, errorCode: 'CHUA_GIAO' });
  }
  if (idMesCu != null) {
    const dung = await repo.idMesCuaPhieu(giaoHangId);
    if (dung == null) {
      throw new AppError(`ID kết nối ${idMesCu} đã báo ERP hủy — bấm "Gửi lại ERP" ở phiếu giao ${gh.ma_phieu_giao}`,
        { status: 409, errorCode: 'ID_KHAC_PHIEU' });
    }
    if (Number(dung) !== Number(idMesCu)) {
      throw new AppError(`Phiếu ${gh.ma_phieu_giao} đang gửi ERP bằng ID kết nối ${dung} — không gửi lại dòng mang ID ${idMesCu} (ERP sẽ nhận 2 lần). Bấm gửi lại ở dòng ${dung}.`,
        { status: 409, errorCode: 'ID_KHAC_PHIEU' });
    }
  }
  const ma0 = gh.ma_phieu_giao;
  const tems = await repo.getGiaoHangTems(giaoHangId);
  if (!erp.dsTemGiao(tems)) {
    throw new AppError('Phiếu không có mã tem nào — không có dữ liệu để gửi ERP', { status: 409, errorCode: 'THIEU_DU_LIEU' });
  }
  // Phiếu đang mang mã MES tự sinh ⇒ XIN ID ERP TRƯỚC, đổi mã phiếu sang ID đó rồi mới gửi.
  if (!laIdErp(gh.ma_phieu_giao)) {
    let moi = null;
    try { moi = await erp.layIdPhieuGiao(actorId); } catch { moi = null; }
    if (!moi) {
      throw new AppError('Chưa lấy được ID phiếu giao từ ERP (API "Lấy ID phiếu giao" lỗi hoặc đang tắt) — chưa gửi',
        { status: 409, errorCode: 'CHUA_CO_ID' });
    }
    if (await repo.maPhieuGiaoDaDung(moi)) {
      throw new AppError(`ERP cấp số "${moi}" nhưng MES đã có phiếu mang mã này — chưa gửi, thử lại sau`,
        { status: 409, errorCode: 'TRUNG_ID' });
    }
    await repo.doiMaPhieuGiao(giaoHangId, gh.ma_phieu_giao, moi, actorId);
    gh.ma_phieu_giao = moi;
  }
  const kq = await guiErpPhieuGiao(giaoHangId, actorId);
  // `guiErpPhieuGiao` nuốt mọi lỗi (trả undefined khi ném) ⇒ chuẩn hóa về 1 hình dạng cho FE.
  if (kq && kq.ok) return { ok: true, ma_phieu_giao: gh.ma_phieu_giao, so_tem: tems.length, doi_ma: !laIdErp(ma0) };
  if (kq && kq.bo_qua) {
    throw new AppError('API "Gửi phiếu giao" đang TẮT ở Hệ thống → Cài đặt API',
      { status: 409, errorCode: 'API_DANG_TAT' });
  }
  throw new AppError((kq && kq.error) || 'ERP không nhận được phiếu — xem Hệ thống → Cài đặt API → Lịch sử',
    { status: 502, errorCode: 'ERP_LOI' });
}

// ─── NÚT "GỬI LẠI ERP" Ở PHIẾU GIAO, LỰA CHỌN "CẤP SỐ CT MỚI" (23/12/2026, người dùng chốt; mặc định là giữ số = `guiLaiErp`) ───
// Proc ERP chỉ ghi đè được phiếu cũ khi `soctcu` = IDMES gửi lại và `Muser` = 'MES'. Phiếu lỡ có 2 IDMES hoặc đã có người lưu lại
//   trên ERP ⇒ proc tự ghi sang SỐ KHÁC mà không báo: ERP có 2 phiếu, MES không biết số mới. MES không thấy `Muser` ⇒ người bấm chọn.
//   Nên: xin số mới → báo hủy MỌI IDMES còn hiệu lực của phiếu (kể cả lần gửi lỗi — timeout có thể ERP đã ghi) → đổi số trên MES →
//   gửi như phiếu mới (IDMES mới, giữ ngày giao + người gửi đầu).
// ⚠ Hủy không được ⇒ DỪNG, số trên MES giữ nguyên, bấm lại làm tiếp phần còn thiếu. Gửi không được ⇒ phiếu đã mang số mới, hàng đợi tự
//   gửi lại đúng số + IDMES mới.
// ⚠ Phiếu CHƯA TỪNG gửi / còn mang mã MES tự sinh ⇒ không có gì để hủy, gửi như thường.
// ⚠ Mỗi lời gọi 1 lần thử, chờ lâu hơn: người bấm đang đợi, và bỏ giữa chừng rồi gọi chồng mới sinh phiếu trùng.
const dangLapLai = new Set();
async function lapLaiPhieuErp(giaoHangId, actorId) {
  const khoa = String(giaoHangId);
  if (dangLapLai.has(khoa)) throw new AppError('Phiếu này đang được gửi lại ERP — chờ xong rồi xem kết quả', { status: 409, errorCode: 'DANG_GUI' });
  dangLapLai.add(khoa);
  try {
    const kq = await xepHangPhieu(giaoHangId, () => lapLaiMotLuot(giaoHangId, actorId));
    return kq || await guiLaiErp(giaoHangId, actorId);
  } finally { dangLapLai.delete(khoa); }
}

// null = không cần số mới (bên gọi gửi lại như cũ).
async function lapLaiMotLuot(giaoHangId, actorId) {
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai !== 'DA_GIAO') throw new AppError('Chỉ gửi lại được phiếu ĐÃ xác nhận giao', { status: 409, errorCode: 'CHUA_GIAO' });
  const maCu = gh.ma_phieu_giao;
  const ls = await repo.lichSuGuiPhieu(giaoHangId);
  const con = ls.filter((r) => !r.da_huy);
  if (!laIdErp(maCu) || !ls.length) return null;

  const dsTem = erp.dsTemGiao(await repo.getGiaoHangTems(giaoHangId));
  if (!dsTem) throw new AppError('Phiếu không có mã tem nào — không có dữ liệu để gửi ERP', { status: 409, errorCode: 'THIEU_DU_LIEU' });
  for (const [ma, ten] of [['ERP_LAY_ID_PHIEU_GIAO', 'Lấy ID phiếu giao'], ['ERP_GUI_HUY_IDMES', 'Hủy chứng từ theo IDMES'], ['ERP_GUI_PHIEU_GIAO', 'Gửi phiếu giao']]) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await apiBat(ma))) throw new AppError(`API "${ten}" đang TẮT ở Hệ thống → Cài đặt API`, { status: 409, errorCode: 'API_DANG_TAT' });
  }
  const maMoi = await erp.layIdPhieuGiao(actorId);
  if (!maMoi) throw new AppError('ERP chưa cấp được số phiếu mới — chưa thay đổi gì, bấm lại sau', { status: 502, errorCode: 'CHUA_CO_ID' });
  if (await repo.maPhieuGiaoDaDung(maMoi)) {
    throw new AppError(`ERP cấp số "${maMoi}" nhưng MES đã có phiếu mang số này — chưa thay đổi gì, bấm lại sau`, { status: 409, errorCode: 'TRUNG_ID' });
  }
  const NguoiHuy = await erp.tenDangNhap(actorId);
  for (const r of con) {
    // eslint-disable-next-line no-await-in-loop
    const h = await erpHuy.guiHuyIdMes({ IDMES: r.idm, NguoiHuy, Lydohuy: 'Gửi lại phiếu giao', Nguon: 'PHIEU_GIAO' },
      { idBanGhi: giaoHangId, maHien: maCu, actorId, timeoutMs: 30000, retry: 1 });
    if (!h.ok) {
      throw new AppError(`ERP chưa hủy được phiếu cũ ${maCu} (ID ${r.idm}) — chưa gửi phiếu mới, bấm lại sau. ${h.error || ''}`.trim(),
        { status: 502, errorCode: 'ERP_CHUA_HUY' });
    }
  }
  await repo.doiMaPhieuGiao(giaoHangId, maCu, maMoi, actorId);
  sockets.emit('delivery:updated', { giaoHangId, stage: 'DOI_SO' });
  const idMes = await capIdMes('gui-erp-phieu-giao');
  const kq = idMes == null ? { ok: false, error: 'Không cấp được IDMES (ID kết nối)' } : await erp.guiPhieuGiao({
    IDMES: idMes, IDPhieuGiao: maMoi, Ngayct: ngayErp(gh.ngay_giao), DsTemGiao: dsTem,
    user: ls[ls.length - 1].nguoi || NguoiHuy,
    NGC: chuoiNgc(await repo.dsNgcCuaPhieu(giaoHangId)),
  }, { giaoHangId, actorId, timeoutMs: 60000, retry: 1 });
  if (!kq.ok) {
    throw new AppError(`Đã hủy phiếu cũ ${maCu}, phiếu nay mang số ${maMoi} nhưng ERP chưa nhận — hệ thống sẽ tự gửi lại. ${kq.error || ''}`.trim(),
      { status: 502, errorCode: 'ERP_LOI' });
  }
  return { ok: true, ma_cu: maCu, ma_phieu_giao: maMoi, so_da_huy: con.length, doi_ma: true };
}

// ─── ĐẶT "GIAO HÀNG TẠI" CHO PHIẾU ĐÃ LẬP (dùng khi IN LẠI) ────────────────────────────────
// Lúc TẠO phiếu, địa điểm được hỏi trước rồi lưu vào chính phiếu (mig 099). Nhưng in LẠI từ tab
// *Phiếu giao* / 2 sidebar thì phiếu đã tồn tại ⇒ muốn đổi nơi giao phải ghi đè vào phiếu, nếu không
// tờ in ra vẫn mang địa điểm cũ mà người dùng tưởng đã sửa.
// ⚠⚠ GHI ĐÈ VÀO PHIẾU là CỐ Ý (không phải "chỉ áp cho lần in này"): địa điểm là thuộc tính của
//   CHUYẾN GIAO — in 2 tờ cho cùng một phiếu mà mỗi tờ một nơi giao thì không đối soát được.
//   Mọi lần đổi đều ghi `audit_log` (`SUA_GIAO_HANG_TAI`, lưu cả giá trị cũ).
// ⚠ Phiếu ĐÃ HỦY thì chặn — sửa dữ liệu của phiếu không còn hiệu lực chỉ gây hiểu nhầm khi tra cứu.
async function datGiaoHangTai(giaoHangId, giaoHangTai, actorId) {
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai === 'HUY') {
    throw new AppError('Phiếu đã hủy — không sửa được nơi giao', { status: 409, errorCode: 'DA_HUY' });
  }
  const moi = giaoHangTai == null ? '' : String(giaoHangTai).trim().slice(0, 500);
  // Không đổi gì ⇒ không ghi, không audit (in lại nhiều lần không được đẻ ra hàng chục dòng audit).
  if ((gh.giao_hang_tai || '') === moi) return { id: giaoHangId, giao_hang_tai: gh.giao_hang_tai || null, doi: false };

  const kq = await repo.setGiaoHangTai(giaoHangId, moi, actorId);
  if (!kq) {
    throw new AppError('Chưa chạy migration 099 — chưa lưu được "Giao hàng tại"',
      { status: 409, errorCode: 'THIEU_MIGRATION' });
  }
  try { await repo.insertGiaoHangTaiAudit(giaoHangId, gh, moi, actorId); }
  catch (e) { console.error(`[giao-hang] ✗ Ghi audit SUA_GIAO_HANG_TAI lỗi: ${e.message}`); }
  return { id: giaoHangId, giao_hang_tai: kq.giao_hang_tai, doi: true };
}

// ─── KLG HÀNG RCS KHI IN LẠI (mig 102) ────────────────────────────────────────────────────────
// `dong` = [{ id (giao_hang_tem.id), klg }]. Ghi đè vào phiếu (in lại ra đúng số) — như "Giao hàng tại".
async function datKlg(giaoHangId, dong, actorId) {
  const gh = await repo.getGiaoHang(giaoHangId);
  if (!gh) throw new AppError('Phiếu giao không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (gh.trang_thai === 'HUY') throw new AppError('Phiếu đã hủy — không sửa được KLG', { status: 409, errorCode: 'DA_HUY' });
  if (!(await repo.coCotKlg())) {
    throw new AppError('Chưa chạy migration 102 — chưa lưu được KLG', { status: 409, errorCode: 'THIEU_MIGRATION' });
  }
  const ds = (Array.isArray(dong) ? dong : []).filter((d) => d && d.id);
  const n = await repo.setKlgDong(null, giaoHangId, ds, actorId);
  return { id: giaoHangId, so_dong: n };
}

// `sql.DateTime` bên ERP: gửi chuỗi `YYYY/MM/DD` (khuôn của `ghi-in-tem` đang chạy thật).
// ⚠ Cắt ngày bằng giờ LOCAL — `toISOString()` quy về UTC nên giờ VN trước 07:00 sẽ LÙI 1 NGÀY.
function ngayErp(v) {
  const d = v ? new Date(v) : new Date();
  if (Number.isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
}

module.exports = {
  listTemSanSang, listTonKcs, listTemChuaGiao, baoCaoDoanhThu, getDetail, createGiaoHang, listGiaoHang, confirmGiao,
  listTemChoTich, tichTem, boTichTem, moLaiTich, moLaiPhieuGiao, traCuuTemTich,
  historyGiao, doneGiao, huyPhieuGiao, listPhieuGiaoCancelable, boTemKhoiPhieu, themTemVaoPhieu,
  guiErpPhieuGiao, // export để kiểm thực payload + gửi lại bằng tay khi ERP lỗi
  guiLaiErp, lapLaiPhieuErp, datGiaoHangTai, datKlg, donHangCuaTem, xemTruocPhieu, nguoiLapPhieu,
};

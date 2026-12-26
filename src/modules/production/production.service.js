'use strict';

const { withTransaction } = require('../../config/db');
const { coCotChuyenTem } = require('../../utils/temChuyen');
const repo = require('./production.repository');
const anKcs = require('../quality/anKcsCongDoan'); // phần in 2 công đoạn: ẩn tem công đoạn kia cùng đợt (06/12/2026)
const AppError = require('../../utils/AppError');
const erpChoHuy = require('../../utils/erpChoHuy');
const { buildMeta } = require('../../utils/pagination');
const sockets = require('../../sockets');
const tracking = require('../workflow/tracking.service');
const planningRepo = require('../planning/planning.repository');
// ⚠ KHÔNG vòng: `planning.service` chỉ require `production.repository` (không phải service này).
const planningService = require('../planning/planning.service'); // rollbackLenh (Trả về Kỹ thuật)
const release1Erp = require('../planning/release1Erp'); // gộp lệnh ⇒ báo ERP hủy kế hoạch lệnh nguồn + gửi lại lệnh đích
const manualRepo = require('../manualentry/manualentry.repository'); // updateReleaseTx (Trả về Kế hoạch khi đang chạy)
const erpsyncRepo = require('../erpsync/erpsync.repository');     // reopenReadyForPhanIn
const qaRepo = require('../quality/quality.repository');          // qc_tra_ve (badge + lý do ở READY)
const thongBao = require('../thongbao/thongbao.service');         // chuông Kỹ thuật (mig 085)
const {
  caFromParts, ngayTuMaNgayCa, gioBatDauCa, loaiCaCua, loaiCaChiTiet, khoaNhomCa, caDangChay, maNgayCaHopLe, NGAY_CA_SAI,
} = require('../../utils/ca');
const { layBarcodeTem, layNhieuBarcodeTem } = require('../../utils/erpTemBarcode');
const { ghiInTem, taoPayload, laMaTemErp, ghiChuaCoMaErp, ghiChuaGuiDuoc } = require('../../utils/erpGhiInTem');
const { apiChoPhepPhanIn } = require('../../utils/caiDatApi');
const { tenNgc } = require('../../utils/nhaGiaCong'); // tách lệnh theo nhà gia công (27/10/2026)
const { coCotThoInKh, chuanHoaThoIn } = require('../../utils/thoInKeHoach');
const { kiemMaNhanVien } = require('../../utils/maNhanVien');
// Luồng theo tính chất in (mig 126): tem in kiếng nhập loại + hệ số kiếng; tem công đoạn đầu không vào KCS.
const { canNhapKieng, nhanCongDoan } = require('../../utils/luongSanXuat');
const loaiKieng = require('../loaikieng/loaikieng.service');
const loaiKiengRepo = require('../loaikieng/loaikieng.repository');
// Tem ĐÃ KHÓA (tự động sau 48 giờ, hoặc admin khóa tay từng tem) ⇒ chỉ admin sửa / hủy / mở lại (`utils/khoaTem.js`).
//   Bên gọi truyền `{ boQuaKhoa }`.
const { chanTemKhoa, BANG_KHOA, HD_KHOA, HD_MO } = require('../../utils/khoaTem');

// 3 ô kiếng của sidebar in tem (mig 126/127): `can` = lệnh công đoạn IN của phần in kiếng ⇒ bắt buộc nhập; `ds` = danh mục
//   kiếng đang dùng. KHÔNG trả gợi ý / giá trị lần in trước — người in tự nhập cả 3 ô (10/11/2026, người dùng chốt).
//   Lỗi đọc (thiếu bảng) ⇒ { can, ds: [] } — sidebar vẫn mở được, in tem sẽ báo lỗi rõ.
async function kiengCuaLenh(lenh) {
  const can = canNhapKieng(lenh && lenh.luong_sx, lenh && lenh.giai_doan, !!(lenh && lenh.in_kieng));
  if (!can) return { can: false };
  try {
    return { can: true, ds: await loaiKiengRepo.danhSach() };
  } catch (e) {
    return { can: true, ds: [] };
  }
}

// Gắn `phan_in_list` (1 dòng / phần in) cho các lệnh GOM SET — màn Xác nhận chạy tách dòng theo phần in,
// hợp nhất ô ở STT + nút thao tác. Lệnh 1 phần in KHÔNG gắn (FE render như cũ, khỏi phình payload).
// 1 query gộp cho cả danh sách (`phanInRowsByLenh`) thay vì gọi từng lệnh.
async function attachPhanInList(rows, idKey = 'id') {
  const setIds = rows.filter((r) => Number(r.so_phan_in) > 1).map((r) => r[idKey]).filter(Boolean);
  if (!setIds.length) return rows;
  const all = await repo.phanInRowsByLenh(setIds);
  const byLenh = {};
  all.forEach((p) => { (byLenh[p.lenh_san_xuat_id] = byLenh[p.lenh_san_xuat_id] || []).push(p); });
  return rows.map((r) => (byLenh[r[idKey]] ? { ...r, phan_in_list: byLenh[r[idKey]] } : r));
}

async function listCandidates({ search, page, limit, offset }) {
  const { rows, total } = await repo.listProductionCandidates({ search, offset, limit });
  return { items: await attachPhanInList(rows), meta: buildMeta(page, limit, total) };
}

async function getRun(lenhId) {
  const lenhGoc = await repo.getLenhBasic(lenhId);
  if (!lenhGoc) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const phieu = await repo.getActivePhieu(lenhId);
  // ⚠ 24/11/2026: lệnh đã chạy (SAN_XUAT / HOAN_TAT) mà phiếu mới nhất KHÔNG còn DANG_CHAY (vd vừa Chạy hoàn tất) ⇒
  //   `getLenhBasic` lùi về chuyền KẾ HOẠCH ⇒ panel hiện sai chuyền + phân công đầu ca của chuyền kế hoạch (ca thật
  //   LSX14246: chạy 9A9B phân công Cường, hoàn tất xong panel hiện "Chuyền 7A7B" + Tuấn Anh). Lấy chuyền của chính phiếu.
  const lenh = laPhieuDaChay(lenhGoc, phieu) && phieu.chuyen_id && String(phieu.chuyen_id) !== String(lenhGoc.chuyen_id)
    ? { ...lenhGoc, chuyen_id: phieu.chuyen_id, ma_chuyen: phieu.ma_chuyen, ten_chuyen: phieu.ten_chuyen }
    : lenhGoc;
  const tems = phieu ? await repo.getTemsByPhieu(phieu.id) : [];
  const printed = tems.reduce((s, t) => s + (t.trang_thai === 'HUY' ? 0 : (Number(t.so_luong) || 0)), 0);
  // Phần đã in là tem BTP trước — trần riêng (29/10/2026, `kiemTranIn`); FE tính "còn in được" theo ô BTP trước.
  const printedBtp = tems.reduce((s, t) => s + (t.trang_thai === 'HUY' || !t.btp_truoc ? 0 : (Number(t.so_luong) || 0)), 0);
  const [ngungList, ngungActive, dotVai, vaiHuy, phanCong] = phieu
    ? await Promise.all([repo.listNgungByPhieu(phieu.id), repo.getActiveNgung(phieu.id),
                         repo.getLenhDotVaiList(lenhId), repo.listVaiHuyByLenh(lenhId),
                         repo.getPhanCongByPhieu(phieu.id)])
    : [[], null, await repo.getLenhDotVaiList(lenhId), await repo.listVaiHuyByLenh(lenhId), { items: [] }];
  // Lệnh GOM SET = nhiều PHẦN IN khác nhau trong cùng 1 đợt SX (in chung 1 chuyền).
  const soPhanIn = new Set(dotVai.map((d) => d.phan_in_id)).size;
  // Thông tin BỔ SUNG đã ghi của từng đợt vải (mig 077 + 079) — gắn thẳng vào dòng đợt vải cho FE
  // khỏi ghép. ⚠ Chưa chạy migration thì trả [] ⇒ các trường dưới là undefined, sidebar tự ẩn.
  const bsMap = new Map((await repo.lyDoBoSungByLenh(lenhId).catch(() => []))
    .map((r) => [r.dot_vai_ve_id, r]));
  dotVai.forEach((d) => {
    const b = bsMap.get(d.dot_vai_ve_id);
    if (b) Object.assign(d, {
      ly_do_bo_sung_id: b.ly_do_bo_sung_id, ghi_chu_bo_sung: b.ghi_chu_bo_sung,
      ten_ly_do_bo_sung: b.ten_ly_do,
      sl_bo_sung_cty: b.sl_bo_sung_cty, sl_bo_sung_khach: b.sl_bo_sung_khach,
    });
  });
  // Số vải hủy / thiếu CHỜ gắn vào tem in kế tiếp của phiếu (21/10/2026). Lỗi đọc ⇒ null (không chặn sidebar).
  const vaiCho = phieu ? await repo.docVaiChoTem(phieu.id).catch(() => null) : null;
  // Vải HỦY đã ghi sổ của lệnh (28/11/2026, người dùng: "Chạy hoàn tất phải tính luôn SL hủy") — FE xét
  //   đã in + hủy ≥ 50% SL release. Sổ có dòng chênh lệch âm ⇒ cộng thẳng; bỏ dòng gắn tem đã HỦY (như `printed`).
  const printedHuy = Math.max(0, vaiHuy.reduce((s, v) => s + (v.loai === 'HUY' && v.tt_tem !== 'HUY' ? (Number(v.so_luong) || 0) : 0), 0));
  // Số TỪNG PHẦN số lượng / bổ sung (02/12/2026 — Chạy hoàn tất từng phần, `finishRunPhan`). Lỗi đọc ⇒ null ⇒ FE giữ luật cả lệnh.
  const phanSlBs = await repo.soPhanSlBs(lenhId).catch(() => null);
  return { lenh, phieu, tems, printed, printed_btp: printedBtp, printed_huy: printedHuy, phan_sl_bs: phanSlBs,
           ngung_list: ngungList, ngung_active: ngungActive,
           dot_vai: dotVai, vai_huy: vaiHuy, vai_cho_tem: vaiTrong(vaiCho) ? null : vaiCho,
           // Phân công đầu ca của chuyền CHỈ đè khi phiếu ĐANG CHẠY (lượt in kế tiếp sẽ áp nó). Phiếu đã xong ⇒ hiện đúng phân
           //   công THẬT của phiếu (đã dùng cho các tem đã in) — 24/11/2026.
           phan_cong: phieu && phieu.trang_thai === 'DANG_CHAY' ? await phanCongHienThi(lenh, phieu, phanCong) : phanCong,
           goi_y_tem: await goiYTemMeta(lenhId, phieu?.id),
           cong_doan: nhanCongDoan(lenh.luong_sx, lenh.giai_doan, null, !!lenh.in_kieng), // "In kiếng" / "In" / "Ép" (kiếng ủi) / "Ép/Logo" — null với phần in 1 công đoạn
           // Phần in 2 công đoạn ⇒ lệnh của công đoạn CÒN LẠI (sidebar hiện khung công đoạn — chống bấm nhầm lệnh). Lỗi ⇒ [].
           cong_doan_khac: nhanCongDoan(lenh.luong_sx, lenh.giai_doan)
             ? await repo.lenhCongDoanKhac(lenhId, lenh.giai_doan).catch(() => []) : [],
           kieng: await kiengCuaLenh(lenh),
           so_phan_in: soPhanIn, co_gom_set: soPhanIn > 1 };
}

// Phiếu mới nhất của lệnh là lượt chạy THẬT (không HỦY) và lệnh đang ở trạng thái đã chạy.
const laPhieuDaChay = (lenh, phieu) => !!(phieu && phieu.trang_thai !== 'HUY' && lenh && ['SAN_XUAT', 'HOAN_TAT'].includes(lenh.trang_thai));
// Lệnh "nhìn theo phiếu": chuyền = chuyền THỰC TẾ của phiếu (phiếu không có chuyền ⇒ giữ như cũ). Phân công đầu ca nhớ theo
//   CHUYỀN × CA ⇒ phải lấy đúng chuyền phiếu đã / đang chạy, không phải chuyền kế hoạch của lệnh (24/11/2026).
const lenhTheoPhieu = (lenh, phieu) => (lenh && phieu && phieu.chuyen_id ? { ...lenh, chuyen_id: phieu.chuyen_id } : lenh);

// Phân công HIỆN cho sidebar (19/10/2026 — xem `phanCongCaHienTai`): chuyền ĐÃ phân công trong lượt ca hiện tại ⇒
//   trả phân công đang nhớ (`tu_dau_ca`, kèm `dau_ca` = mã ngày ca + người + lúc lưu) — in tem sẽ tự áp vào phiếu,
//   không phải Lưu lại ở từng lệnh. CHƯA ⇒ trả phân công cũ của phiếu (để đổ sẵn ô) + `can_phan_cong_lai` ⇒ FE mở ô
//   nhập, khóa In tem tới khi Lưu. Không suy được ca ⇒ y như trước. Hàm ĐỌC — không ghi gì vào phiếu.
async function phanCongHienThi(lenh, phieu, pc) {
  const pcCa = await phanCongCaHienTai(lenh, phieu.id);
  if (!pcCa) return pc;
  const dauCa = { ma_ngay_ca: pcCa.ma_ngay_ca, nguoi: pcCa.nho ? pcCa.nho.nguoi : null, tg: pcCa.nho ? pcCa.nho.thoi_gian : null };
  if (!pcCa.nho) return { ...pc, can_phan_cong_lai: true, dau_ca: dauCa };
  const n = pcCa.nho;
  return {
    ...pc,
    ca_truong_id: n.ca_truong_id || null, ca_truong_ten: n.ca_truong_ten || null, chuyen_truong: n.chuyen_truong || null,
    tho_in: n.tho_in || null,
    ...(n.co_to_in ? { to_in_id: n.to_in_id || null, ma_to: n.ma_to || null, ten_to: n.ten_to || null } : {}),
    tu_dau_ca: true, dau_ca: dauCa,
  };
}

// ─── "NHẬP ĐẦU CA": NGÀY CA + NGÀY CHỨNG TỪ của lượt in tem (13/10/2026, người dùng chốt) ─────────────────────
// 2 ô này KHÔNG còn tự điền theo giờ / hôm nay: để TRỐNG, thiếu là KHÔNG cho in tem. Người in nhập 1 lần ĐẦU CA;
// các lượt in sau trong CÙNG LƯỢT CA điền lại đúng giá trị đó; hết ca ⇒ trống lại.
//   · Lượt ca = `utils/ca.js caDangChay` theo giờ VN hiện tại + loại ca của tuần × nhóm chuyền (Máy / Bàn / Robot /
//     Khác cài ca riêng ⇒ nhớ RIÊNG từng nhóm; trong 1 nhóm mọi chuyền + mọi máy tính dùng chung giá trị đầu ca).
//   · Nơi nhớ: `production.repository docDauCa / ghiDauCa` (audit_log, không migration). Sửa giữa ca ⇒ giá trị
//     MỚI NHẤT thành giá trị nhớ.
// Lượt ca hiện tại của 1 lệnh. Lỗi ⇒ null (bên gọi tự xử: gợi ý thì bỏ qua, in tem thì vẫn đòi nhập đủ 2 ô).
async function caInTemHienTai(lenhId, phieuId, gSan = null, modeSan = null) {
  const [g, modeMap] = gSan ? [gSan, modeSan] : await Promise.all([repo.goiYTemMeta(lenhId, phieuId), planningRepo.caModeMap()]);
  if (!g) return null;
  // Loại ca lấy theo tuần của NGÀY SẢN XUẤT (bây giờ lùi 6 giờ) — ca đêm vắt sang thứ Hai vẫn theo tuần nó bắt đầu.
  // Ca đêm "ca trước / ca sau" (mig 125) cùng dòng cài đặt ⇒ ca trước: 20:00 ngày 07 là lượt `…08D2`.
  const ct = loaiCaChiTiet(modeMap, `${g.nam_sx}-${g.tuan_sx}`, g.loai_chuyen);
  const ca = caDangChay({ ymd: g.ymd, ymdSx: g.ymd_sx, gio: g.gio, phut: g.phut, loaiCa: ct.loaiCa, caDem: ct.caDem });
  if (!ca.ngay) return null;
  return { khoa: `${khoaNhomCa(g.loai_chuyen) || 'CHUNG'}|${ca.khoa}`, ma_ca: ca.ma, ngay: ca.ngay };
}

// Mã ngày ca nhập có cùng NGÀY với lượt ca đang chạy không (khác ⇒ tem in bù cho ngày khác).
const ngayCaThuocLuot = (ma, ca) => !!ca && !!ca.ngay && String(ma || '').trim().slice(0, 6) === ca.ngay;

// Gợi ý cho lượt in kế tiếp: "ngày ca" = giá trị ĐÃ NHẬP ĐẦU CA của lượt ca hiện tại (chưa ai nhập ⇒ '' — FE để trống,
// bắt nhập) · "từ giờ / đến giờ" như cũ. Lỗi gì cũng trả null — không chặn màn Sản xuất.
// ⚠ KHÔNG trả ngày chứng từ (03/11/2026, người dùng chốt): ô đó luôn mặc định hôm nay ở FE, không kế thừa theo ca.
async function goiYTemMeta(lenhId, phieuId) {
  try {
    const [g, modeMap] = await Promise.all([repo.goiYTemMeta(lenhId, phieuId), planningRepo.caModeMap()]);
    if (!g) return null;
    // Mig 112: tuần cài ca riêng theo loại chuyền (Máy/Bàn/Robot) ⇒ lấy theo loại chuyền của lệnh.
    const mode = loaiCaCua(modeMap, `${g.nam}-${g.tuan}`, g.loai_chuyen);
    const ca = await caInTemHienTai(lenhId, phieuId, g, modeMap);
    const nho = ca ? await repo.docDauCa(ca.khoa).catch(() => null) : null;
    return {
      // Giá trị đầu ca nhớ TRƯỚC 21/10/2026 có thể sai dạng (vd `2610520D1`) ⇒ không điền lại, để người in nhập lại.
      // Dòng nhớ cũ mang ngày của hôm khác (tem in bù trước 03/11/2026) cũng không điền lại — xem `nhoDauCa`.
      ngay_ca: (nho && maNgayCaHopLe(nho.ngay_ca) && ngayCaThuocLuot(nho.ngay_ca, ca) && nho.ngay_ca) || '', khoa_ca: ca ? ca.khoa : '',
      // Hôm nay chưa có mốc nào (tem trước / giờ chạy phiếu) ⇒ "Từ giờ" = giờ bắt đầu CA hiện tại.
      gio_bd: g.gio_bd || gioBatDauCa(g.gio, g.phut, mode), gio_kt: g.gio_kt || '',
    };
  } catch (e) {
    return null;
  }
}

// GUARD của mọi đường in tem (in lẻ · in nhiều tem · gom set · in nhiều lệnh): thiếu Ngày ca / Ngày chứng từ ⇒ 422,
// không tạo tem (đặt TRƯỚC bước xin mã tem ERP — khỏi tiêu số). `body.khoaCa` = lượt ca mà màn hình đang giữ giá trị
// (FE gửi kèm): khác lượt ca hiện tại ⇒ 409 `HET_CA` — sidebar mở sẵn từ ca trước không được in bằng ngày ca cũ.
// Trả lượt ca hiện tại (null nếu không suy được) để in xong thì nhớ lại bằng `nhoDauCa`.
async function kiemNgayCaChungTu(phieu, body) {
  const ngayCa = String((body && body.ngayCa) || '').trim();
  const ngayCt = String((body && body.ngayCt) || '').trim();
  if (!ngayCa || !ngayCt) {
    const thieu = [!ngayCa && 'Ngày ca', !ngayCt && 'Ngày chứng từ'].filter(Boolean).join(' và ');
    throw new AppError(`Chưa nhập ${thieu} — nhập đủ rồi mới in tem được`, { status: 422, errorCode: 'THIEU_NGAY_CA' });
  }
  // 21/10/2026: mã ngày ca phải đúng 8 ký tự YYMMDD + ca (vd 261021HC) — xem `utils/ca.js maNgayCaHopLe`.
  if (!maNgayCaHopLe(ngayCa)) throw new AppError(NGAY_CA_SAI, { status: 422, errorCode: 'NGAY_CA_SAI' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ngayCt) || Number.isNaN(new Date(`${ngayCt}T00:00:00Z`).getTime())) {
    throw new AppError('Ngày chứng từ không hợp lệ', { status: 422, errorCode: 'NGAY_CT_SAI' });
  }
  // 18/11/2026 (người dùng chốt): Từ giờ = Đến giờ (0 phút, vd 20:00 → 20:00) ⇒ không in, chọn lại giờ. Đến giờ < Từ giờ
  //   vẫn hợp lệ (qua đêm). Gương FE `RunPanel gioSxKhongPhut`.
  const gioBd = String((body && body.gioBd) || '').trim().slice(0, 5);
  const gioKt = String((body && body.gioKt) || '').trim().slice(0, 5);
  if (gioBd && gioKt && gioBd === gioKt) {
    throw new AppError(`Từ giờ và Đến giờ đang trùng nhau (${gioBd} → ${gioKt}, 0 phút) — chọn lại giờ rồi mới in tem`,
      { status: 422, errorCode: 'GIO_0_PHUT' });
  }
  const ca = await caInTemHienTai(phieu.lenh_san_xuat_id, phieu.id).catch(() => null);
  const khoaFe = String((body && body.khoaCa) || '').trim();
  if (ca && khoaFe && khoaFe !== ca.khoa) {
    throw new AppError('Đã sang ca mới — nhập lại Ngày ca và Ngày chứng từ của ca này rồi in', { status: 409, errorCode: 'HET_CA' });
  }
  return ca;
}
// GUARD (18/10/2026, người dùng chốt "in tem 15,16 khóa lại nếu phân công chưa có thợ in"): phiếu chưa LƯU phân công
// có thợ in (`phan_cong_san_xuat.tho_in`) ⇒ 422, không tạo tem. Thợ in KẾ HOẠCH (`tho_in_kh`, chỉ điền sẵn ô) không
// tính — phải bấm Lưu ở khối Phân công. Áp mọi đường in tem sản xuất (`printTem` · `printTemBatch` ⇒ in lẻ · Số tem ·
// gom set · in nhiều lệnh); FE khóa nút cùng luật (`RunPanel coThoInPhanCong`).
// ⚠ 19/10/2026 — PHÂN CÔNG ĐẦU CA THEO CHUYỀN (`phanCongCaHienTai`): suy được lượt ca ⇒ phân công hợp lệ là phân công
//   ĐÃ LƯU cho CHUYỀN trong LƯỢT CA HIỆN TẠI (lưu ở bất kỳ lệnh nào của chuyền). Có ⇒ áp vào phiếu này (nếu khác) rồi
//   cho in — ERP `dsthoin` đọc phân công của phiếu nên phải áp TRƯỚC khi tạo tem. Chưa có ⇒ 422 (sang ca mới phải
//   phân công lại). Không suy được ca / đọc trí nhớ lỗi ⇒ lùi về luật cũ (phân công của chính phiếu).
// ⚠⚠ 27/10/2026 (người dùng: "lúc in tem nếu không có tổ không cho lưu giống không có thợ in"): khóa thêm khi phân
//   công CHƯA có TỔ IN — 422 `CHUA_PHAN_CONG_TO_IN`. Chỉ áp khi có cột `phieu_san_xuat.to_in_id` (mig 084) VÀ danh mục
//   tổ in đang có tổ hoạt động (danh mục rỗng thì ô Tổ in bị ẩn ở RunPanel — đòi là khóa chết việc in).
async function canToIn() {
  try { return (await repo.phieuCoCotToIn()) && (await repo.listToIn({})).length > 0; } catch { return false; }
}
async function kiemThoInPhanCong(phieu, actorId = null) {
  // Chuyền của CHÍNH phiếu (24/11/2026 — `lenhTheoPhieu`); phiếu truyền vào thiếu cột chuyền ⇒ đọc lại.
  const chuyenPhieu = phieu.chuyen_id !== undefined ? phieu.chuyen_id
    : ((await repo.getPhieuById(phieu.id).catch(() => null)) || {}).chuyen_id;
  const lenh = lenhTheoPhieu(await repo.getLenhBasic(phieu.lenh_san_xuat_id), { chuyen_id: chuyenPhieu });
  const pcCa = lenh ? await phanCongCaHienTai(lenh, phieu.id) : null;
  if (pcCa) {
    if (!String((pcCa.nho && pcCa.nho.tho_in) || '').trim()) {
      throw new AppError(`Ca ${pcCa.ma_ngay_ca} chưa phân công thợ in cho chuyền ${lenh.ma_chuyen || lenh.ten_chuyen || ''} — `
        + 'chọn thợ in ở khối Phân công rồi bấm Lưu (mỗi đầu ca phân công 1 lần cho chuyền)', { status: 422, errorCode: 'CHUA_PHAN_CONG_THO_IN' });
    }
    if (!(pcCa.nho && pcCa.nho.to_in_id) && await canToIn()) {
      throw new AppError(`Ca ${pcCa.ma_ngay_ca} chưa phân công TỔ IN cho chuyền ${lenh.ma_chuyen || lenh.ten_chuyen || ''} — `
        + 'chọn tổ in ở khối Phân công rồi bấm Lưu', { status: 422, errorCode: 'CHUA_PHAN_CONG_TO_IN' });
    }
    await apPhanCongDauCa(phieu, pcCa.nho, actorId);
    return;
  }
  const pc = await repo.getPhanCongByPhieu(phieu.id);
  if (!String((pc && pc.tho_in) || '').trim()) {
    throw new AppError(`Phiếu ${phieu.ma_phieu_san_xuat || ''} chưa phân công thợ in — chọn thợ in ở khối Phân công rồi bấm Lưu trước khi in tem`
      .replace(/\s+/g, ' '), { status: 422, errorCode: 'CHUA_PHAN_CONG_THO_IN' });
  }
  if (!(pc && pc.to_in_id) && await canToIn()) {
    throw new AppError(`Phiếu ${phieu.ma_phieu_san_xuat || ''} chưa phân công tổ in — chọn tổ in ở khối Phân công rồi bấm Lưu trước khi in tem`
      .replace(/\s+/g, ' '), { status: 422, errorCode: 'CHUA_PHAN_CONG_TO_IN' });
  }
}

// ─── PHÂN CÔNG ĐẦU CA THEO CHUYỀN (19/10/2026, người dùng chốt) ─────────────────────────────────────────────────
// "Phân công đầu ca, máy nào thì nhớ phân công của máy đó, chuyển qua ca khác thì mới phân công lại".
//   · Khóa nhớ = CHUYỀN của lệnh (chuyền thực tế — `batDauChay` / Đổi chuyền ghi vào `lenh_san_xuat.chuyen_id`) ×
//     LƯỢT CA hiện tại (`caInTemHienTai`, cùng luật nhập đầu ca của Ngày ca) — nơi nhớ `repo.docPhanCongDauCa`.
//   · Lưu phân công ở 1 lệnh ⇒ nhớ cho chuyền trong ca + áp ngay cho MỌI phiếu đang chạy của chuyền đó; lệnh bắt đầu
//     chạy sau trong ca tự nhận (`batDauChay`); in tem luôn áp lại trước khi tạo tem (`kiemThoInPhanCong`).
//   · Sang ca mới ⇒ khóa mới chưa có ⇒ màn hiện ô phân công để nhập lại (đổ sẵn người cũ), chưa Lưu thì không in.
//   · Phụ trợ, FAIL-OPEN: lỗi suy ca / đọc trí nhớ ⇒ trả null, mọi chỗ lùi về phân công của chính phiếu như trước.
async function phanCongCaHienTai(lenh, phieuId) {
  try {
    if (!lenh || !lenh.chuyen_id) return null;
    const ca = await caInTemHienTai(lenh.id, phieuId);
    if (!ca) return null;
    const khoa = `${lenh.chuyen_id}|${ca.khoa}`;
    // `ca.khoa` = `<nhóm ca>|<YYMMDD><mã ca>` ⇒ phần sau dấu | cuối là mã ngày ca (vd 261019C1) để hiện cho người dùng.
    return { khoa, ma_ngay_ca: ca.khoa.split('|').pop(), nho: await repo.docPhanCongDauCa(khoa) };
  } catch (e) {
    console.error(`[phan-cong-dau-ca] ✗ Không đọc được phân công đầu ca (lệnh ${lenh && lenh.id}): ${e.message}`);
    return null;
  }
}
// Phân công đang nhớ ⇒ body của `ghiPhanCongPhieu`. Tổ in chỉ gửi khi lúc nhớ đã có cột (mig 084).
const bodyTuNho = (nho) => ({
  caTruongId: nho.ca_truong_id || null, chuyenTruong: nho.chuyen_truong || '', thoIn: nho.tho_in || '',
  ...(nho.co_to_in ? { toInId: nho.to_in_id || null } : {}),
});
// Phân công của phiếu đã TRÙNG phân công đang nhớ chưa (khỏi ghi lại mỗi lần in).
function trungNho(pc, nho) {
  const s = (v) => String(v == null ? '' : v).trim();
  return s(pc && pc.ca_truong_id) === s(nho.ca_truong_id) && s(pc && pc.chuyen_truong) === s(nho.chuyen_truong)
    && s(pc && pc.tho_in) === s(nho.tho_in) && (!nho.co_to_in || s(pc && pc.to_in_id) === s(nho.to_in_id));
}
// Áp phân công đầu ca vào 1 phiếu nếu phiếu đang khác. Trả true nếu có ghi.
async function apPhanCongDauCa(phieu, nho, actorId) {
  const pc = await repo.getPhanCongByPhieu(phieu.id);
  if (trungNho(pc, nho)) return false;
  await ghiPhanCongPhieu(phieu, bodyTuNho(nho), actorId);
  return true;
}

// In tem xong ⇒ nhớ NGÀY CA cho các lượt in sau của lượt ca (chỉ ghi khi KHÁC giá trị đang nhớ). Phụ — không ném lỗi.
// Ngày chứng từ không nhớ (03/11/2026): ngày của từng tem vẫn ghi riêng ở `repo.logNgayCtTem` + lượt báo ERP.
// ⚠ TEM IN BÙ (ngày ca khác ngày của lượt ca đang chạy) KHÔNG nhớ (03/11/2026, người dùng chốt — sự cố sáng 03/11: tem in
//   bù gõ `261102D1` thành giá trị đầu ca của lượt `261103HC`, người sau tự điền ngày hôm qua). Tem đó vẫn in đúng số đã gõ.
async function nhoDauCa(ca, body, actorId) {
  if (!ca) return;
  try {
    const ngayCa = String(body.ngayCa).trim();
    if (!ngayCaThuocLuot(ngayCa, ca)) return;
    const nho = await repo.docDauCa(ca.khoa);
    if (nho && nho.ngay_ca === ngayCa) return;
    await repo.ghiDauCa(ca.khoa, { ngayCa }, actorId);
  } catch (e) { console.error(`[dau-ca] ✗ Không nhớ được ngày ca đầu ca (${ca.khoa}): ${e.message}`); }
}

// ─── VẢI HỦY / VẢI THIẾU THEO TEM (21/10/2026, người dùng chốt) ──────────────────────────────────────────────────
// "Thiếu hay hủy cho theo TEM luôn chứ không theo phần nữa":
//   · Ô Vải hủy / thiếu ở sidebar 1 lệnh = LƯU 1 GIÁ TRỊ CHỜ (lưu lại = THAY, không cộng dồn; 0 = xóa) cho phiếu
//     (`repo.ghiVaiChoTem`). Lượt IN TEM KẾ TIẾP của phiếu gắn số đó vào tem ĐẦU của lượt (sổ `vai_huy.tem_id` + ERP
//     `Soluongloi` / `SOLUONGTHIEU` cùng tem) rồi XÓA số chờ.
//   · In NHIỀU phần in 1 lượt (bảng in của sidebar nhiều lệnh / gom set) mà dòng có nhập SL hủy / thiếu ⇒ ƯU TIÊN số
//     ở bảng, BỎ số chờ của phiếu đó (người dùng: "ưu tiên lấy số lượng hủy thiếu theo nhiều phần in"); bảng không
//     nhập gì ⇒ dùng số chờ.
//   · Gắn + xóa số chờ làm TRONG transaction in tem, khóa theo phiếu (`pg_advisory_xact_lock`) ⇒ 2 lượt in cùng lúc
//     không gắn trùng.
// Route cũ `POST /phieu/:id/vai-huy` (`addVaiHuy`) nay là "lưu số chờ" — giữ tên để FE cũ vẫn gọi được.
const khoaVaiCho = (phieuId) => `vai_cho_tem|${phieuId}`;

// KIỂM LẠI TRẦN 110% TRONG TRANSACTION IN TEM (21/10/2026): kiểm ở đầu hàm chạy NGOÀI transaction ⇒ 2 máy in cùng
// phiếu cùng lúc cùng thấy "còn in được" và cùng tạo tem, vượt trần. Giữ khóa theo phiếu (cùng khóa với số vải chờ —
// advisory lock lồng trong 1 phiên được) rồi đọc lại tổng đã in: lượt sau CHỜ lượt trước commit rồi mới tính.
// TRẦN IN TEM + BTP TRƯỚC (29/10/2026, người dùng chốt: "kế hoạch không bấm BTP khác KH mà in luôn 2 đầu trên cùng 1 máy
//   ⇒ in bao nhiêu BTP trước thì cứ cộng số lượng bấy nhiêu vào đợt đang sản xuất, để in được tem mà không bị chặn"):
//   trần = 110% SL release + Σ tem BTP trước ⇒ tem BTP trước KHÔNG BAO GIỜ bị chặn số lượng; tem thường (không tích BTP
//   trước) ≤ 110% SL release, không tính phần BTP trước. Không có tem BTP trước ⇒ đúng luật 110% cũ.
//   `daIn` / `them` = { thuong, btp } (hoặc 1 số = toàn tem thường). Nguồn DUY NHẤT — gương FE `gomPhanSanXuat.conDuocIn`.
const tachSl = (v) => (typeof v === 'number' ? { thuong: v, btp: 0 } : { thuong: Number(v?.thuong) || 0, btp: Number(v?.btp) || 0 });
function kiemTranIn(target, daIn, them, { tienTo = 'Vượt quá 110% SL release', duoi = '' } = {}) {
  if (!(target > 0)) return;
  const max = Math.floor(target * 1.1);
  const d = tachSl(daIn);
  const t = tachSl(them);
  if (t.thuong > 0 && d.thuong + t.thuong > max) {
    const congBtp = d.btp > 0 ? ` (đã cộng thêm ${d.btp} BTP trước)` : '';
    throw new AppError(
      `${tienTo}${duoi} — tối đa ${max + d.btp}${congBtp}, đã in ${d.thuong + d.btp}, còn được in ${Math.max(0, max - d.thuong)}, đang nhập ${t.thuong}`,
      { status: 422, errorCode: 'OVER_LIMIT' }
    );
  }
}

async function kiemTran110Tx(client, phieuId, target, them) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [khoaVaiCho(phieuId)]);
  if (!(target > 0)) return;
  kiemTranIn(target, await repo.getPrintedTach(phieuId, client), them, { duoi: ' — máy khác vừa in tem cho lệnh này' });
}
const vaiTrong = (v) => !v || (!(v.huy > 0) && !(v.thieu > 0));

async function addVaiHuy(phieuId, { dotVaiId, soLuong, lyDo, loai }, actorId) {
  const qty = Math.max(0, Math.trunc(Number(soLuong) || 0));
  const isThieu = loai === 'THIEU';
  const nhan = isThieu ? 'vải thiếu' : 'vải hủy';
  if (!Number.isFinite(Number(soLuong)) || Number(soLuong) < 0) {
    throw new AppError(`Số lượng ${nhan} không hợp lệ`, { status: 422, errorCode: 'INVALID_QTY' });
  }
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const dotVaiList = await repo.getLenhDotVaiList(phieu.lenh_san_xuat_id);
  if (dotVaiList.length === 0) throw new AppError('Lệnh chưa có phần in', { status: 409, errorCode: 'NO_DOT_VAI' });
  // Nếu không chọn (lệnh chỉ 1 phần in) → mặc định phần in duy nhất.
  const chosen = dotVaiId
    ? dotVaiList.find((d) => d.dot_vai_ve_id === dotVaiId)
    : (dotVaiList.length === 1 ? dotVaiList[0] : null);
  if (qty > 0 && !chosen) throw new AppError(`Chọn phần in cần ghi ${nhan}`, { status: 422, errorCode: 'NO_PHAN_IN' });
  const cu = (await repo.docVaiChoTem(phieuId)) || {};
  const moi = {
    huy: isThieu ? (cu.huy || 0) : qty,
    thieu: isThieu ? qty : (cu.thieu || 0),
    ly_do_huy: isThieu ? (cu.ly_do_huy || null) : (qty ? (lyDo || null) : null),
    ly_do_thieu: isThieu ? (qty ? (lyDo || null) : null) : (cu.ly_do_thieu || null),
    dot_vai_ve_id: (chosen && chosen.dot_vai_ve_id) || cu.dot_vai_ve_id || null,
  };
  try {
    await repo.ghiVaiChoTem(phieuId, moi, actorId);
  } catch (e) {
    throw new AppError(`Chưa lưu được ${nhan}: ${e.message}`, { status: 500, errorCode: 'VAI_HUY_FAILED' });
  }
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: isThieu ? 'vai-thieu' : 'vai-huy' });
  return getRun(phieu.lenh_san_xuat_id);
}

// Trong transaction in tem: khóa phiếu, đọc số chờ, XÓA (ghi dòng 0 kèm tem đã gắn / lý do bỏ). Trả số chờ cũ (hoặc null).
async function nhanVaiChoTx(client, phieuId, actorId, { boQua = false, temId = null } = {}) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [khoaVaiCho(phieuId)]);
  const v = await repo.docVaiChoTem(phieuId, client);
  if (vaiTrong(v)) return null;
  await repo.ghiVaiChoTem(phieuId, {
    huy: 0, thieu: 0, dot_vai_ve_id: null, ly_do_huy: null, ly_do_thieu: null,
    ...(boQua ? { bo_qua: true, ly_do: 'In nhiều phần in có nhập SL hủy / thiếu ở bảng — ưu tiên số ở bảng' } : {}),
    ...(temId ? { gan_tem_id: temId } : {}),
    truoc: { huy: v.huy, thieu: v.thieu },
  }, actorId, client);
  return v;
}

// ─── NHẬP / SỬA VẢI HỦY – THIẾU NGAY Ở TEM (21/10/2026, người dùng chốt) ────────────────────────────────────────
// "Hủy / thiếu vẫn theo ĐỢT VẢI của phần in — 1 phần in nhiều tem, thường in xong tem cuối mới biết thiếu / hủy bao
//   nhiêu ⇒ gán cho 1 TEM ĐẠI DIỆN". Ô ở bảng chi tiết tem (Danh sách tem in): nhập SỐ CỦA TEM (đặt lại, không cộng
//   dồn). Sổ `vai_huy` chỉ có quyền INSERT ⇒ ghi 1 dòng CHÊNH LỆCH (có thể âm) cho đợt vải chọn, gắn `tem_id` ⇒ Σ sổ =
//   số mới. Đổi số đã có ⇒ lý do BẮT BUỘC. Lưu xong gửi lại ERP phiếu in tem (SF0) CÙNG IDMES với số mới (proc ghi đè
//   theo IDMES — `caidatapi/guiLai` dựng `Soluongloi` / `SOLUONGTHIEU` từ sổ gắn tem). Cần mig 118.
// Số hủy / thiếu ĐANG GẮN tem: có dòng `vai_huy.tem_id` ⇒ số của sổ tem (nguon TEM); chưa có (tem in trước
// mig 118) ⇒ số đã gửi ERP lúc in (nguon ERP — số đó nằm ở sổ ĐỢT, chưa gắn tem). Cùng luật cột "Hủy / Thiếu"
// của Danh sách tem in (`listTemDaIn soVai`).
async function vaiHienTaiCuaTem(temId) {
  const vai = await repo.vaiCuaTem(temId);
  if (vai === null) return null;
  if (vai.so_dong > 0) return { huy: vai.huy, thieu: vai.thieu, dot_vai_ve_id: vai.dot_vai_ve_id, nguon: 'TEM' };
  const erp = await repo.vaiErpCuaTem(temId).catch(() => null);
  if (erp && (erp.huy > 0 || erp.thieu > 0)) return { huy: erp.huy, thieu: erp.thieu, dot_vai_ve_id: null, nguon: 'ERP' };
  return { huy: 0, thieu: 0, dot_vai_ve_id: null, nguon: 'TEM' };
}

async function xemVaiTem(temId) {
  const tem = await repo.getTemForCancel(temId);
  if (!tem) throw new AppError('Tem sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const [vai, dots] = await Promise.all([vaiHienTaiCuaTem(temId), repo.getLenhDotVaiList(tem.lenh_san_xuat_id)]);
  return {
    co_cot: vai !== null, huy: vai ? vai.huy : 0, thieu: vai ? vai.thieu : 0, nguon: vai ? vai.nguon : null,
    dot_vai_ve_id: (vai && vai.dot_vai_ve_id) || (dots[0] ? dots[0].dot_vai_ve_id : null),
    dot_vai: dots.map((d) => ({ dot_vai_ve_id: d.dot_vai_ve_id, ma_dot_vai: d.ma_dot_vai, ma_phan: d.ma_phan, mau_vai: d.mau_vai })),
    trang_thai: tem.trang_thai,
  };
}

// Khối "Vải hủy / thiếu" ở panel tem (Danh sách tem in) = `kiemVaiTem` (đọc + kiểm, KHÔNG ghi) → `ghiVaiTem` (ghi sổ +
//   audit) → gửi lại ERP phiếu in tem cùng IDMES.
async function suaVaiTheoTem(temId, body, actorId, { boQuaKhoa = false } = {}) {
  const k = await kiemVaiTem(temId, body, { boQuaKhoa });
  if (!k.doi) return { ...(await xemVaiTem(temId)), doi: false, gui_erp: false };
  await ghiVaiTem(k, actorId);
  // Gửi lại ERP phiếu in tem của tem này (cùng IDMES) — NGẦM; tem chưa từng gửi (API tắt / mã MES) ⇒ bỏ qua.
  const dong = await repo.dongGhiInTemCuoi(temId).catch(() => null);
  if (dong) {
    require('../caidatapi/guiLai').guiLai('ERP_GHI_IN_TEM', dong.id, actorId)
      .catch((e) => console.error(`[vai-theo-tem] ✗ Gửi lại ERP tem ${k.tem.ma_tem}: ${e.message}`));
  }
  sockets.emit('production:updated', { lenhId: k.tem.lenh_san_xuat_id, action: 'vai-theo-tem' });
  return { ...(await xemVaiTem(temId)), doi: true, gui_erp: !!dong };
}

async function kiemVaiTem(temId, { huy, thieu, dotVaiId, lyDo }, { boQuaKhoa = false } = {}) {
  const so = (v, ten) => {
    const n = Number(v);
    if (v === '' || v == null || !Number.isInteger(n) || n < 0) {
      throw new AppError(`${ten} phải là số nguyên ≥ 0`, { status: 422, errorCode: 'INVALID_QTY' });
    }
    return n;
  };
  const moiHuy = so(huy, 'Vải hủy');
  const moiThieu = so(thieu, 'Vải thiếu');
  const tem = await repo.getTemForCancel(temId);
  if (!tem) throw new AppError('Tem sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai === 'HUY') throw new AppError('Tem đã hủy — không ghi vải hủy / thiếu', { status: 409, errorCode: 'DA_HUY' });
  const cu = await vaiHienTaiCuaTem(temId);
  if (cu === null) {
    throw new AppError('Chưa chạy migration 118 (vải hủy / thiếu theo tem)', { status: 409, errorCode: 'CHUA_MIGRATION_118' });
  }
  const dHuy = moiHuy - cu.huy;
  const dThieu = moiThieu - cu.thieu;
  if (!dHuy && !dThieu) return { doi: false, tem };
  await chanTemKhoa(tem, { boQuaKhoa, viec: 'sửa vải hủy / thiếu' });
  const ly = String(lyDo || '').trim();
  if ((cu.huy > 0 || cu.thieu > 0) && !ly) {
    throw new AppError('Tem đã có số vải hủy / thiếu — nhập lý do sửa', { status: 422, errorCode: 'THIEU_LY_DO' });
  }
  const dots = await repo.getLenhDotVaiList(tem.lenh_san_xuat_id);
  const dot = dotVaiId ? dots.find((d) => d.dot_vai_ve_id === dotVaiId) : (dots.length === 1 ? dots[0] : null);
  if (!dot) throw new AppError('Chọn đợt vải của phần in cần ghi hủy / thiếu', { status: 422, errorCode: 'NO_DOT_VAI' });
  return { doi: true, tem, temId, cu, dot, ly, moiHuy, moiThieu, dHuy, dThieu };
}

async function ghiVaiTem({ tem, temId, cu, dot, ly, moiHuy, moiThieu, dHuy, dThieu }, actorId) {
  const phieu = { id: tem.phieu_san_xuat_id, lenh_san_xuat_id: tem.lenh_san_xuat_id };
  const ghi = (soLuong, loai, coTem, lyDoDong) => repo.insertVaiHuy({
    phieuId: phieu.id, lenhId: phieu.lenh_san_xuat_id, dotVaiId: dot.dot_vai_ve_id, phanInId: dot.phan_in_id,
    soLuong, loai, temId: coTem ? temId : null, lyDo: lyDoDong,
  }, actorId);
  const lyDoDong = ly ? `Nhập ở tem: ${ly}` : 'Nhập ở tem';
  if (cu.nguon === 'ERP') {
    // Tem in trước mig 118: số đã gửi ERP đang nằm ở sổ ĐỢT (dòng không gắn tem) ⇒ CHUYỂN sang tem:
    //   trừ số cũ ở sổ đợt + ghi số mới gắn tem ⇒ tổng của đợt đổi đúng (mới − cũ), tem có sổ riêng từ đây.
    //   Luôn ghi ≥ 1 dòng gắn tem (kể cả số 0) để lần sau tem đọc từ sổ tem, không quay về số ERP.
    for (const [cuSl, moiSl, loai] of [[cu.huy, moiHuy, 'HUY'], [cu.thieu, moiThieu, 'THIEU']]) {
      // eslint-disable-next-line no-await-in-loop
      if (cuSl > 0) await ghi(-cuSl, loai, false, `Chuyển sang tem ${tem.ma_tem}`);
      // eslint-disable-next-line no-await-in-loop
      if (moiSl > 0 || loai === 'HUY') await ghi(moiSl, loai, true, lyDoDong);
    }
  } else {
    for (const [delta, loai] of [[dHuy, 'HUY'], [dThieu, 'THIEU']]) {
      // eslint-disable-next-line no-await-in-loop
      if (delta) await ghi(delta, loai, true, lyDoDong);
    }
  }
  await repo.logSuaVaiTem(temId, {
    cu: { huy: cu.huy, thieu: cu.thieu, nguon: cu.nguon },
    moi: { ma_tem: tem.ma_tem, huy: moiHuy, thieu: moiThieu, dot_vai_ve_id: dot.dot_vai_ve_id, ly_do: ly || null },
  }, actorId);
}

// ─── SỬA TEM Ở DANH SÁCH TEM IN (25/10/2026, người dùng yêu cầu: "sửa số lượng, giờ, ca — có gọi API ERP") ───────
// Sửa SỐ LƯỢNG IN · giờ SX bắt đầu/kết thúc · mã ngày ca của 1 tem SẢN XUẤT (tem gốc 15; tem 17 / tem gia công không
// sửa ở đây). Lý do BẮT BUỘC. SL chỉ sửa khi tem CHƯA kiểm (sổ cái KCS/OQC/giao = 0 và chưa có lượt KCS) và tổng đã
// in của phiếu không vượt 110% SL release (cùng luật In tem). Giờ / ca sửa được cả khi đã kiểm (không đụng sổ cái).
// Lưu xong gửi lại phiếu in tem sang ERP (SF0) CÙNG IDMES — proc ghi đè theo IDMES ⇒ ERP nhận số mới, không thêm phiếu.
const GIO_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOAI_BTP = ['THUONG', 'TRUOC', 'CUOI']; // loại BTP của tem khi Sửa tem (22/12/2026)
// Sửa tem khi lượt SF0 lúc in chưa ghi kết quả (xem cuối `suaTem`): dò lại sau 30 s · 2 phút · 5 phút.
const CHO_DO_SF0_MS = [30000, 120000, 300000];
function henGuiLaiSf0SauIn(temId, maTem, actorId, opts = {}, lan = 0) {
  if (lan >= CHO_DO_SF0_MS.length) return;
  setTimeout(async () => {
    try {
      const d = await repo.dongGhiInTemCuoi(temId);
      if (!d) { henGuiLaiSf0SauIn(temId, maTem, actorId, opts, lan + 1); return; }
      if (d.hanh_dong !== 'ERP_GHI_IN_TEM') return; // chỉ có dòng lỗi ⇒ hàng đợi tự gửi lại (SL theo tem)
      await require('../caidatapi/guiLai').guiLai('ERP_GHI_IN_TEM', d.id, actorId, { slTheoTem: true, ...opts });
    } catch (e) {
      console.error(`[sua-tem] ✗ Gửi lại ERP tem ${maTem} sau lượt in: ${e.message}`);
    }
  }, CHO_DO_SF0_MS[lan]).unref?.();
}

async function suaTem(temId, body = {}, actorId, { boQuaKhoa = false } = {}) {
  const ly = String(body.lyDo || '').trim();
  if (!ly) throw new AppError('Nhập lý do sửa tem', { status: 422, errorCode: 'NO_LY_DO' });
  const moi = {};
  if (body.soLuong !== undefined && body.soLuong !== null && body.soLuong !== '') {
    const n = Number(body.soLuong);
    if (!Number.isInteger(n) || n <= 0) throw new AppError('Số lượng in phải là số nguyên > 0', { status: 422, errorCode: 'INVALID_QTY' });
    moi.soLuong = n;
  }
  for (const [k, ten] of [['gioBd', 'Từ giờ'], ['gioKt', 'Đến giờ']]) {
    if (body[k] === undefined) continue;
    const g = String(body[k] || '').trim();
    if (g && !GIO_RE.test(g)) throw new AppError(`${ten} phải dạng HH:MM (24 giờ)`, { status: 422, errorCode: 'GIO_SAI' });
    moi[k] = g || null;
  }
  if (body.maNgayCa !== undefined) {
    const m = String(body.maNgayCa || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!maNgayCaHopLe(m)) throw new AppError(NGAY_CA_SAI, { status: 422, errorCode: 'NGAY_CA_SAI' });
    moi.maNgayCa = m;
    moi.ngayCa = `20${m.slice(0, 2)}-${m.slice(2, 4)}-${m.slice(4, 6)}`;
  }
  // GC MÀU VẢI (ghi chú màu vải của tem, ERP SF0 `GCMauvai`) — sửa được cả khi tem đã kiểm (không đụng sổ cái); rỗng = xóa.
  if (body.gcMauVai !== undefined) {
    const gc = String(body.gcMauVai || '').replace(/\s+/g, ' ').trim();
    if (gc.length > 200) throw new AppError('GC màu vải tối đa 200 ký tự', { status: 422, errorCode: 'GC_MAU_VAI_QUA_DAI' });
    moi.gcMauVai = gc || null;
  }
  // NGÀY CHỨNG TỪ (27/10/2026, người dùng yêu cầu): tem không lưu cột ngày CT — ngày CT là của phiếu in tem đã gửi ERP
  //   (`audit_log` ERP_GHI_IN_TEM `gui.Ngayct`). Sửa = gửi lại phiếu cùng IDMES với ngày CT mới (`guiLai opts.ngayCt`);
  //   tem chưa từng gửi ERP thì không có gì để sửa (409 CHUA_GUI_ERP).
  const dongErp = await repo.dongGhiInTemCuoi(temId).catch(() => null);
  // Ngày CT ĐANG CÓ của tem (11/12/2026): không đổi ⇒ gửi lại SF0 GIỮ NGUYÊN ngày này (không lấy hôm nay).
  const ngayCtCu = await repo.ngayCtHienTaiCuaTem(temId).catch(() => null);
  let ngayCtMoi = null;
  if (body.ngayCt !== undefined && body.ngayCt !== null && String(body.ngayCt).trim() !== '') {
    const v = String(body.ngayCt).trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
      throw new AppError('Ngày chứng từ không hợp lệ', { status: 422, errorCode: 'NGAY_CT_SAI' });
    }
    if (v !== (ngayCtCu || (dongErp && dongErp.ngay_ct) || null)) {
      if (!dongErp) throw new AppError('Tem chưa gửi ERP — không có ngày chứng từ để sửa', { status: 409, errorCode: 'CHUA_GUI_ERP' });
      ngayCtMoi = v;
    }
  }

  // PHÂN CÔNG RIÊNG CỦA TEM (28/10/2026) — `body.phanCong = { caTruongId, chuyenTruong, thoIn, toInId? }`; chỉ ghi khi KHÁC
  //   phân công đang hiện của tem (riêng của tem nếu có, không thì của phiếu). Xem `production.repository PCT_LATERAL`.
  let pcMoi = null; let pcCu = null;
  if (body.phanCong && typeof body.phanCong === 'object') {
    const b = body.phanCong;
    const nhan = await repo.getTemLabelData(temId);
    if (!nhan) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    const coTo = Object.prototype.hasOwnProperty.call(b, 'toInId') && await repo.phieuCoCotToIn();
    const s = (v) => String(v == null ? '' : v).trim();
    const moiPc = {
      ca_truong_id: s(b.caTruongId) || null,
      chuyen_truong: s(b.chuyenTruong).replace(/\s+/g, ' ') || null,
      tho_in: chuanHoaThoIn(b.thoIn) || null,
      ...(coTo ? { to_in_id: s(b.toInId) || null } : {}),
    };
    if (moiPc.ca_truong_id && !/^[0-9a-f-]{36}$/i.test(moiPc.ca_truong_id)) {
      throw new AppError('Ca trưởng không hợp lệ', { status: 422, errorCode: 'CA_TRUONG_SAI' });
    }
    if (coTo && moiPc.to_in_id && !/^[0-9a-f-]{36}$/i.test(moiPc.to_in_id)) {
      throw new AppError('Tổ in không hợp lệ', { status: 422, errorCode: 'TO_IN_SAI' });
    }
    const cuPc = {
      ca_truong_id: nhan.ca_truong_id || null, chuyen_truong: s(nhan.chuyen_truong) || null,
      tho_in: chuanHoaThoIn(nhan.tho_in) || null, ...(coTo ? { to_in_id: nhan.to_in_id || null } : {}),
    };
    if (JSON.stringify(moiPc) !== JSON.stringify(cuPc)) {
      if (!moiPc.tho_in) throw new AppError('Thợ in không được để trống', { status: 422, errorCode: 'CHUA_PHAN_CONG_THO_IN' });
      await chanMaNhanVienSai({ chuyenTruong: moiPc.chuyen_truong, thoIn: moiPc.tho_in });
      pcMoi = moiPc; pcCu = { ...cuPc, ca_truong: nhan.ca_truong || null, ma_to: nhan.ma_to || null };
    }
  }
  // CHUYỀN CỦA RIÊNG TEM (05/11/2026, mig 124): phiếu có nhiều tem nên lưu ở `tem.chuyen_id`; trùng chuyền phiếu ⇒ NULL.
  //   Chỉ chuyền sản xuất: tem sang chuyền gia công thì rời Danh sách tem in + các màn lọc theo loại chuyền.
  let chuyenMoi = null;
  if (body.chuyenId) {
    const id = String(body.chuyenId).trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError('Chuyền không hợp lệ', { status: 422, errorCode: 'CHUYEN_SAI' });
    chuyenMoi = await repo.getChuyenById(id);
    if (!chuyenMoi) throw new AppError('Chuyền không tồn tại', { status: 422, errorCode: 'CHUYEN_SAI' });
    if (chuyenMoi.ma_loai_chuyen === 'GIA_CONG') {
      throw new AppError('Không chuyển tem sản xuất sang chuyền gia công', { status: 422, errorCode: 'CHUYEN_GIA_CONG' });
    }
  }
  // VẢI HỦY / THIẾU CỦA TEM (29/11/2026 — người dùng: "để ở nút Sửa luôn, khối trong panel chỉ hiển thị"): `body.vaiHuy` /
  //   `body.vaiThieu` (+ `body.dotVaiId` khi phần in nhiều đợt). Kiểm + ghi sổ y như `suaVaiTheoTem` (`kiemVaiTem` /
  //   `ghiVaiTem`), lý do = lý do sửa tem; SF0 gửi lại 1 lần ở cuối (dựng hủy / thiếu từ sổ gắn tem).
  let vaiK = null;
  if (body.vaiHuy !== undefined || body.vaiThieu !== undefined) {
    const cuVai = await vaiHienTaiCuaTem(temId);
    const k = await kiemVaiTem(temId, {
      huy: body.vaiHuy !== undefined ? body.vaiHuy : (cuVai ? cuVai.huy : 0),
      thieu: body.vaiThieu !== undefined ? body.vaiThieu : (cuVai ? cuVai.thieu : 0),
      dotVaiId: body.dotVaiId || null, lyDo: ly,
    }, { boQuaKhoa });
    if (k.doi) vaiK = k;
  }
  // SL BỔ SUNG DO CÔNG TY / KHÁCH CỦA TEM (16/11/2026, mig 135 — theo TỪNG TEM): `body.slBsCty` / `body.slBsKhach` (không gửi
  //   khóa = không sửa; trống = xóa). Σ ≤ SL in của tem (SL mới nếu đang sửa SL). Đi ERP ở SF0 của CHÍNH tem ⇒ gửi lại như sửa
  //   trường khác. Sửa được cả khi tem đã kiểm.
  const coBsVao = body.slBsCty !== undefined || body.slBsKhach !== undefined;
  // LOẠI BTP CỦA TEM (22/12/2026, người dùng: "khi sửa cho thêm chức năng sửa nó là BTP hay BTP cuối"): `body.btp` =
  //   'THUONG' | 'TRUOC' | 'CUOI' (gương ô tích BTP trước / BTP cuối lúc in). Đổi VÀO / RA BTP trước chỉ khi tem CHƯA kiểm (BTP trước
  //   không đi KCS ⇒ ẩn / nhả tem ở KCS — `anKcsCongDoan.doiBtpTruocTx`) + kiểm lại trần in 110% (BTP trước có trần riêng).
  //   Thường ↔ BTP cuối chỉ đổi cờ (sửa được cả khi đã kiểm). Gửi lại SF0 (`Labtp` / `LabtpCuoi`) như mọi lần sửa tem.
  let btpMoi = null;
  if (body.btp !== undefined && body.btp !== null && body.btp !== '') {
    btpMoi = String(body.btp).trim().toUpperCase();
    if (!LOAI_BTP.includes(btpMoi)) throw new AppError('Loại BTP chỉ nhận THUONG / TRUOC / CUOI', { status: 422, errorCode: 'BTP_SAI' });
  }

  const kq = await withTransaction(async (client) => {
    const t = await repo.docTemSuaTx(client, temId);
    if (!t) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    if (t.trang_thai === 'HUY') throw new AppError('Tem đã hủy — không sửa được', { status: 409, errorCode: 'DA_HUY' });
    if (t.tem_goc_id || /^13/.test(String(t.ma_tem || ''))) {
      throw new AppError('Chỉ sửa được tem sản xuất (tem in chuyền 15)', { status: 409, errorCode: 'KHONG_PHAI_TEM_SX' });
    }
    await chanTemKhoa(t, { boQuaKhoa, viec: 'sửa' });
    // Bỏ trường không đổi ⇒ không ghi gì nếu người dùng bấm Lưu mà không sửa.
    const doi = {};
    if ('soLuong' in moi && moi.soLuong !== Number(t.so_luong)) doi.soLuong = moi.soLuong;
    if ('gioBd' in moi && moi.gioBd !== (t.gio_sx_bd || null)) doi.gioBd = moi.gioBd;
    if ('gioKt' in moi && moi.gioKt !== (t.gio_sx_kt || null)) doi.gioKt = moi.gioKt;
    if ('maNgayCa' in moi && moi.maNgayCa !== (t.ma_ngay_ca || null)) { doi.maNgayCa = moi.maNgayCa; doi.ngayCa = moi.ngayCa; }
    if ('gcMauVai' in moi && moi.gcMauVai !== (t.gc_mau_vai || null)) doi.gcMauVai = moi.gcMauVai;
    const slBsCu = (Number(t.sl_bo_sung_cty) || 0) + (Number(t.sl_bo_sung_khach) || 0);
    if (coBsVao) {
      const cuCty = t.sl_bo_sung_cty == null ? null : Number(t.sl_bo_sung_cty);
      const cuKhach = t.sl_bo_sung_khach == null ? null : Number(t.sl_bo_sung_khach);
      const vao = {
        slBsCty: body.slBsCty !== undefined ? body.slBsCty : cuCty,
        slBsKhach: body.slBsKhach !== undefined ? body.slBsKhach : cuKhach,
      };
      const bs = await boSungTem(vao, 'soLuong' in moi ? moi.soLuong : Number(t.so_luong));
      if (bs.slBsCty !== cuCty || bs.slBsKhach !== cuKhach) { doi.slBsCty = bs.slBsCty; doi.slBsKhach = bs.slBsKhach; }
    } else if ('soLuong' in moi && slBsCu > moi.soLuong) {
      throw new AppError(`SL in mới (${moi.soLuong}) nhỏ hơn SL bổ sung của tem (${slBsCu}) — sửa SL bổ sung trước`,
        { status: 422, errorCode: 'BO_SUNG_VUOT_SL' });
    }
    const btpCu = t.btp_truoc ? 'TRUOC' : t.btp_cuoi ? 'CUOI' : 'THUONG';
    if (btpMoi && btpMoi !== btpCu) { doi.btpTruoc = btpMoi === 'TRUOC'; doi.btpCuoi = btpMoi === 'CUOI'; }
    const doiBtpTruoc = 'btpTruoc' in doi && doi.btpTruoc !== !!t.btp_truoc;
    if (doiBtpTruoc && (t.da_kiem || t.co_kcs)) {
      throw new AppError('Tem đã kiểm (KCS) — không đổi vào / ra BTP trước được; hủy xác nhận KCS trước',
        { status: 409, errorCode: 'DA_KIEM_BTP' });
    }
    const doiChuyen = chuyenMoi && String(chuyenMoi.id) !== String(t.chuyen_id);
    if (doiChuyen) {
      if (!(await coCotChuyenTem())) {
        throw new AppError('Chưa chạy migration 124 nên chưa sửa được chuyền của tem', { status: 409, errorCode: 'CHUA_MIGRATION_124' });
      }
      // 23/11/2026: LUÔN ghi chuyền vào tem (kể cả trùng chuyền phiếu) — trước đây trùng ⇒ NULL ⇒ tem lại đi theo phiếu, đổi
      //   chuyền phiếu sau đó kéo tem đi mất (`utils/temChuyen.js chotChuyenTemTx`).
      doi.chuyenRiengId = chuyenMoi.id;
    }
    if (!Object.keys(doi).length && !ngayCtMoi && !pcMoi && !vaiK) {
      throw new AppError('Không có gì thay đổi', { status: 422, errorCode: 'KHONG_DOI' });
    }
    if ('soLuong' in doi) {
      if (t.da_kiem || t.co_kcs) {
        throw new AppError('Tem đã kiểm (KCS) — không sửa số lượng được; hủy xác nhận KCS trước', { status: 409, errorCode: 'DA_KIEM' });
      }
      const them = doi.soLuong - Number(t.so_luong);
      if (them > 0 && !(doiBtpTruoc && !doi.btpTruoc)) {
        const lenh = await repo.getLenhBasic(t.lenh_san_xuat_id);
        const laBtp = doiBtpTruoc ? doi.btpTruoc : t.btp_truoc;
        await kiemTran110Tx(client, t.phieu_san_xuat_id, Number(lenh?.so_luong_release) || 0, laBtp ? { btp: them } : them);
      }
    }
    // Bỏ BTP trước ⇒ cả SL (mới) của tem chuyển sang phần in THƯỜNG ⇒ kiểm trần như in thêm chừng đó (tem đang tính ở phần BTP).
    if (doiBtpTruoc && !doi.btpTruoc) {
      const lenh = await repo.getLenhBasic(t.lenh_san_xuat_id);
      await kiemTran110Tx(client, t.phieu_san_xuat_id, Number(lenh?.so_luong_release) || 0,
        'soLuong' in doi ? doi.soLuong : Number(t.so_luong));
    }
    if (Object.keys(doi).length) await repo.capNhatTemSuaTx(client, temId, doi, actorId);
    // Mã lô đi theo mã ngày ca (28/10/2026 — trước đó Sửa tem đổi ca mà mã lô giữ ca lúc in).
    const lo = 'maNgayCa' in doi ? await repo.doiMaLoTheoNgayCaTx(client, t, doi.maNgayCa) : null;
    if (pcMoi) await repo.ghiPhanCongTemTx(client, temId, pcMoi, pcCu, actorId);
    const kcsBtp = doiBtpTruoc ? await require('../quality/anKcsCongDoan').doiBtpTruocTx(client, temId, doi.btpTruoc, { lyDo: ly, actorId }) : null;
    const cu = { so_luong: t.so_luong, gio_sx_bd: t.gio_sx_bd, gio_sx_kt: t.gio_sx_kt, ma_ngay_ca: t.ma_ngay_ca, ngay_ca: t.ngay_ca,
      ...('slBsCty' in doi ? { sl_bo_sung_cty: t.sl_bo_sung_cty ?? null, sl_bo_sung_khach: t.sl_bo_sung_khach ?? null } : {}),
      ...('gcMauVai' in doi ? { gc_mau_vai: t.gc_mau_vai || null } : {}),
      ...('btpTruoc' in doi ? { btp: btpCu } : {}),
      ...(ngayCtMoi ? { ngay_ct: ngayCtCu || dongErp.ngay_ct || null } : {}),
      ...(lo ? { ma_lo: lo.cu } : {}),
      ...(doiChuyen ? { chuyen_id: t.chuyen_id } : {}),
      ...(pcMoi ? { phan_cong: pcCu } : {}) };
    const ghiMoi = {
      ma_tem: t.ma_tem, ly_do: ly,
      ...(ngayCtMoi ? { ngay_ct: ngayCtMoi } : {}),
      ...('soLuong' in doi ? { so_luong: doi.soLuong } : {}),
      ...('gioBd' in doi ? { gio_sx_bd: doi.gioBd } : {}),
      ...('gioKt' in doi ? { gio_sx_kt: doi.gioKt } : {}),
      ...('maNgayCa' in doi ? { ma_ngay_ca: doi.maNgayCa, ngay_ca: doi.ngayCa } : {}),
      ...('gcMauVai' in doi ? { gc_mau_vai: doi.gcMauVai } : {}),
      ...('btpTruoc' in doi ? { btp: btpMoi, ...(kcsBtp ? { an_kcs: kcsBtp.an.length > 0, nha_kcs: kcsBtp.nha.length > 0 } : {}) } : {}),
      ...(lo ? { ma_lo: lo.moi } : {}),
      ...(doiChuyen ? { chuyen_id: chuyenMoi.id, ma_chuyen: chuyenMoi.ma_chuyen } : {}),
      ...(pcMoi ? { phan_cong: pcMoi } : {}),
      ...('slBsCty' in doi ? { sl_bo_sung_cty: doi.slBsCty, sl_bo_sung_khach: doi.slBsKhach } : {}),
      ...(vaiK ? { vai_huy: vaiK.moiHuy, vai_thieu: vaiK.moiThieu } : {}),
    };
    if (vaiK) Object.assign(cu, { vai_huy: vaiK.cu.huy, vai_thieu: vaiK.cu.thieu });
    await repo.logSuaTemTx(client, temId, cu, ghiMoi, actorId);
    return {
      t,
      doi: {
        ...doi, ...(ngayCtMoi ? { ngayCt: ngayCtMoi } : {}), ...(lo ? { maLo: lo.moi } : {}),
        ...(pcMoi ? { phanCong: true } : {}),
      },
    };
  });

  // Sổ vải hủy / thiếu ghi SAU khi phần tem đã lưu (sổ `vai_huy` ghi ngoài transaction như `suaVaiTheoTem`), TRƯỚC khi gửi SF0
  //   ⇒ lượt gửi lại dưới mang số vải mới.
  if (vaiK) await ghiVaiTem(vaiK, actorId);
  // Gửi lại ERP phiếu in tem cùng IDMES — NGẦM, SL lấy từ tem (số mới). Tem chưa từng gửi (API tắt / mã MES) ⇒ bỏ qua.
  const dong = dongErp;
  const { guiLai } = require('../caidatapi/guiLai');
  // Ngày CT gửi lại: người dùng đổi ⇒ ngày mới; không đổi ⇒ ĐÚNG ngày CT đang có của tem (11/12/2026).
  const ngayCtGui = ngayCtMoi || ngayCtCu;
  if (dong) {
    guiLai('ERP_GHI_IN_TEM', dong.id, actorId, { slTheoTem: true, ...(ngayCtGui ? { ngayCt: ngayCtGui } : {}) })
      .catch((e) => console.error(`[sua-tem] ✗ Gửi lại ERP tem ${kq.t.ma_tem}: ${e.message}`));
  } else {
    // ⚠ 23/11/2026: chưa có dòng SF0 nào có thể là lượt gửi LÚC IN còn đang chạy (ERP chậm / deadlock, thử lại tới ~1,5
    //   phút — ca 152608085192: Sửa 20 s sau khi in, lượt in xong sau đó mang SL cũ) ⇒ hẹn dò lại; có dòng thành công thì
    //   gửi lại theo tem. Dòng lỗi ⇒ hàng đợi tự gửi lại lo (SL nay lấy theo tem). API tắt ⇒ không bao giờ có dòng, tự dừng.
    //   Không truyền ngày khi người dùng không đổi: `guiLai` tự đọc ngày CT hiện tại LÚC GỬI (lượt in lúc đó đã ghi xong).
    henGuiLaiSf0SauIn(temId, kq.t.ma_tem, actorId, ngayCtMoi ? { ngayCt: ngayCtMoi } : {});
  }
  // ⚠ 08/11/2026 (người dùng: "sửa chuyền ở Danh sách tem in, không thấy gửi cập nhật lại ở ERP"): phiếu KIỂM PHẨM (Sh6) ·
  //   SỬA ĐẠT (SK6) · OQC (QO6) đã gửi của tem cũng mang chuyền (`banin`) + phân công ⇒ đổi chuyền / phân công thì gửi
  //   lại cả các lượt đó (cùng IDMES — proc ghi đè, như nút "Gửi lại ERP"), tuần tự, ngầm. Lượt đã hủy ⇒ guiLai 409, bỏ qua.
  //   Trước đó chỉ gửi lại phiếu in tem (SF0) — tự chốt 05/11 "Sửa chuyền chỉ gửi lại SF0" đã bỏ.
  // ⚠ 16/11/2026 (người dùng: "tất cả sửa gì ở tem in đều gửi lại ERP"): các lượt đó dựng từ CÙNG dữ liệu tem (giờ SX, GC
  //   màu vải, SL bổ sung, chuyền, phân công…) ⇒ MỌI lần sửa tem đều gửi lại, trừ khi chỉ đổi Ngày CT (của riêng phiếu SF0;
  //   mỗi lượt sau giữ Ngày CT của nó).
  let soLuotSau = 0;
  if (Object.keys(kq.doi).some((k) => k !== 'ngayCt')) {
    const luot = await repo.luotErpSauInCuaTem(temId).catch(() => []);
    soLuotSau = luot.length;
    if (luot.length) {
      (async () => {
        for (const l of luot) {
          // eslint-disable-next-line no-await-in-loop
          await guiLai(l.ma, l.id, actorId)
            .catch((e) => console.warn(`[sua-tem] Gửi lại ${l.ma} (dòng ${l.id}) của tem ${kq.t.ma_tem}: ${e.message}`));
        }
      })();
    }
  }
  sockets.emit('production:updated', { lenhId: kq.t.lenh_san_xuat_id, action: 'sua-tem', temId });
  return { tem_id: temId, ma_tem: kq.t.ma_tem, doi: { ...kq.doi, ...(vaiK ? { vai: { huy: vaiK.moiHuy, thieu: vaiK.moiThieu } } : {}) },
    gui_erp: !!dong, gui_lai_luot_sau: soLuotSau };
}

// Ghi sổ vải gắn tem (sau transaction in tem, best-effort — tem đã in xong thì không được hỏng vì sổ vải).
async function ghiVaiTheoTem(phieu, dot, { huy = 0, thieu = 0, lyDoHuy = null, lyDoThieu = null, temId = null }, actorId) {
  if (!dot) return;
  for (const [qty, loai, ly] of [[huy, 'HUY', lyDoHuy], [thieu, 'THIEU', lyDoThieu]]) {
    if (!(qty > 0)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await repo.insertVaiHuy({
        phieuId: phieu.id, lenhId: phieu.lenh_san_xuat_id, dotVaiId: dot.dot_vai_ve_id, phanInId: dot.phan_in_id,
        soLuong: qty, lyDo: ly || 'Ghi khi in tem', loai, temId,
      }, actorId);
    } catch (e) { console.error(`[production] ✗ Ghi vải ${loai} lỗi (${dot.ma_phan}): ${e.message}`); }
  }
}

// ----- PHÂN CÔNG SẢN XUẤT (mig 063) -----
// 1 lần lưu: ca trưởng (tài khoản) + chuyền trưởng (chữ) ở mức phiếu + THỢ IN.
// ⚠ SL vải hủy / vải thiếu ĐÃ CHUYỂN sang modal IN TEM (2026-08-04) — ghi cùng lúc với lúc in tem
// (`printTemBatch`), không còn nhập ở đây nữa.
// ⚠ THỢ IN nay là 1 Ô TEXT "danh sách thợ in trên chuyền" ở mức PHIẾU (2026-08-05, KHÔNG migration):
// body gửi `thoIn` (chuỗi) → ghi CÙNG chuỗi đó cho MỌI đợt vải của phiếu, vì `phan_cong_san_xuat`
// khóa theo (phiếu, đợt vải). Giữ nguyên bảng để sau này muốn tách lại theo từng phần in vẫn được;
// `items` (mỗi đợt vải 1 thợ) vẫn nhận được nếu có — dùng khi cần phân công lẻ.
// 19/10/2026: lưu xong ⇒ NHỚ làm phân công đầu ca của CHUYỀN (lượt ca hiện tại) + áp cho mọi phiếu đang chạy cùng
//   chuyền (xem `phanCongCaHienTai`). Phần nhớ/áp là phụ trợ — lỗi chỉ ghi log, phân công của phiếu này vẫn đã lưu.
// Mã số nhân viên ở Chuyền trưởng / Thợ in phải toàn chữ số + có thật ⇒ không thì KHÔNG lưu (26/12/2026). Chỉ gọi ở chỗ NGƯỜI bấm lưu;
//   các chỗ hệ thống tự chép phân công (đầu ca, gộp lệnh) không chặn.
async function chanMaNhanVienSai({ chuyenTruong, thoIn, items } = {}) {
  const ds = [['Chuyền trưởng', chuyenTruong], ['Thợ in', thoIn],
    ...(Array.isArray(items) ? items.map((it) => ['Thợ in', it && it.thoIn]) : [])];
  for (const [o, v] of ds) {
    const loi = v ? await kiemMaNhanVien(v) : null;
    if (loi) throw new AppError(`Chưa lưu phân công — ${o} ${loi}`, { status: 422, errorCode: 'MA_NHAN_VIEN_SAI' });
  }
}

async function savePhanCong(phieuId, body, actorId) {
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await chanMaNhanVienSai(body || {});
  await ghiPhanCongPhieu(phieu, body || {}, actorId);
  // ⚠ 24/11/2026: CHỈ phiếu ĐANG CHẠY mới nhớ thành phân công đầu ca của chuyền + áp cho lệnh khác. Phiếu đã xong mà nhớ
  //   ⇒ ghi phân công đầu ca cho chuyền KẾ HOẠCH (getLenhBasic lùi về khi không còn phiếu chạy) ⇒ đè phân công của các lệnh
  //   ĐANG CHẠY THẬT trên chuyền đó (ca LSX14246: chạy 9A9B, kế hoạch 7A7B). Phiếu xong ⇒ như `suaPhanCongPhieuXong`.
  const lenhKhac = phieu.trang_thai === 'DANG_CHAY' ? await nhoPhanCongDauCa(phieu, actorId) : [];
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'phan-cong' });
  lenhKhac.forEach((lenhId) => sockets.emit('production:updated', { lenhId, action: 'phan-cong' }));
  return getRun(phieu.lenh_san_xuat_id);
}

// Sửa / xóa phân công của 1 phiếu ĐÃ XONG (Quản trị phần in, 19/10/2026) — CHỈ ghi phiếu đó, KHÔNG nhớ làm phân công
//   đầu ca của chuyền (phiếu đang chạy thì dùng `savePhanCong` như RunPanel). Body như `savePhanCong`.
async function suaPhanCongPhieuXong(phieuId, body, actorId) {
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await chanMaNhanVienSai(body || {});
  await ghiPhanCongPhieu(phieu, body || {}, actorId);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'phan-cong' });
  return { phieu_id: phieuId };
}

// Nhớ phân công VỪA LƯU của phiếu làm phân công đầu ca của chuyền + áp cho phiếu đang chạy khác cùng chuyền.
// Trả MỌI lệnh khác đang chạy cùng chuyền (để bắn socket) — ⚠ 21/10/2026: kể cả lệnh KHÔNG phải ghi (phiếu đã trùng
//   phân công, vd đổ sẵn người ca trước): máy khác đang mở sidebar lệnh đó vẫn hiện "chưa phân công + Lưu phân công"
//   (khóa In tem) tới khi được báo tải lại. Bản cũ chỉ báo lệnh có ghi.
async function nhoPhanCongDauCa(phieu, actorId) {
  const daAp = [];
  try {
    const lenh = lenhTheoPhieu(await repo.getLenhBasic(phieu.lenh_san_xuat_id), phieu); // chuyền của chính phiếu (24/11/2026)
    const pcCa = await phanCongCaHienTai(lenh, phieu.id);
    if (!pcCa) return daAp;
    const pc = await repo.getPhanCongByPhieu(phieu.id);
    const coToIn = Object.prototype.hasOwnProperty.call(pc || {}, 'to_in_id');
    const nho = {
      ca_truong_id: pc.ca_truong_id || null, ca_truong_ten: pc.ca_truong_ten || null,
      chuyen_truong: pc.chuyen_truong || '', tho_in: pc.tho_in || '',
      co_to_in: coToIn, to_in_id: coToIn ? (pc.to_in_id || null) : null,
      ma_to: pc.ma_to || null, ten_to: pc.ten_to || null,
    };
    if (!pcCa.nho || !trungNho(pcCa.nho, nho)) await repo.ghiPhanCongDauCa(pcCa.khoa, nho, actorId);
    for (const p of await repo.phieuDangChayCuaChuyen(lenh.chuyen_id)) {
      if (p.id === phieu.id) continue;
      await apPhanCongDauCa(p, nho, actorId);
      if (!daAp.includes(p.lenh_san_xuat_id)) daAp.push(p.lenh_san_xuat_id);
    }
  } catch (e) {
    console.error(`[phan-cong-dau-ca] ✗ Không nhớ / áp được phân công đầu ca (phiếu ${phieu.id}): ${e.message}`);
  }
  return daAp;
}

// Ghi phân công cho ĐÚNG 1 phiếu (lõi cũ của `savePhanCong`, không nhớ đầu ca, không bắn socket).
async function ghiPhanCongPhieu(phieu, { caTruongId, chuyenTruong, thoIn, toInId, items }, actorId) {
  const phieuId = phieu.id;
  const dotVaiList = await repo.getLenhDotVaiList(phieu.lenh_san_xuat_id);
  const byId = new Map(dotVaiList.map((d) => [d.dot_vai_ve_id, d]));
  const rows = Array.isArray(items) && items.length
    ? items
    : (thoIn !== undefined ? dotVaiList.map((d) => ({ dotVaiId: d.dot_vai_ve_id, thoIn })) : []);
  for (const it of rows) {
    if (it && it.dotVaiId && !byId.has(it.dotVaiId)) {
      throw new AppError('Đợt vải không thuộc đợt sản xuất này', { status: 422, errorCode: 'BAD_DOT_VAI' });
    }
  }
  try {
    await withTransaction(async (client) => {
      await repo.setPhieuTruong(client, phieuId, {
        caTruongId, chuyenTruong: (chuyenTruong || '').trim(), toInId,
      }, actorId);
      for (const it of rows) {
        const d = byId.get(it.dotVaiId);
        if (!d) continue;
        await repo.upsertPhanCong(client, {
          phieuId, dotVaiId: d.dot_vai_ve_id, phanInId: d.phan_in_id, thoIn: it.thoIn,
        }, actorId);
      }
    });
  } catch (e) {
    throw new AppError('Chưa lưu được phân công (kiểm tra migration 063_vai_thieu_phan_cong)',
      { status: 500, errorCode: 'PHAN_CONG_FAILED' });
  }
}

// ─── NGỪNG CHUYỀN: mốc NGÀY + GIỜ nhập tay ──────────────────────────────────
// 'YYYY-MM-DD' + 'HH:MM' giờ VN ⇒ Date (offset +07:00 cố định, không phụ thuộc múi giờ máy chủ).
// Thiếu ngày hoặc thiếu giờ ⇒ null: thiếu giờ = "bây giờ"; thiếu ngày = bản FE cũ, SQL tự đoán ngày như trước.
function mocNgungVn(ngay, gio, ten) {
  const n = String(ngay || '').trim();
  const g = String(gio || '').trim().slice(0, 5);
  if (!n || !g) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(n) && /^\d{2}:\d{2}$/.test(g) ? new Date(`${n}T${g}:00+07:00`) : null;
  if (!d || Number.isNaN(d.getTime())) throw new AppError(`${ten} không hợp lệ (${n} ${g})`, { status: 422, errorCode: 'MOC_NGUNG_SAI' });
  return d;
}
const hienMocVn = (d) => new Date(d).toLocaleString('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric', hour12: false,
});
// `bdBayGio` = ô giờ bắt đầu để trống (= lúc bấm). `tsBd` null mà không phải "bây giờ" (FE cũ) ⇒ không so được, bỏ qua.
// NGỪNG CHUYỀN CHỈ LÀ GHI NHẬN (21/12/2026, người dùng): mốc nào cũng lưu được (kể cả giờ chưa tới / ngày đã qua) — CHỈ chặn khi
//   kết thúc TRƯỚC bắt đầu (bằng nhau = 0 phút, vẫn cho lưu). Bỏ chặn "chưa tới" cũ (`MOC_NGUNG_TUONG_LAI`).
function kiemMocNgung({ tsBd, tsKt, bdBayGio, bd = null }) {
  if (!tsKt) return;
  const mocBd = bd || tsBd || (bdBayGio ? new Date() : null);
  if (mocBd && tsKt.getTime() < new Date(mocBd).getTime()) {
    throw new AppError(`Ngày giờ kết thúc (${hienMocVn(tsKt)}) không được trước ngày giờ bắt đầu (${hienMocVn(mocBd)}${!bd && !tsBd ? ' — để trống = bây giờ' : ''})`,
      { status: 422, errorCode: 'MOC_NGUNG_NGUOC' });
  }
}

// Ngừng chuyền (đang sản xuất) — kèm lý do; cho ngừng nhiều lần/phiếu.
// `gioBd` (tùy chọn, 'HH:MM') = giờ bắt đầu ngừng nhập tay; bỏ trống → giờ hệ thống.
// `lyDoId` = lý do chọn từ DANH MỤC (mig 076); `lyDo` = ghi chú thêm (hoặc lý do gõ tay khi chưa có
// danh mục / chọn "Khác"). Ít nhất một trong hai phải có.
// ⚠ Cột `ngung_chuyen.ly_do` (TEXT) VẪN LÀ NGUỒN HIỂN THỊ — service tự ghép "Tên lý do — ghi chú" vào
//   đó, nên mọi màn đang đọc `ly_do` (sidebar, Theo dõi chuyền, lịch sử) không phải sửa gì.
// `gioKt` (tùy chọn, 'HH:MM' — thêm 04/09/2026) = ghi LUÔN giờ kết thúc ngay lúc tạo, cho ca "sự cố đã
// xong rồi mới ngồi ghi lại". Có `gioKt` ⇒ bản ghi vào thẳng `DA_HOAT_DONG_LAI` kèm `so_phut`; bỏ trống
// ⇒ y như cũ (`DANG_NGUNG`, chờ bấm "Chuyền hoạt động lại").
// NGÀY + GIỜ NHẬP TAY: `ngayBd` / `ngayKt` ('YYYY-MM-DD') đi kèm giờ ⇒ mốc ĐÚNG ngày đó, không tự đoán
//   "hôm qua / qua đêm" nữa, kết thúc không sau bắt đầu ⇒ báo lỗi. Thiếu ngày (bản FE cũ) ⇒ giữ luật đoán ngày cũ ở SQL.
async function stopLine(phieuId, lyDo, actorId, gioBd = null, lyDoId = null, gioKt = null, { ngayBd = null, ngayKt = null } = {}) {
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') throw new AppError('Phiếu không ở trạng thái đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  const tsBd = mocNgungVn(ngayBd, gioBd, 'Ngày giờ bắt đầu ngừng');
  const tsKt = mocNgungVn(ngayKt, gioKt, 'Ngày giờ kết thúc ngừng');
  kiemMocNgung({ tsBd, tsKt, bdBayGio: !gioBd });

  let dm = null;
  if (lyDoId) {
    // Tra bọc try/catch: chưa chạy mig 076 thì bảng chưa có — vẫn cho ngừng chuyền bằng lý do gõ tay.
    try { dm = await repo.getLyDoNgung(lyDoId); } catch { dm = null; }
    if (!dm) throw new AppError('Lý do ngừng chuyền không tồn tại', { status: 404, errorCode: 'LY_DO_NOT_FOUND' });
  }
  const ghiChu = (lyDo || '').trim();
  const noiDung = dm ? [dm.ten_ly_do, ghiChu].filter(Boolean).join(' — ') : ghiChu;
  if (!noiDung) throw new AppError('Chọn lý do ngừng chuyền', { status: 422, errorCode: 'NO_LY_DO' });

  // Ghi nhận 1 lần ngừng ĐÃ XONG (có giờ kết thúc) thì không đụng lần đang ngừng ⇒ cho ghi; chỉ mở lần ngừng MỚI mới phải chờ lần cũ xong.
  const active = await repo.getActiveNgung(phieuId);
  if (active && !gioKt && !tsKt) throw new AppError('Chuyền đang ngừng — hãy cho hoạt động lại trước', { status: 409, errorCode: 'ALREADY_STOPPED' });
  const lenh = await repo.getLenhBasic(phieu.lenh_san_xuat_id);
  await repo.startNgung({
    phieuId, lenhId: phieu.lenh_san_xuat_id, chuyenId: lenh?.chuyen_id,
    lyDo: noiDung, lyDoId: dm ? lyDoId : null, gioBd, gioKt, tsBd, tsKt,
  }, actorId);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'ngung' });
  sockets.emit('dashboard:refresh', {});
  return getRun(phieu.lenh_san_xuat_id);
}

// ─── DANH MỤC LÝ DO NGỪNG CHUYỀN (mig 076) ───────────────────────────────────
// Cùng khuôn với danh mục biện pháp xử lý (`phanloailoi.service`) để 2 trang thao tác giống nhau.
// ⚠ `dsLyDoNgung` NUỐT LỖI trả mảng rỗng: chưa chạy mig 076 thì dropdown ở màn Sản xuất chỉ trống,
//   người đứng máy vẫn ngừng chuyền được bằng ô ghi chú — không để thiếu migration chặn việc xưởng.
async function dsLyDoNgung(opts) {
  try { return await repo.listLyDoNgung(opts); } catch { return []; }
}

async function taoLyDoNgung(d, actorId) {
  const ma = String(d.maLyDo || '').trim().toUpperCase();
  const ten = String(d.tenLyDo || '').trim();
  if (!ma || !ten) throw new AppError('Nhập mã và tên lý do', { status: 422, errorCode: 'VALIDATION_ERROR' });
  if (await repo.existsMaLyDoNgung(ma)) throw new AppError(`Mã "${ma}" đã tồn tại`, { status: 409, errorCode: 'DUPLICATE' });
  return { id: await repo.createLyDoNgung({ ...d, maLyDo: ma, tenLyDo: ten }, actorId) };
}

async function suaLyDoNgung(id, d, actorId) {
  if (!await repo.getLyDoNgung(id)) throw new AppError('Lý do không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.updateLyDoNgung(id, d, actorId);
}

async function doiTrangThaiLyDoNgung(id, active, actorId) {
  if (!await repo.getLyDoNgung(id)) throw new AppError('Lý do không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.setLyDoNgungActive(id, active, actorId);
}

// ─── DANH MỤC TỔ IN (mig 084) ────────────────────────────────────────────────
// ⚠ `dsToIn` NUỐT LỖI trả mảng rỗng: chưa chạy mig 084 thì ô chọn Tổ in ở khối Phân công chỉ ẩn đi,
//   mọi thao tác sản xuất khác chạy như cũ — không để thiếu migration chặn việc xưởng.
// Trước khi liệt kê: đồng bộ tổ của phòng CSX vào danh mục (`utils/toIn.js`, 02/10/2026) — tối đa
//   1 lượt / 5 phút, lỗi thì bỏ qua (thiếu mig 104 / DB chớp) ⇒ vẫn trả danh mục đang có.
const DONG_BO_TO_IN_MS = 5 * 60 * 1000;
let toInDongBoLuc = 0;
async function dongBoToInNeuCan() {
  if (Date.now() - toInDongBoLuc < DONG_BO_TO_IN_MS) return;
  toInDongBoLuc = Date.now();
  try {
    const n = await repo.dongBoToInTuCsx();
    if (n) console.log(`[to-in] Đồng bộ từ phòng CSX: ${n} tổ thêm/đổi tên`);
  } catch (e) { console.warn(`[to-in] Không đồng bộ được từ phòng CSX: ${e.message}`); }
}

async function dsToIn(opts) {
  await dongBoToInNeuCan();
  try { return await repo.listToIn(opts); } catch { return []; }
}

async function taoToIn(d, actorId) {
  const ma = String(d.maTo || '').trim().toUpperCase();
  const ten = String(d.tenTo || '').trim();
  if (!ma || !ten) throw new AppError('Nhập mã và tên tổ', { status: 422, errorCode: 'VALIDATION_ERROR' });
  // ⚠ Chặn ở đây vì `ma_to` được GỬI THẲNG lên ERP qua `@pToin NVARCHAR(20)` — dài hơn là ERP ném
  //   "String or binary data would be truncated" (đúng họ lỗi đã gặp 15/08/2026 với `dsthoin`).
  if (ma.length > 20) throw new AppError('Mã tổ tối đa 20 ký tự (giới hạn của ERP)', { status: 422, errorCode: 'VALIDATION_ERROR' });
  if (await repo.existsMaToIn(ma)) throw new AppError(`Mã "${ma}" đã tồn tại`, { status: 409, errorCode: 'DUPLICATE' });
  return { id: await repo.createToIn({ ...d, maTo: ma, tenTo: ten }, actorId) };
}

async function suaToIn(id, d, actorId) {
  if (!await repo.getToIn(id)) throw new AppError('Tổ in không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.updateToIn(id, d, actorId);
}

async function doiTrangThaiToIn(id, active, actorId) {
  if (!await repo.getToIn(id)) throw new AppError('Tổ in không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.setToInActive(id, active, actorId);
}

// ─── DANH MỤC LÝ DO BỔ SUNG + ghi cho ĐỢT VẢI (mig 077) ──────────────────────
// ⚠ `dsLyDoBoSung` NUỐT LỖI trả mảng rỗng (chưa chạy mig 077) — sidebar chỉ hiện ô ghi chú, người
//   đứng máy vẫn ghi tay được; không để thiếu migration chặn việc xưởng (giống lý do ngừng chuyền).
async function dsLyDoBoSung(opts) {
  try { return await repo.listLyDoBoSung(opts); } catch { return []; }
}

async function taoLyDoBoSung(d, actorId) {
  const ma = String(d.maLyDo || '').trim().toUpperCase();
  const ten = String(d.tenLyDo || '').trim();
  if (!ma || !ten) throw new AppError('Nhập mã và tên lý do', { status: 422, errorCode: 'VALIDATION_ERROR' });
  if (await repo.existsMaLyDoBoSung(ma)) throw new AppError(`Mã "${ma}" đã tồn tại`, { status: 409, errorCode: 'DUPLICATE' });
  return { id: await repo.createLyDoBoSung({ ...d, maLyDo: ma, tenLyDo: ten }, actorId) };
}

async function suaLyDoBoSung(id, d, actorId) {
  if (!await repo.getLyDoBoSung(id)) throw new AppError('Lý do không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.updateLyDoBoSung(id, d, actorId);
}

async function doiTrangThaiLyDoBoSung(id, active, actorId) {
  if (!await repo.getLyDoBoSung(id)) throw new AppError('Lý do không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.setLyDoBoSungActive(id, active, actorId);
}

// Ghi thông tin BỔ SUNG cho 1 ĐỢT VẢI (sidebar màn Sản xuất): SL do CÔNG TY / do KHÁCH HÀNG + ghi chú.
// Bỏ trống hết = xóa thông tin đã ghi.
//
// ⚠ Giao diện ĐÃ BỎ ô chọn lý do (chốt 12/08/2026) nên FE không gửi `lyDoId` nữa; tham số vẫn nhận để
//   dữ liệu cũ / API cũ không vỡ. `slCty`/`slKhach` là SỐ NGUYÊN ≥ 0 (mig 079).
// ⚠ CỐ Ý KHÔNG chặn khi Σ(cty + khách) ≠ SL vải về của đợt: đây là ô nhập tại chuyền đang chạy, số
//   ERP và số thực nhận có thể lệch — giao diện đã hiện cảnh báo màu để người nhập tự đối chiếu.
const soNguyenKhongAm = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

async function luuLyDoBoSungDotVai(dotVaiId, { lyDoId, ghiChu, slCty, slKhach }, actorId) {
  if (lyDoId) {
    let dm = null;
    try { dm = await repo.getLyDoBoSung(lyDoId); } catch { dm = null; }
    if (!dm) throw new AppError('Lý do bổ sung không tồn tại', { status: 404, errorCode: 'LY_DO_NOT_FOUND' });
  }
  const res = await repo.setLyDoBoSungChoDotVai(dotVaiId, {
    lyDoId: lyDoId || null,
    ghiChu: (ghiChu || '').trim() || null,
    // 16/11/2026 (mig 135): SL bổ sung nay nhập THEO TEM — giao diện chỉ gửi ghi chú; không gửi khóa ⇒ KHÔNG đụng 2 cột SL của đợt.
    slCty: slCty === undefined ? undefined : soNguyenKhongAm(slCty),
    slKhach: slKhach === undefined ? undefined : soNguyenKhongAm(slKhach),
  }, actorId);
  if (!res.ghiLyDo && !res.ghiSl) {
    throw new AppError('Chưa chạy migration 077/079 nên chưa ghi được thông tin bổ sung', { status: 409, errorCode: 'THIEU_MIGRATION' });
  }
  // Thiếu riêng mig 079 thì ghi chú vẫn lưu được nhưng 2 số thì không — phải nói rõ, đừng báo "đã lưu".
  if (!res.ghiSl && (slCty != null || slKhach != null)) {
    throw new AppError('Chưa chạy migration 079 nên chưa ghi được SL bổ sung do công ty / khách hàng', { status: 409, errorCode: 'THIEU_MIGRATION_079' });
  }
  sockets.emit('production:updated', { action: 'ly-do-bo-sung' });
  return { ok: true };
}

// Chuyền hoạt động lại — lưu thời gian ngừng. `gioKt` (tùy chọn, 'HH:MM') = giờ kết thúc nhập tay.
// `ngayKt` ('YYYY-MM-DD') kèm giờ ⇒ mốc đúng ngày đó, phải SAU mốc bắt đầu ngừng; thiếu ngày ⇒ luật đoán ngày cũ.
async function resumeLine(phieuId, actorId, gioKt = null, ngayKt = null) {
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const active = await repo.getActiveNgung(phieuId);
  if (!active) throw new AppError('Chuyền không trong trạng thái ngừng', { status: 409, errorCode: 'NOT_STOPPED' });
  const tsKt = mocNgungVn(ngayKt, gioKt, 'Ngày giờ hoạt động lại');
  kiemMocNgung({ tsKt, bd: active.tg_bd_ngung });
  await repo.resumeNgung(active.id, actorId, gioKt, tsKt);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'hoat-dong-lai' });
  sockets.emit('dashboard:refresh', {});
  return getRun(phieu.lenh_san_xuat_id);
}

// HỦY 1 LẦN NGỪNG CHUYỀN (05/11/2026, người dùng yêu cầu) — nút ở sidebar Sản xuất + tab ở *Hủy lệnh xác nhận*. Lý do bắt
//   buộc. Lần đang ngừng bị hủy ⇒ chuyền hết trạng thái ngừng. Không có kênh ERP (ngừng chuyền không gửi ERP).
async function listNgungChoHuy({ search, page, limit, offset }) {
  const { rows, total } = await repo.listNgungChoHuy({ search, offset, limit });
  return { items: rows, meta: buildMeta(page, limit, total) };
}

async function huyNgungChuyen(ngungId, lyDo, actorId) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Nhập lý do hủy lần ngừng chuyền', { status: 422, errorCode: 'NO_LY_DO' });
  const n = await withTransaction((client) => repo.huyNgungTx(client, ngungId, ly, actorId));
  if (!n) throw new AppError('Lần ngừng chuyền không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (n.da_huy) throw new AppError('Lần ngừng chuyền này đã hủy', { status: 409, errorCode: 'DA_HUY' });
  sockets.emit('production:updated', { lenhId: n.lenh_id, action: 'huy-ngung' });
  sockets.emit('dashboard:refresh', {});
  return { id: ngungId, lenh_id: n.lenh_id };
}

// LÕI "Xác nhận chạy" 1 lệnh (guard + transaction + vết dòng chảy), KHÔNG bắn socket — dùng chung cho
// `startProduction` (1 lệnh) và `startProductionBatch` (nhiều lệnh, bắn socket 1 lần ở cuối).
async function batDauChay(lenhId, actorId, chuyenId = null) {
  const lenh = await repo.getLenhBasic(lenhId);
  if (!lenh) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (lenh.trang_thai !== 'RELEASE_2') {
    throw new AppError('Lệnh chưa ở trạng thái Release 2', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  await planningService.assertKhongOGn(lenhId); // phần in đang ở Giao nhận (trả về GN) ⇒ chưa chạy được
  // Chuyền THỰC TẾ chạy (kế thừa chuyền kế hoạch, cho phép đổi khi xác nhận chạy). ⚠ 27/10/2026: chỉ ghi vào PHIẾU —
  //   chuyền kế hoạch `lenh_san_xuat.chuyen_id` GIỮ NGUYÊN (Kế hoạch ghi kế hoạch, Sản xuất ghi thực tế).
  const chuyenThucTe = chuyenId || lenh.chuyen_id;
  if (!chuyenThucTe) throw new AppError('Lệnh chưa có chuyền — chọn chuyền thực tế', { status: 422, errorCode: 'THIEU_CHUYEN' });
  const maPhieu = await repo.nextMaPhieu();
  await withTransaction(async (client) => {
    await repo.createPhieu(client, { lenhId, chuyenId: chuyenThucTe, maPhieu }, actorId);
    await repo.setLenhTrangThai(client, lenhId, 'SAN_XUAT', actorId);
  });
  await tracking.moveByLenh(lenhId, 'SAN_XUAT', actorId); // theo dõi dòng chảy
  // Chuyền đã phân công trong ca này ⇒ phiếu mới nhận luôn (cột Thợ / Excel Đang chạy có ngay). Phụ trợ — không ném lỗi.
  try {
    const phieu = await repo.getActivePhieu(lenhId);
    const pcCa = phieu ? await phanCongCaHienTai({ ...lenh, chuyen_id: chuyenThucTe }, phieu.id) : null;
    if (pcCa && pcCa.nho) await apPhanCongDauCa({ ...phieu, lenh_san_xuat_id: lenhId }, pcCa.nho, actorId);
  } catch (e) { console.error(`[phan-cong-dau-ca] ✗ Không áp được phân công đầu ca cho lệnh vừa chạy ${lenhId}: ${e.message}`); }
  return lenh;
}

async function startProduction(lenhId, actorId, chuyenId = null) {
  await batDauChay(lenhId, actorId, chuyenId);
  sockets.emit('production:updated', { lenhId, stage: 'SAN_XUAT' });
  sockets.emit('dashboard:refresh', {});
  return getRun(lenhId);
}

// ─── GỘP LỆNH CÙNG CODE PHẦN + CÙNG CHUYỀN THÀNH 1 LỆNH (25/10/2026, người dùng chốt) ───────────────────────────
// "Gom chỗ sản xuất thì gộp số lượng lại thành 1 phần 1 dòng luôn" — trước đó sidebar chỉ GỘP HIỂN THỊ, mỗi lệnh vẫn 1
//   phiếu riêng nên in số vượt phần của 1 đợt bị tách thành 2 tem. Nay gộp THẬT: các lệnh nguồn dồn đợt vải + SL release
//   (+ tem đã in, nếu đang chạy) vào 1 lệnh đích (cùng mô hình Release 1 gom đợt cùng phần in vào 1 lệnh, 18/10/2026),
//   lệnh nguồn HUY. Đích = lệnh đang chạy in nhiều nhất (đang in dở), không có thì lệnh mã nhỏ nhất.
//   Điều kiện: ≥ 2 lệnh, mỗi lệnh đúng 1 phần in và CÙNG phần in, cùng chuyền, trạng thái RELEASE_2 (chờ chạy) hoặc
//   SAN_XUAT có đúng 1 phiếu đang chạy. Lệnh nguồn đang chạy mà đích chưa chạy ⇒ không gộp (đích luôn là lệnh có phiếu).
//   ERP: báo hủy kế hoạch các lệnh nguồn + gửi lại kế hoạch lệnh đích (nguồn REPLAN = hủy lượt cũ của đích rồi gửi mới).
// Trả { lenh_id (đích), gop: [mã nguồn], so_tem_chuyen }. `opts.client` không dùng — mỗi lần gộp 1 transaction riêng.
async function gopLenhCungPhan(lenhIds, actorId, { lyDo = '' } = {}) {
  const ids = [...new Set((lenhIds || []).filter((x) => RE_UUID.test(String(x || ''))).map(String))];
  if (ids.length < 2) throw new AppError('Chọn ít nhất 2 lệnh để gộp', { status: 422, errorCode: 'VALIDATION' });
  const kq = await withTransaction(async (client) => {
    const ds = await repo.docLenhGopTx(client, ids);
    if (ds.length !== ids.length) throw new AppError('Có lệnh không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    const sai = ds.find((l) => !['RELEASE_2', 'SAN_XUAT'].includes(l.trang_thai)
      || (l.trang_thai === 'SAN_XUAT' && (!l.phieu_id || l.so_phieu !== 1))
      || (l.trang_thai === 'RELEASE_2' && l.so_phieu > 0));
    if (sai) throw new AppError(`Lệnh ${sai.ma_lenh_san_xuat} không ở trạng thái chờ chạy / đang chạy — không gộp được`, { status: 409, errorCode: 'WRONG_STAGE', details: sai.id });
    const pins = new Set(ds.flatMap((l) => l.phan_in_ids || []));
    if (pins.size !== 1 || ds.some((l) => (l.phan_in_ids || []).length !== 1)) {
      throw new AppError('Chỉ gộp các lệnh cùng 1 code phần (lệnh gom set nhiều phần in không gộp)', { status: 409, errorCode: 'KHAC_PHAN_IN' });
    }
    if (new Set(ds.map((l) => l.chuyen_id || '')).size !== 1) {
      throw new AppError('Chỉ gộp các lệnh cùng chuyền', { status: 409, errorCode: 'KHAC_CHUYEN' });
    }
    // Mig 126: lệnh IN và lệnh ÉP ỦI của cùng phần in 2 công đoạn là 2 công đoạn khác nhau — không bao giờ cộng chung.
    //   08/12/2026: kiếng ủi có In thường — lệnh In kiếng và lệnh In thường cũng là 2 công đoạn (`in_kieng`).
    if (new Set(ds.map((l) => `${l.giai_doan || 'IN'}|${l.giai_doan === 'EP_UI' ? '' : (l.in_kieng ? 'K' : 'T')}`)).size !== 1) {
      throw new AppError('Các lệnh khác công đoạn (in / in kiếng / ép ủi) — không gộp số lượng chung', { status: 409, errorCode: 'KHAC_CONG_DOAN' });
    }
    // Đợt khác nhà gia công không cộng chung (27/10/2026, người dùng chốt) — mỗi lệnh 1 NGC và cùng NGC.
    if (new Set(ds.map((l) => l.ngc_khoa || '')).size !== 1 || ds.some((l) => String(l.ngc_khoa || '').includes('|'))) {
      throw new AppError('Các lệnh khác nhà gia công — không gộp số lượng chung', { status: 409, errorCode: 'KHAC_NHA_GIA_CONG' });
    }
    const dich = [...ds].sort((a, b) => (b.phieu_id ? 1 : 0) - (a.phieu_id ? 1 : 0) || b.da_in - a.da_in
      || String(a.ma_lenh_san_xuat).localeCompare(String(b.ma_lenh_san_xuat), 'vi', { numeric: true }))[0];
    const nguon = ds.filter((l) => l.id !== dich.id);
    if (!dich.phieu_id && nguon.some((l) => l.phieu_id)) {
      throw new AppError('Lệnh đích chưa chạy mà lệnh khác đang chạy — không gộp được', { status: 409, errorCode: 'WRONG_STAGE' });
    }
    let soTem = 0;
    for (const s of nguon) {
      // eslint-disable-next-line no-await-in-loop
      const r = await repo.gopLenhTx(client, dich, s, actorId);
      soTem += r.soTem;
      // eslint-disable-next-line no-await-in-loop
      await repo.logGopLenhTx(client, s.id, 'GOP_VAO_LENH',
        { trang_thai: s.trang_thai, so_luong_release: s.so_luong_release, phieu_id: s.phieu_id, da_in: s.da_in },
        { trang_thai: 'HUY', vao_lenh_id: dich.id, vao_lenh: dich.ma_lenh_san_xuat, so_tem_chuyen: r.soTem, ly_do: lyDo || null }, actorId);
    }
    const tong = ds.reduce((a, l) => a + l.so_luong_release, 0);
    await repo.logGopLenhTx(client, dich.id, 'GOP_LENH_SX',
      { so_luong_release: dich.so_luong_release },
      { so_luong_release: tong, tu_lenh: nguon.map((l) => l.ma_lenh_san_xuat), tu_lenh_ids: nguon.map((l) => l.id), so_tem_chuyen: soTem, ly_do: lyDo || null },
      actorId);
    return { dich, nguon, soTem, tong };
  });
  // Lệnh đích có phiếu đang chạy ⇒ phân công của phiếu phải phủ cả đợt vải mới gộp vào (phân công ghi theo phiếu × đợt).
  if (kq.dich.phieu_id) {
    try {
      const pc = await repo.getPhanCongByPhieu(kq.dich.phieu_id);
      if (pc && String(pc.tho_in || '').trim()) {
        await ghiPhanCongPhieu({ id: kq.dich.phieu_id, lenh_san_xuat_id: kq.dich.id },
          { caTruongId: pc.ca_truong_id || null, chuyenTruong: pc.chuyen_truong || '', thoIn: pc.tho_in || '', ...(pc.to_in_id !== undefined ? { toInId: pc.to_in_id || null } : {}) }, actorId);
      }
    } catch (e) { console.error(`[gop-lenh] ✗ Không chép được phân công sang đợt mới của lệnh ${kq.dich.ma_lenh_san_xuat}: ${e.message}`); }
  }
  release1Erp.baoHuyLenhNgam(kq.nguon.map((l) => l.id), actorId, `Gộp vào lệnh ${kq.dich.ma_lenh_san_xuat}`);
  release1Erp.xepHang([kq.dich.id], actorId, 'REPLAN');
  sockets.emit('production:updated', { lenhIds: [kq.dich.id, ...kq.nguon.map((l) => l.id)], action: 'gop-lenh' });
  sockets.emit('workflow:updated', { lenhId: kq.dich.id, stage: kq.dich.trang_thai });
  return { lenh_id: kq.dich.id, ma_lenh: kq.dich.ma_lenh_san_xuat, gop: kq.nguon.map((l) => l.ma_lenh_san_xuat), so_tem_chuyen: kq.soTem, so_luong_release: kq.tong };
}

// ─── TÁCH LỆNH THEO NHÀ GIA CÔNG (27/10/2026, người dùng: "nhà gia công từ ERP lên theo đợt vải — 1 phần in có 2 đợt
//   của 2 nhà gia công thì đừng cộng số lượng lại, tách ra") ─────────────────────────────────────────────────────
// Lệnh gom đợt khác NGC (Release 1 gom cùng code phần trước 27/10, hoặc gộp lệnh khi chạy) ⇒ mỗi NGC 1 lệnh: nhóm có đợt
//   về SỚM nhất ở lại lệnh gốc, mỗi NGC còn lại sang 1 lệnh mới cùng kế hoạch + trạng thái + kết quả test (+ phiếu đang
//   chạy riêng nếu lệnh đang chạy). Điều kiện: lệnh 1 phần in, RELEASE_1 / RELEASE_2 chưa phiếu / SAN_XUAT đúng 1 phiếu
//   đang chạy, CHƯA IN TEM (tem không gắn đợt ⇒ không chia được), không dính in kiếng. ERP: gửi lại kế hoạch cả lệnh gốc
//   lẫn lệnh mới (nguồn REPLAN = hủy lượt cũ của lệnh gốc rồi gửi).
async function tachLenhTheoNgc(lenhId, actorId, { lyDo = '' } = {}) {
  if (!RE_UUID.test(String(lenhId || ''))) throw new AppError('Mã lệnh không hợp lệ', { status: 422, errorCode: 'VALIDATION' });
  const [coThoIn, coToIn] = await Promise.all([coCotThoInKh(), repo.phieuCoCotToIn()]);
  const kq = await withTransaction(async (client) => {
    const g = await repo.docLenhTachTx(client, lenhId);
    if (!g) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    const dungTram = g.trang_thai === 'RELEASE_1'
      || (g.trang_thai === 'RELEASE_2' && g.so_phieu === 0)
      || (g.trang_thai === 'SAN_XUAT' && g.phieu_id && g.so_phieu === 1);
    if (!dungTram) throw new AppError(`Lệnh ${g.ma_lenh_san_xuat} không ở Test Run / chờ chạy / đang chạy — không tách được`, { status: 409, errorCode: 'WRONG_STAGE' });
    if (g.so_tem > 0) throw new AppError(`Lệnh ${g.ma_lenh_san_xuat} đã in ${g.so_tem} tem — không tách theo nhà gia công được (hủy tem trước)`, { status: 409, errorCode: 'DA_IN_TEM' });
    if (g.lenh_lien_ket_id || g.co_lenh_ep_ui) throw new AppError('Lệnh in kiếng (có lệnh ép ủi liên kết) — không tách được', { status: 409, errorCode: 'IN_KIENG' });
    if (new Set(g.dots.map((d) => d.phan_in_id)).size !== 1) throw new AppError('Lệnh gom set nhiều phần in — không tách được', { status: 409, errorCode: 'KHAC_PHAN_IN' });
    const nhom = new Map();
    g.dots.forEach((d) => { if (!nhom.has(d.ngc_khoa)) nhom.set(d.ngc_khoa, []); nhom.get(d.ngc_khoa).push(d); });
    if (nhom.size < 2) throw new AppError(`Lệnh ${g.ma_lenh_san_xuat} chỉ có 1 nhà gia công — không cần tách`, { status: 409, errorCode: 'KHONG_CAN_TACH' });
    const [giu, ...tach] = [...nhom.entries()];
    const moi = [];
    for (const [ngc, ds] of tach) {
      // eslint-disable-next-line no-await-in-loop
      const maLenh = await planningRepo.nextMaLenhTx(client);
      // eslint-disable-next-line no-await-in-loop
      const maPhieu = g.phieu_id ? await repo.nextMaPhieuTx(client) : null;
      // eslint-disable-next-line no-await-in-loop
      const r = await repo.tachLenhNgcTx(client, g, ds.map((d) => d.dot_vai_ve_id),
        { maLenh, maPhieu, coThoIn, coToIn, ghiChu: `[Tách từ ${g.ma_lenh_san_xuat} — NGC ${tenNgc(ngc)}]` }, actorId);
      const sl = ds.reduce((s, d) => s + d.so_luong, 0);
      moi.push({ id: r.id, ma_lenh: maLenh, ma_phieu: maPhieu, ngc: tenNgc(ngc), so_luong_release: sl, dot_vai_ids: ds.map((d) => d.dot_vai_ve_id) });
      // eslint-disable-next-line no-await-in-loop
      await repo.logGopLenhTx(client, r.id, 'TACH_LENH_NGC', null,
        { tu_lenh_id: g.id, tu_lenh: g.ma_lenh_san_xuat, nha_gia_cong: tenNgc(ngc), so_luong_release: sl,
          dot_vai_ids: ds.map((d) => d.dot_vai_ve_id), phieu: maPhieu, ly_do: lyDo || null }, actorId);
    }
    const slGiu = giu[1].reduce((s, d) => s + d.so_luong, 0);
    await repo.logGopLenhTx(client, g.id, 'TACH_LENH_NGC',
      { so_luong_release: g.so_luong_release, nha_gia_cong: [...nhom.keys()].map(tenNgc) },
      { so_luong_release: slGiu, nha_gia_cong: tenNgc(giu[0]), tach_ra: moi.map((m) => ({ lenh_id: m.id, ma_lenh: m.ma_lenh, nha_gia_cong: m.ngc, so_luong_release: m.so_luong_release })), ly_do: lyDo || null },
      actorId);
    return { g, giu: { ngc: tenNgc(giu[0]), so_luong_release: slGiu }, moi };
  });
  release1Erp.xepHang([kq.g.id, ...kq.moi.map((m) => m.id)], actorId, 'REPLAN');
  sockets.emit('production:updated', { lenhIds: [kq.g.id, ...kq.moi.map((m) => m.id)], action: 'tach-lenh-ngc' });
  sockets.emit('workflow:updated', { lenhId: kq.g.id, stage: kq.g.trang_thai });
  sockets.emit('dashboard:refresh', {});
  return {
    lenh_id: kq.g.id, ma_lenh: kq.g.ma_lenh_san_xuat, nha_gia_cong: kq.giu.ngc, so_luong_release: kq.giu.so_luong_release,
    tach: kq.moi.map(({ id, ma_lenh, ma_phieu, ngc, so_luong_release }) => ({ lenh_id: id, ma_lenh, ma_phieu, nha_gia_cong: ngc, so_luong_release })),
  };
}

// ─── TÁCH 1 LỆNH RA KHỎI LỆNH GỘP (19/11/2026, người dùng: "lệnh gộp 3 lệnh, muốn xóa 1 lệnh — hủy là hủy luôn cả 3") ─
// Đảo ĐÚNG 1 lần gộp của `gopLenhCungPhan` cho 1 lệnh nguồn. Gộp để nguyên dòng `lenh_sx_dot_vai` + cột kế hoạch + kết
//   quả test trên lệnh nguồn (chỉ đổi HUY) ⇒ tách = TRỪ dòng đợt của nguồn khỏi dòng cùng đợt của đích + nguồn sống lại
//   ở trạng thái trước khi gộp (`RELEASE_2` — Chờ chạy, đúng ngày / giờ / SL kế hoạch của nó). `huyLuon` ⇒ hủy tiếp
//   lệnh vừa tách bằng CHÍNH `planning.rollbackLenh` đích Release 1 (đợt có lại "còn release", báo ERP hủy); hủy lỗi
//   KHÔNG hoàn tác việc tách (trả `huy_loi` — lệnh nằm ở Chờ chạy, hủy tiếp ở tab Hủy lệnh sản xuất).
// Chặn: đích HUY / HOAN_TAT · nguồn lúc gộp ĐANG CHẠY (tem của nó đã chuyển sang phiếu đích, không chia lại được) ·
//   đích không còn đủ SL ở đợt (kế hoạch đã giảm sau khi gộp) · SL đích sau tách < đã in.
// ERP: gửi lại kế hoạch đích (REPLAN = hủy lượt cũ rồi gửi) + kế hoạch nguồn (khi không hủy luôn).
// Danh sách release: `planning/keHoachGoc.js` bỏ cặp (đích, nguồn) có `TACH_LENH_GOP` sau lần gộp.
const TT_SAU_TACH_GOP = 'RELEASE_2';

function lyDoKhongTachGop(dich, s, dongDich, dongNguon) {
  if (dich.trang_thai === 'HUY') return `Lệnh ${dich.ma_lenh_san_xuat} đã hủy`;
  if (dich.trang_thai === 'HOAN_TAT') return `Lệnh ${dich.ma_lenh_san_xuat} đã chạy hoàn tất — mở lại phiếu trước rồi mới tách`;
  if (s.cu_gop && s.cu_gop.phieu_id) return `Lúc gộp, lệnh ${s.ma_lenh_san_xuat} đang chạy (tem đã chuyển sang ${dich.ma_lenh_san_xuat}) — không tách được`;
  const coDich = new Map(dongDich.map((d) => [d.dot_vai_ve_id, d.so_luong]));
  if (dongNguon.some((d) => (coDich.get(d.dot_vai_ve_id) || 0) < d.so_luong)) {
    return `SL của ${dich.ma_lenh_san_xuat} đã bị sửa giảm sau khi gộp — không còn đủ phần của ${s.ma_lenh_san_xuat} để tách`;
  }
  const con = dich.sl - s.sl;
  if (con < dich.da_in) return `${dich.ma_lenh_san_xuat} đã in ${dich.da_in} — tách xong chỉ còn ${con}, nhỏ hơn số đã in`;
  return null;
}

// Các kế hoạch đang chạy chung trong lệnh `lenhId` (modal Hủy lệnh sản xuất). Lệnh không gộp ⇒ `nguon` rỗng.
async function dsGopCuaLenh(lenhId) {
  if (!RE_UUID.test(String(lenhId || ''))) throw new AppError('Mã lệnh không hợp lệ', { status: 422, errorCode: 'VALIDATION' });
  const dich = await repo.docDichTachGop(lenhId);
  if (!dich) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const nguon = await repo.nguonDangGop(lenhId);
  const dong = await repo.dongDotCacLenh([lenhId, ...nguon.map((s) => s.id)]);
  const dongCua = (id) => dong.filter((d) => d.lenh_id === id);
  const tongNguon = nguon.reduce((a, s) => a + s.sl, 0);
  return {
    lenh: { id: dich.id, ma_lenh: dich.ma_lenh_san_xuat, trang_thai: dich.trang_thai, ngay_ke_hoach: dich.ngay_ke_hoach, sl: dich.sl, da_in: dich.da_in },
    sl_rieng: Math.max(0, dich.sl - tongNguon),
    nguon: nguon.map((s) => {
      const lyDo = lyDoKhongTachGop(dich, s, dongCua(dich.id), dongCua(s.id));
      return {
        lenh_id: s.id, ma_lenh: s.ma_lenh_san_xuat, ngay_ke_hoach: s.ngay_ke_hoach, tg_bd_kh: s.tg_bd_kh, tg_kt_kh: s.tg_kt_kh,
        sl: s.sl, tg_gop: s.tg_gop, tach_duoc: !lyDo, ly_do_khong: lyDo,
      };
    }),
  };
}

async function tachLenhGop(dichId, nguonId, actorId, { lyDo = '', huyLuon = false } = {}) {
  if (!RE_UUID.test(String(dichId || '')) || !RE_UUID.test(String(nguonId || ''))) {
    throw new AppError('Mã lệnh không hợp lệ', { status: 422, errorCode: 'VALIDATION' });
  }
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Nhập lý do tách lệnh', { status: 422, errorCode: 'NO_LY_DO' });
  const kq = await withTransaction(async (client) => {
    const dich = await repo.docDichTachGop(dichId, client); // khóa đích trước, nguồn sau (cùng thứ tự với lúc gộp: đích + nguồn trong 1 lượt)
    if (!dich) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    const [s] = await repo.nguonDangGop(dichId, { client, nguonId });
    if (!s) {
      throw new AppError(`Lệnh này không còn nằm trong lệnh ${dich.ma_lenh_san_xuat} (chưa từng gộp vào, hoặc đã tách ra rồi)`,
        { status: 409, errorCode: 'KHONG_DANG_GOP' });
    }
    const dong = await repo.dongDotCacLenh([dich.id, s.id], client);
    const dongNguon = dong.filter((d) => d.lenh_id === s.id);
    const lyDoKhong = lyDoKhongTachGop(dich, s, dong.filter((d) => d.lenh_id === dich.id), dongNguon);
    if (lyDoKhong) throw new AppError(lyDoKhong, { status: 409, errorCode: 'KHONG_TACH_DUOC' });
    const r = await repo.tachLenhGopTx(client, dich, s, dongNguon, TT_SAU_TACH_GOP, actorId);
    if (r.thieuDot) throw new AppError(`SL của ${dich.ma_lenh_san_xuat} vừa đổi — tải lại rồi thử lại`, { status: 409, errorCode: 'DA_DOI' });
    const slDich = dich.sl - s.sl;
    await repo.logGopLenhTx(client, dich.id, 'TACH_LENH_GOP',
      { so_luong_release: dich.sl },
      { so_luong_release: slDich, tach_lenh_id: s.id, tach_lenh: s.ma_lenh_san_xuat, so_luong_tach: s.sl, huy_luon: !!huyLuon, ly_do: ly }, actorId);
    await repo.logGopLenhTx(client, s.id, 'TACH_LENH_GOP',
      { trang_thai: 'HUY', so_luong_release: s.sl },
      { trang_thai: TT_SAU_TACH_GOP, so_luong_release: s.sl, tu_lenh_id: dich.id, tu_lenh: dich.ma_lenh_san_xuat, tg_gop: s.tg_gop, huy_luon: !!huyLuon, ly_do: ly }, actorId);
    return { dich, s, slDich };
  });
  const { dich, s, slDich } = kq;
  let huy = null; let huyLoi = null;
  if (huyLuon) {
    try {
      huy = await planningService.rollbackLenh(s.id, { target: 'RELEASE_1', lyDo: `[Tách khỏi ${dich.ma_lenh_san_xuat}] ${ly}` }, actorId);
    } catch (e) {
      huyLoi = e.message || 'Hủy lệnh vừa tách thất bại';
    }
  }
  // Nguồn bị hủy luôn ⇒ KHÔNG xếp gửi kế hoạch nguồn (hàng chờ gửi chậm sẽ gửi SAU lượt báo hủy ⇒ ERP còn kế hoạch ma).
  release1Erp.xepHang(huy ? [dich.id] : [dich.id, s.id], actorId, 'REPLAN');
  sockets.emit('production:updated', { lenhIds: [dich.id, s.id], action: 'tach-lenh-gop' });
  sockets.emit('workflow:updated', { lenhId: s.id, stage: huy ? 'HUY' : TT_SAU_TACH_GOP });
  sockets.emit('dashboard:refresh', {});
  return {
    lenh_id: dich.id, ma_lenh: dich.ma_lenh_san_xuat, so_luong_release: slDich,
    tach: { lenh_id: s.id, ma_lenh: s.ma_lenh_san_xuat, so_luong_release: s.sl, trang_thai: huy ? 'HUY' : TT_SAU_TACH_GOP },
    da_huy: !!huy, huy_loi: huyLoi,
  };
}

// XÁC NHẬN CHẠY NHIỀU LỆNH 1 LƯỢT (08/10/2026, modal Chờ chạy: quét/tích nhiều dòng rồi bấm 1 lần).
// `items` = [{ lenhId, chuyenId? }] (chuyenId trống = chuyền kế hoạch). Mỗi lệnh đi ĐÚNG lõi `batDauChay`
// (transaction RIÊNG, chạy TUẦN TỰ — `nextMaPhieu` cấp mã tuần tự) ⇒ lệnh lỗi không kéo lệnh khác; trả
// `{ ok, loi }` để FE giữ lại dòng lỗi. Socket bắn 1 lần ở cuối (màn nghe gộp tải lại 1 lần).
const TOI_DA_CHAY_MOT_LUOT = 100;
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function startProductionBatch(items, actorId) {
  const ds = [];
  const thay = new Set();
  (Array.isArray(items) ? items : []).forEach((it) => {
    const lenhId = String((it && it.lenhId) || '').trim();
    if (!lenhId || thay.has(lenhId)) return;
    thay.add(lenhId);
    ds.push({ lenhId, chuyenId: String((it && it.chuyenId) || '').trim() || null });
  });
  if (!ds.length) throw new AppError('Chưa chọn lệnh nào để chạy', { status: 422, errorCode: 'VALIDATION' });
  if (ds.length > TOI_DA_CHAY_MOT_LUOT) {
    throw new AppError(`Tối đa ${TOI_DA_CHAY_MOT_LUOT} lệnh mỗi lần xác nhận chạy`, { status: 422, errorCode: 'QUA_NHIEU_LENH' });
  }
  const ok = []; const loi = [];
  // 25/10/2026: các lệnh CHỜ CHẠY cùng 1 code phần + cùng chuyền (kế hoạch lẫn thực tế) trong lượt bấm ⇒ GỘP thành 1
  //   lệnh trước (`gopLenhCungPhan`) rồi chỉ chạy lệnh đích — sidebar / bảng Đang chạy thành 1 dòng, in tem 1 tem.
  //   Gộp lỗi ⇒ chạy từng lệnh như cũ (không chặn việc chạy).
  const hopLe = ds.filter((x) => RE_UUID.test(x.lenhId) && (!x.chuyenId || RE_UUID.test(x.chuyenId)));
  if (hopLe.length > 1) {
    let thongTin = [];
    try { thongTin = await withTransaction((c) => repo.docLenhGopTx(c, hopLe.map((x) => x.lenhId))); } catch { thongTin = []; }
    const theoId = new Map(thongTin.map((l) => [l.id, l]));
    const nhom = new Map();
    for (const x of hopLe) {
      const l = theoId.get(x.lenhId);
      if (!l || l.trang_thai !== 'RELEASE_2' || l.so_phieu > 0 || (l.phan_in_ids || []).length !== 1) continue;
      const k = `${l.phan_in_ids[0]}|${l.chuyen_id || ''}|${x.chuyenId || l.chuyen_id || ''}|${l.ngc_khoa || ''}|${l.giai_doan || 'IN'}`; // + nhà gia công + công đoạn
      if (!nhom.has(k)) nhom.set(k, []);
      nhom.get(k).push(x);
    }
    for (const g of nhom.values()) {
      if (g.length < 2) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        const gop = await gopLenhCungPhan(g.map((x) => x.lenhId), actorId, { lyDo: 'Xác nhận chạy chung — cùng code phần, cùng chuyền' });
        const chuyenId = g[0].chuyenId;
        g.forEach((x) => { if (x.lenhId !== gop.lenh_id) { ok.push({ lenhId: x.lenhId, gopVao: gop.lenh_id, maGopVao: gop.ma_lenh }); x.boQua = true; } });
        const dich = g.find((x) => x.lenhId === gop.lenh_id);
        if (dich) dich.chuyenId = chuyenId;
      } catch (e) {
        console.error('[xac-nhan-chay-nhieu] gộp lệnh lỗi — chạy từng lệnh:', e.message);
      }
    }
  }
  for (const { lenhId, chuyenId, boQua } of ds) {
    if (boQua) continue;
    if (!RE_UUID.test(lenhId) || (chuyenId && !RE_UUID.test(chuyenId))) {
      loi.push({ lenhId, message: 'Mã lệnh / chuyền không hợp lệ', errorCode: 'VALIDATION' });
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const lenh = await batDauChay(lenhId, actorId, chuyenId);
      ok.push({ lenhId, ma: lenh.ma_lenh_san_xuat });
    } catch (e) {
      if (!(e instanceof AppError)) console.error('[xac-nhan-chay-nhieu]', lenhId, e);
      loi.push({ lenhId, message: e instanceof AppError ? e.message : 'Lỗi hệ thống', errorCode: e.errorCode || 'LOI' });
    }
  }
  if (ok.length) {
    sockets.emit('production:updated', { lenhIds: ok.map((x) => x.lenhId), stage: 'SAN_XUAT' });
    sockets.emit('dashboard:refresh', {});
  }
  return { ok, loi };
}

// Chạy ĐẶC BIỆT (bỏ Test Run — chỉ thị đặc biệt): khởi chạy đợt SX còn ở RELEASE_1 (chưa Test Run).
// Giống startProduction nhưng nới gate cho RELEASE_1 + ghi audit CHAY_DAC_BIET_BO_TEST.
async function startProductionSpecial(lenhId, actorId, chuyenId = null, lyDo = null) {
  const lenh = await repo.getLenhBasic(lenhId);
  if (!lenh) throw new AppError('Đợt sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (lenh.trang_thai !== 'RELEASE_1') {
    throw new AppError('Chạy đặc biệt chỉ áp dụng cho đợt đã Release 1 & CHƯA Test Run', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  await planningService.assertKhongOGn(lenhId);
  const chuyenThucTe = chuyenId || lenh.chuyen_id;
  const maPhieu = await repo.nextMaPhieu();
  await withTransaction(async (client) => {
    // Chuyền thực tế chỉ ghi vào PHIẾU — chuyền kế hoạch của lệnh giữ nguyên (27/10/2026, xem `repo.getLenhBasic`).
    await repo.createPhieu(client, { lenhId, chuyenId: chuyenThucTe, maPhieu }, actorId);
    await repo.setLenhTrangThai(client, lenhId, 'SAN_XUAT', actorId); // bỏ qua Test Run + Release 2
  });
  await repo.logChayDacBiet(lenhId, lenh.ma_lenh_san_xuat, lyDo, actorId);
  await tracking.moveByLenh(lenhId, 'SAN_XUAT', actorId);
  sockets.emit('production:updated', { lenhId, stage: 'SAN_XUAT', dacBiet: true });
  sockets.emit('dashboard:refresh', {});
  return getRun(lenhId);
}

const DEFAULT_DRY_MIN = 60; // thời gian phơi mặc định (phút) — chỉnh được ở màn Xe phơi

// Ngày ca / giờ SX (từ → đến) / cờ BTP của 1 LƯỢT IN — nhập ở màn Sản xuất, lưu vào từng tem (mig 066).
// Chuỗi rỗng → null để không đẩy '' xuống cột DATE/TIME.
// `ngayCa` từ FE nay là MÃ NGÀY CA (mig 068, vd `260805D2`) → lưu nguyên chuỗi vào `ma_ngay_ca`,
// đồng thời tách 6 số đầu ra cột `ngay_ca` DATE để lọc/thống kê theo ngày vẫn chạy. Gõ sai định dạng
// thì vẫn giữ chuỗi, `ngay_ca` để NULL (không bịa ngày).
const temMeta = (b = {}) => {
  const ma = (b.ngayCa || '').trim();
  return {
    maNgayCa: ma || null,
    ngayCa: ngayTuMaNgayCa(ma),
    gioBd: b.gioBd || null,
    gioKt: b.gioKt || null,
    btpTruoc: !!b.btpTruoc,
    btpCuoi: !!b.btpCuoi,
    // GC màu vải (mig 071) — lệnh THƯỜNG nhập 1 ô chung; lệnh GOM SET nhập RIÊNG từng dòng nên
    // `printTemBatch` sẽ ghi đè bằng `it.gcMauVai` của dòng đó.
    gcMauVai: (b.gcMauVai || '').trim() || null,
  };
};

// SL BỔ SUNG DO CÔNG TY / KHÁCH CỦA TỪNG TEM (16/11/2026, mig 135 — người dùng chốt "theo từng 1 tem"): 2 ô nhập lúc in tem
//   (sidebar 1 lệnh: 1 bộ cho lượt, "Số tem" N ⇒ MỖI tem cùng số · bảng in nhiều dòng: mỗi dòng 1 bộ) + sửa ở Sửa tem.
//   Trống ⇒ null. Số nguyên ≥ 0, Σ (công ty + khách) ≤ SL in của tem (là phần bổ sung NẰM TRONG tem). Đi ERP SF0
//   `@pSLBSCty` / `@pSLBSKhachHang` của đúng tem đó (`erpGhiInTem.taoPayload`). Chưa chạy mig 135 mà có số ⇒ 409.
async function boSungTem(src, soLuong, nhan = '') {
  const so = (v, ten) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) {
      throw new AppError(`${nhan ? `${nhan}: ` : ''}${ten} phải là số nguyên ≥ 0`, { status: 422, errorCode: 'SL_BO_SUNG_SAI' });
    }
    return n;
  };
  const slBsCty = so(src && src.slBsCty, 'SL bổ sung do công ty');
  const slBsKhach = so(src && src.slBsKhach, 'SL bổ sung do khách hàng');
  if (slBsCty == null && slBsKhach == null) return { slBsCty: null, slBsKhach: null };
  if ((slBsCty || 0) + (slBsKhach || 0) > Number(soLuong)) {
    throw new AppError(`${nhan ? `${nhan}: ` : ''}SL bổ sung (công ty ${slBsCty || 0} + khách ${slBsKhach || 0}) lớn hơn SL in của tem (${soLuong})`,
      { status: 422, errorCode: 'BO_SUNG_VUOT_SL' });
  }
  if (!(await repo.temCoCotBoSung())) {
    throw new AppError('Chưa chạy migration 135 nên chưa lưu được SL bổ sung theo tem', { status: 409, errorCode: 'CHUA_MIGRATION_135' });
  }
  return { slBsCty, slBsKhach };
}

// ─────────────────────────────────────────────────────────────────────────────
// BÁO NGƯỢC LÊN ERP MỖI LẦN IN TEM (`POST /ghi-in-tem` → proc `MES_spr_MES2SF0`)
//
// ⚠⚠ CHẠY NGẦM — bên gọi KHÔNG `await`. Timeout 10s × 3 lần + backoff ⇒ xấu nhất ~33s; chặn
//   response từng ấy thời gian là hỏng thao tác của người đứng chờ máy in. Tem đã tạo xong rồi,
//   ERP chỉ là bên nhận tin.
// ⚠ KHÔNG BAO GIỜ ném lỗi ra ngoài: mọi nhánh hỏng đều ghi `audit_log` (`ERP_GHI_IN_TEM_LOI`,
//   kèm nguyên payload) để gửi lại bằng tay, rồi thôi.
// ⚠ `Toin` gửi null — danh mục TỔ IN thuộc phase 2 (bảng `to_in` + gắn tổ cho chuyền/user +
//   ô chọn lúc in tem + phân quyền theo tổ). Mẫu ERP cho thấy proc nhận null bình thường.
// ─────────────────────────────────────────────────────────────────────────────
// `ngayCt` = NGÀY CHỨNG TỪ người in tự đặt ở khối "Ngày ca / giờ SX" (mặc định hôm nay, sửa được).
// `maApi` (27/09/2026): tem 13 gia công gửi kênh `ERP_GUI_TEM_GIA_CONG` (`/gui-du-lieu-tem-gia-cong`
// → proc JQ6). Cùng 20 trường, cùng vòng lặp ⇒ MỖI TEM 1 LƯỢT GỌI + 1 IDMES RIÊNG (in 2 tem = gọi 2 lần).
async function guiGhiInTem(items, actorId, ngayCt = null, { maApi = 'ERP_GHI_IN_TEM' } = {}) {
  const list = (items || []).filter((x) => x && x.temId);
  if (!list.length) return;
  const xong = new Set(); // tem đã có kết quả (gửi xong / đã có dòng / cố ý bỏ qua) — catch chỉ ghi lỗi cho tem còn lại
  let dangGui = null;     // { temId, idMes, maTem } của tem đang xử lý — hỏng giữa chừng thì giữ được IDMES đã cấp
  try {
    const rows = await repo.duLieuGhiInTem(list.map((x) => ({ temId: x.temId, dotVaiId: x.dotVaiId || null })), ngayCt);
    const theoTem = new Map(rows.map((r) => [r.tem_id, r]));

    for (const it of list) {
      const r = theoTem.get(it.temId);
      if (!r) {
        console.error(`[ghi-in-tem] ✗ Không đọc được dữ liệu tem ${it.temId} — bỏ qua lời gọi ERP`);
        xong.add(it.temId);
        await ghiChuaGuiDuoc(maApi, {
          temId: it.temId, ngayCt, soLuong: it.soLuong ?? null, huy: it.soLuongHuy, thieu: it.soLuongThieu,
          loi: 'Không đọc được dữ liệu tem', actorId,
        });
        continue;
      }
      // Lệnh thường không truyền `dotVaiId` ⇒ lấy đợt đại diện. Prod hiện không có ca 1 phần in mà
      // nhiều đợt vải, nhưng vẫn cảnh báo để phát hiện sớm nếu về sau xuất hiện.
      if (!it.dotVaiId && Number(r.so_dot_cua_lenh) > 1) {
        console.warn(`[ghi-in-tem] ⚠ Lệnh ${r.ma_lenh_san_xuat} có ${r.so_dot_cua_lenh} đợt vải mà lượt in không chỉ rõ đợt — đang lấy đợt đầu (${r.id_dot_nhan_vai})`);
      }
      // ⚠⚠ LỌC THEO CODE PHẦN **TRƯỚC KHI CẤP `IDMES`** — cấp trước rồi mới bỏ qua là **thủng dãy
      //   số** của ERP một cách vô ích (mỗi lần `capIdMes` là tiêu 1 số trong ngày).
      // ⚠ Bỏ qua IM LẶNG (chốt với người dùng): không gọi ERP, KHÔNG ghi audit_log — giống hệt lúc
      //   tắt hẳn API. In nhiều mà ghi log "đã bỏ qua" thì `audit_log` phình rất nhanh.
      // (Bộ lọc code phần chỉ khai cho ERP_GHI_IN_TEM — kênh khác không lọc.)
      if (maApi === 'ERP_GHI_IN_TEM' && !(await apiChoPhepPhanIn('ERP_GHI_IN_TEM', r.ma_phan))) { xong.add(it.temId); continue; }
      // ⚠ CHỜ CÓ MÃ TEM ERP CẤP mới gửi (30/09/2026) — tem mang mã MES tự sinh (`TEM…`, API xin số tắt)
      //   thì KHÔNG gửi, chỉ ghi 1 dòng lỗi ở Lịch sử API. Kiểm TRƯỚC khi cấp IDMES.
      if (!laMaTemErp(r.ma_tem)) {
        xong.add(it.temId);
        await ghiChuaCoMaErp(maApi, { idBanGhi: it.temId, maTem: r.ma_tem, actorId });
        continue;
      }

      dangGui = { temId: it.temId, maTem: r.ma_tem, idMes: null };
      const idMes = await repo.capIdMes();
      // Hỏng khâu cấp số thì các tem sau cũng vậy ⇒ dừng; catch ghi 1 dòng lỗi cho từng tem chưa gửi.
      if (idMes == null) throw new Error('Không cấp được IDMES');
      dangGui.idMes = idMes;

      // Dựng 20 trường ở NGUỒN CHUNG `utils/erpGhiInTem.taoPayload` (dùng chung với sửa đạt tem 17).
      // Bên gọi truyền `soLuong` khi SL tem ≠ SL cần báo — tem gia công lưu `so_luong = đạt + hủy`
      // (vải thực nhận) nên phải báo ĐẠT ở đây và HỦY ở `Soluongloi`, không thì ERP đếm hủy 2 lần.
      const payload = taoPayload(r, {
        idMes, soLuong: it.soLuong, soLuongHuy: it.soLuongHuy, soLuongThieu: it.soLuongThieu,
      });
      const kq = await ghiInTem(payload, { maApi });
      xong.add(it.temId); // từ đây ERP đã được gọi (hoặc API tắt) — dòng kết quả do `logGhiInTem` lo, có thử lại
      if (kq.bo_qua) continue; // tắt ở Cài đặt API — không ghi audit lỗi
      // ⚠ Truyền cả `kq.data` (phản hồi ERP) để lịch sử hiện được "gửi gì → nhận gì" trong 1 màn.
      await repo.logGhiInTem(it.temId, kq.ok, kq.body, kq.error, actorId, kq.data, maApi, kq);
    }
  } catch (e) {
    console.error(`[ghi-in-tem] ✗ Lỗi ngoài dự kiến khi báo ERP: ${e.message}`);
    // Tem chưa kịp gửi ⇒ để lại 1 dòng LỖI ở Lịch sử API (có nút Gửi lại) — bản cũ không để lại gì.
    for (const it of list) {
      if (xong.has(it.temId)) continue;
      const cungTem = dangGui && dangGui.temId === it.temId ? dangGui : null;
      await ghiChuaGuiDuoc(maApi, {
        temId: it.temId, maTem: cungTem && cungTem.maTem, idMes: cungTem && cungTem.idMes,
        ngayCt, soLuong: it.soLuong ?? null, huy: it.soLuongHuy, thieu: it.soLuongThieu, loi: e.message, actorId,
      }).catch(() => {});
    }
  }
}

async function printTem(phieuId, soLuong, actorId, body) {
  const meta = temMeta(body);
  const qty = Number(soLuong);
  if (!qty || qty <= 0) {
    throw new AppError('Số lượng in phải > 0', { status: 422, errorCode: 'INVALID_QTY' });
  }
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Phiếu không ở trạng thái đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  await kiemThoInPhanCong(phieu, actorId); // chưa phân công thợ in (ca này) ⇒ không in; có ⇒ áp phân công đầu ca
  const caIn = await kiemNgayCaChungTu(phieu, body); // thiếu Ngày ca / Ngày chứng từ ⇒ không in (nhập đầu ca)

  // Luật: tổng đã in không vượt quá 110% SL release của lệnh — tem BTP trước có trần riêng (`kiemTranIn`).
  const lenh = await repo.getLenhBasic(phieu.lenh_san_xuat_id);
  const target = Number(lenh?.so_luong_release) || 0;
  const them = meta.btpTruoc ? { btp: qty } : qty;
  if (target > 0) kiemTranIn(target, await repo.getPrintedTach(phieuId), them);
  // Mig 126/127: tem in kiếng ⇒ bắt buộc loại kiếng + hệ số + SL kiếng (trước khi xin mã tem ERP).
  // ⚠ 07–08/12/2026 người dùng chốt: KIẾNG ỦI chỉ 1 tem đi KCS — tem in kiếng (+ tem ép nếu có In thường, 14/12) ẩn ngay lúc in; phần in 2 công
  //   đoạn khác không ẩn (`anKcs.anKhiInTx`, nguồn luật `quality/anKcsCongDoan.js`).
  const kieng = await loaiKieng.kiemKiengIn(canNhapKieng(lenh?.luong_sx, lenh?.giai_doan, !!lenh?.in_kieng), body);
  const metaCd = { ...kieng, ...(await boSungTem(body, qty)) };

  // In tem xong tự đưa vào xe phơi mặc định + bắt đầu đếm ngược ngay.
  const xe = await repo.getDefaultXePhoi();
  if (!xe) throw new AppError('Chưa cấu hình xe phơi để bắt đầu phơi', { status: 409, errorCode: 'NO_XE' });
  // Thời gian chờ khô = cấu hình của phần in (nếu có) hoặc mặc định 60'.
  const dryMin = (await repo.getDryMinForPhieu(phieuId)) ?? DEFAULT_DRY_MIN;

  // Mã tem lấy TỪ ERP (barcode 12 số, đã sẵn tiền tố `15`). Lấy TRƯỚC transaction: gọi HTTP bên trong
  // sẽ giữ transaction hở suốt thời gian chờ, mà lỗi mạng còn abort cả transaction.
  // Đặt SAU mọi guard ở trên (110% SL release, xe phơi…) để không tiêu số của ERP một cách vô ích.
  // `null` = API mã tem đang TẮT ở Hệ thống > Cài đặt API ⇒ lùi về dãy `TEM00123` của MES.
  const maTem = (await layBarcodeTem(actorId)) || (await repo.nextMaTem());
  let newTemId;
  let vaiCho = null; // số vải hủy / thiếu đang CHỜ của phiếu — gắn vào tem này (21/10/2026)
  await withTransaction(async (client) => {
    await kiemTran110Tx(client, phieuId, target, them);
    newTemId = await repo.createTem(client, { phieuId, maTem, soLuong: qty, ...meta, ...metaCd }, actorId);
    await anKcs.anKhiInTx(client, newTemId, actorId);
    await repo.logTemPrint(client, { temId: newTemId, maTem, actorId });
    await repo.logNgayCtTem(client, newTemId, body?.ngayCt, actorId);
    await repo.addTemToXe(client, { temId: newTemId, xeId: xe.id, soLuongPhoi: qty, phut: dryMin, theoTem: true }, actorId);
    vaiCho = await nhanVaiChoTx(client, phieuId, actorId, { temId: newTemId });
  });
  await nhoDauCa(caIn, body, actorId);
  if (vaiCho) {
    const dots = await repo.getLenhDotVaiList(phieu.lenh_san_xuat_id);
    const dot = dots.find((d) => d.dot_vai_ve_id === vaiCho.dot_vai_ve_id) || dots[0];
    await ghiVaiTheoTem(phieu, dot, {
      huy: vaiCho.huy, thieu: vaiCho.thieu, lyDoHuy: vaiCho.ly_do_huy, lyDoThieu: vaiCho.ly_do_thieu, temId: newTemId,
    }, actorId);
  }
  await tracking.moveByLenh(phieu.lenh_san_xuat_id, 'CHO_KHO', actorId); // in tem → xe phơi → CHỜ KHÔ
  // Báo ERP — CỐ Ý không `await` (xem ghi chú ở `guiGhiInTem`): người in không phải chờ. Hủy / thiếu = số chờ vừa gắn.
  guiGhiInTem([{
    temId: newTemId, dotVaiId: null, soLuongHuy: vaiCho ? vaiCho.huy : 0, soLuongThieu: vaiCho ? vaiCho.thieu : 0,
  }], actorId, body?.ngayCt || null);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'tem' });
  sockets.emit('drying:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'auto-phoi' });
  const run = await getRun(phieu.lenh_san_xuat_id);
  return { ...run, new_tem_id: newTemId, vai_gan_tem: vaiCho ? { huy: vaiCho.huy, thieu: vaiCho.thieu } : null };
}

// IN TEM NHIỀU PHẦN IN 1 LƯỢT (lệnh GOM SET): mỗi đợt vải/phần in nhập 1 số lượng → tạo N tem trong
// CÙNG 1 transaction, FE in nhãn liên tiếp (xong phần in 1 → phần in 2 → …).
// Trần số lượng (theo chốt "như hiện tại, theo từng đợt của từng phần"):
//   · từng dòng : ≤ 110% SL đưa vào SX của đợt đó (lenh_sx_dot_vai.so_luong)
//   · tổng cộng : đã in + Σ nhập ≤ 110% SL release của lệnh (giữ nguyên luật cũ)
// ⚠ Trần TỪNG DÒNG chỉ tính trong LƯỢT NHẤN NÀY, không lũy kế qua các lượt in trước — vì bảng `tem`
//   không lưu đợt vải (giữ schema như cũ) nên không biết đã in bao nhiêu cho từng phần in.
//   Trần TỔNG của lệnh vẫn lũy kế đầy đủ nên không in vượt được toàn lệnh.
// 07/10/2026: cũng là đường IN NHIỀU TEM 1 LẦN (ô "Số tem" ở RunPanel) — N dòng cùng đợt (hoặc `dotVaiId`
//   null với lệnh thường) ⇒ N tem, FE in N tờ trong 1 cửa sổ.
const TOI_DA_TEM_MOT_LUOT = 50;
async function printTemBatch(phieuId, items, actorId, body) {
  const meta = temMeta(body);
  const raw = Array.isArray(items) ? items : [];
  const soDuong = (v) => Math.max(0, Math.trunc(Number(v) || 0));
  // `i` = vị trí dòng trong lượt — để gắn vải hủy/thiếu của dòng vào ĐÚNG tem của dòng đó (21/10/2026).
  const dongVao = raw.map((it, i) => ({
    i, dotVaiId: it.dotVaiId || null, soLuong: Number(it.soLuong), gcMauVai: it.gcMauVai || null,
    huy: soDuong(it.soLuongHuy), thieu: soDuong(it.soLuongThieu),
    // BTP trước / cuối RIÊNG từng dòng (25/10/2026 — bảng In tem nhiều phần); không gửi ⇒ theo ô chung của lượt.
    btpTruoc: it.btpTruoc === undefined ? undefined : !!it.btpTruoc,
    btpCuoi: it.btpCuoi === undefined ? undefined : !!it.btpCuoi,
    // In kiếng (mig 127): loại · hệ số · SL kiếng RIÊNG từng dòng (= từng tem); khóa nào không gửi ⇒ theo ô chung của lượt.
    kieng: {
      loaiKiengId: it.loaiKiengId !== undefined ? it.loaiKiengId : body?.loaiKiengId,
      heSoKieng: it.heSoKieng !== undefined ? it.heSoKieng : body?.heSoKieng,
      slKieng: it.slKieng !== undefined ? it.slKieng : body?.slKieng,
    },
    // SL bổ sung công ty / khách RIÊNG từng dòng (= từng tem, mig 135); khóa nào không gửi ⇒ theo ô chung của lượt.
    boSung: {
      slBsCty: it.slBsCty !== undefined ? it.slBsCty : body?.slBsCty,
      slBsKhach: it.slBsKhach !== undefined ? it.slBsKhach : body?.slBsKhach,
    },
  }));
  const list = dongVao.filter((it) => it.soLuong > 0);
  // Vải hủy / vải thiếu nhập NGAY TRONG bảng In tem: dòng có in tem ⇒ gắn vào tem của dòng; dòng KHÔNG in tem (SL in
  // = 0) ⇒ gắn vào tem đầu cùng đợt trong lượt (không có thì tem đầu lượt) — 21/10/2026 "hủy / thiếu theo tem".
  // 19/10/2026: dòng KHÔNG chỉ đợt (lệnh thường — modal In tem nhiều lệnh) ⇒ quy về đợt đầu của lệnh (bên dưới).
  const vaiRaw = dongVao.filter((it) => it.huy > 0 || it.thieu > 0);
  if (!list.length) throw new AppError('Nhập số lượng in cho ít nhất 1 phần in', { status: 422, errorCode: 'EMPTY' });
  // Mỗi tem xin 1 mã ERP TUẦN TỰ trước transaction ⇒ chặn lượt quá lớn (người đứng máy chờ + giữ phiên lâu).
  if (list.length > TOI_DA_TEM_MOT_LUOT) {
    throw new AppError(`Mỗi lượt in tối đa ${TOI_DA_TEM_MOT_LUOT} tem (đang ${list.length})`, { status: 422, errorCode: 'QUA_NHIEU_TEM' });
  }

  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Phiếu không ở trạng thái đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  await kiemThoInPhanCong(phieu, actorId); // chưa phân công thợ in (ca này) ⇒ không in; có ⇒ áp phân công đầu ca
  const caIn = await kiemNgayCaChungTu(phieu, body); // thiếu Ngày ca / Ngày chứng từ ⇒ không in (nhập đầu ca)

  const dotVaiList = await repo.getLenhDotVaiList(phieu.lenh_san_xuat_id);
  const byId = new Map(dotVaiList.map((d) => [d.dot_vai_ve_id, d]));
  const dotMacDinh = dotVaiList[0] ? dotVaiList[0].dot_vai_ve_id : null;
  const vaiList = vaiRaw.map((v) => ({ ...v, dotVaiId: v.dotVaiId || dotMacDinh })).filter((v) => v.dotVaiId);
  // ⚠ 07/10/2026 in NHIỀU TEM cùng lúc (ô "Số tem"): 1 đợt có thể có N dòng trong lượt ⇒ trần 110% từng đợt
  //   so với TỔNG SL các tem của đợt đó trong lượt, không phải từng tem (N tem nhỏ lách được trần).
  // BTP trước tính trần RIÊNG (29/10/2026 — `kiemTranIn`): khóa `<đợt>|btp` / `<đợt>|thuong`.
  const laBtp = (it) => (it.btpTruoc !== undefined ? it.btpTruoc : !!meta.btpTruoc);
  const tongTheoDot = new Map();
  for (const it of list) {
    if (!it.dotVaiId) continue;
    const d = byId.get(it.dotVaiId);
    if (!d) throw new AppError('Đợt vải không thuộc đợt sản xuất này', { status: 422, errorCode: 'BAD_DOT_VAI' });
    const k = `${it.dotVaiId}|${laBtp(it) ? 'btp' : 'thuong'}`;
    tongTheoDot.set(k, (tongTheoDot.get(k) || 0) + it.soLuong);
  }
  for (const [k, slDot] of tongTheoDot) {
    const [dotVaiId, loai] = k.split('|');
    if (loai === 'btp') continue; // tem BTP trước không bị chặn số lượng (người dùng chốt 29/10/2026)
    const d = byId.get(dotVaiId);
    const capDot = Math.floor((Number(d.sl_vao_sx) || 0) * 1.1);
    if (capDot > 0 && slDot > capDot) {
      throw new AppError(
        `Phần in ${d.ma_phan}: vượt 110% SL vào sản xuất của đợt (tối đa ${capDot}, nhập ${slDot})`,
        { status: 422, errorCode: 'OVER_LIMIT_DOT' }
      );
    }
  }

  const lenh = await repo.getLenhBasic(phieu.lenh_san_xuat_id);
  const target = Number(lenh?.so_luong_release) || 0;
  const them = list.reduce((s, x) => {
    if (laBtp(x)) s.btp += x.soLuong; else s.thuong += x.soLuong;
    return s;
  }, { thuong: 0, btp: 0 });
  if (target > 0) {
    kiemTranIn(target, await repo.getPrintedTach(phieuId), them, { tienTo: 'Vượt quá 110% SL release của đợt SX' });
  }
  // Mig 126/127: tem in kiếng ⇒ bắt buộc loại kiếng + hệ số + SL kiếng cho TỪNG TEM (dòng); tem công đoạn đầu không
  //   vào KCS. Kiểm hết trước khi xin mã tem ERP.
  const canKieng = canNhapKieng(lenh?.luong_sx, lenh?.giai_doan, !!lenh?.in_kieng);
  const nhoKieng = new Map();
  for (const it of list) {
    const d = it.dotVaiId ? byId.get(it.dotVaiId) : null;
    const nhan = list.length > 1 ? `Dòng ${list.indexOf(it) + 1}${d && d.ma_phan ? ` (${d.ma_phan})` : ''}` : '';
    // eslint-disable-next-line no-await-in-loop
    it.kiengDong = await loaiKieng.kiemKiengIn(canKieng, it.kieng, { nhan, nho: nhoKieng });
    // eslint-disable-next-line no-await-in-loop
    it.boSungDong = await boSungTem(it.boSung, it.soLuong, nhan);
  }

  const xe = await repo.getDefaultXePhoi();
  if (!xe) throw new AppError('Chưa cấu hình xe phơi để bắt đầu phơi', { status: 409, errorCode: 'NO_XE' });
  const dryMin = (await repo.getDryMinForPhieu(phieuId)) ?? DEFAULT_DRY_MIN;

  // Lấy ĐỦ N mã tem từ ERP TRƯỚC khi mở transaction (mỗi dòng 1 mã). Lỗi giữa chừng thì ném luôn —
  // chưa tem nào được tạo nên không phải dọn gì; số ERP đã lấy coi như bỏ.
  // `null` = API mã tem đang TẮT ⇒ tự sinh đủ N mã LIÊN TIẾP (không gọi `nextMaTem` N lần —
  // hàm đó dùng pool nên sẽ trả cùng một mã, gây trùng khóa UNIQUE).
  const maTemList = (await layNhieuBarcodeTem(list.length, actorId)) || (await repo.nextMaTemNhieu(list.length));

  const out = [];
  let vaiCho = null; // số chờ của phiếu (ô Vải hủy / thiếu sidebar 1 lệnh) — dùng khi bảng in KHÔNG nhập hủy/thiếu
  await withTransaction(async (client) => {
    await kiemTran110Tx(client, phieuId, target, them);
    for (const [i, it] of list.entries()) {
      const maTem = maTemList[i];
      // GC màu vải nhập RIÊNG từng dòng ở modal gom set → ưu tiên `it.gcMauVai`; không có thì dùng ô chung.
      const temId = await repo.createTem(client, {
        phieuId, maTem, soLuong: it.soLuong, ...meta, ...it.kiengDong, ...it.boSungDong,
        gcMauVai: (it.gcMauVai || '').trim() || meta.gcMauVai,
        ...(it.btpTruoc !== undefined ? { btpTruoc: it.btpTruoc } : {}),
        ...(it.btpCuoi !== undefined ? { btpCuoi: it.btpCuoi } : {}),
      }, actorId);
      await anKcs.anKhiInTx(client, temId, actorId); // 06/12/2026 — xem `printTem`
      await repo.logTemPrint(client, { temId, maTem, actorId });
      await repo.logNgayCtTem(client, temId, body?.ngayCt, actorId);
      await repo.addTemToXe(client, { temId, xeId: xe.id, soLuongPhoi: it.soLuong, phut: dryMin, theoTem: true }, actorId);
      const d = it.dotVaiId ? byId.get(it.dotVaiId) : null;
      out.push({
        tem_id: temId, ma_tem: maTem, dot_vai_id: it.dotVaiId, so_luong: it.soLuong,
        ma_phan: d ? d.ma_phan : null, huy: 0, thieu: 0, src: it.i,
        btp_truoc: it.btpTruoc !== undefined ? it.btpTruoc : !!meta.btpTruoc, // BTP trước ⇒ FE không in nhãn tem này
      });
    }
    // ƯU TIÊN số ở bảng in: có dòng nào nhập hủy/thiếu ⇒ BỎ số chờ; không có ⇒ gắn số chờ vào tem đầu lượt.
    const v = await nhanVaiChoTx(client, phieuId, actorId, { boQua: vaiList.length > 0, temId: out[0].tem_id });
    vaiCho = vaiList.length ? null : v;
  });
  await nhoDauCa(caIn, body, actorId);
  // Gắn vải của từng dòng vào TEM: dòng có in tem ⇒ tem của dòng; dòng chỉ ghi vải ⇒ tem đầu cùng đợt, không có ⇒ tem
  //   đầu lượt. Sổ ghi SAU transaction in tem — best-effort (thiếu mig 063/118 thì tem vẫn in xong).
  const temCuaDong = (v) => out.find((o) => o.src === v.i)
    || out.find((o) => (o.dot_vai_id || dotMacDinh) === v.dotVaiId) || out[0];
  for (const v of vaiList) {
    const o = temCuaDong(v);
    o.huy += v.huy; o.thieu += v.thieu;
    await ghiVaiTheoTem(phieu, byId.get(v.dotVaiId), { huy: v.huy, thieu: v.thieu, temId: o.tem_id }, actorId);
  }
  if (vaiCho) {
    const o = out[0];
    o.huy += vaiCho.huy; o.thieu += vaiCho.thieu;
    await ghiVaiTheoTem(phieu, byId.get(vaiCho.dot_vai_ve_id) || byId.get(o.dot_vai_id || dotMacDinh), {
      huy: vaiCho.huy, thieu: vaiCho.thieu, lyDoHuy: vaiCho.ly_do_huy, lyDoThieu: vaiCho.ly_do_thieu, temId: o.tem_id,
    }, actorId);
  }
  await tracking.moveByLenh(phieu.lenh_san_xuat_id, 'CHO_KHO', actorId);
  // Báo ERP từng tem — CỐ Ý không `await`. Lệnh gom set LUÔN có `dotVaiId` nên ERP nhận đúng đợt vải
  // của từng dòng (không phải đợt đầu tiên của lệnh). Vải hủy/thiếu lấy theo ĐÚNG DÒNG (tem) đã nhập.
  // ⚠ 19/10/2026: bản cũ tra theo ĐỢT ⇒ "Số tem" N tem cùng đợt (hủy/thiếu chỉ ở dòng đầu) gửi ERP số hủy/thiếu
  //   cho CẢ N tem (ERP đếm N lần). Nay chỉ tem của dòng mang số mới gửi.
  guiGhiInTem(out.map((o) => ({
    temId: o.tem_id, dotVaiId: o.dot_vai_id, soLuongHuy: o.huy || 0, soLuongThieu: o.thieu || 0,
  })), actorId, body?.ngayCt || null);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'tem', so_tem: out.length });
  sockets.emit('drying:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'auto-phoi' });
  const run = await getRun(phieu.lenh_san_xuat_id);
  return { ...run, tems_in: out, new_tem_id: out[0]?.tem_id || null };
}

// In lại tem = in lại NHÃN của CHÍNH tem đó — GIỮ NGUYÊN mã tem + sổ cái + xe phơi (không tạo tem mới,
// không đụng đồng hồ phơi). Dùng khi tem GIẤY bị mất/rách. Chỉ ghi thêm 1 lần in vào log_tem
// (tăng so_lan_in) + lý do để lưu vết. Cho in lại ở mọi giai đoạn trừ tem đã HỦY.
async function reprintTem(temId, lyDo, actorId) {
  if (!lyDo || !lyDo.trim()) throw new AppError('Nhập lý do in lại tem', { status: 422, errorCode: 'NO_LY_DO' });
  const ctx = await repo.getTemContext(temId);
  if (!ctx) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (ctx.trang_thai === 'HUY') throw new AppError('Tem đã hủy, không thể in lại', { status: 409, errorCode: 'WRONG_STAGE' });
  const soLan = await repo.nextReprint(temId);
  await repo.logReprint(temId, ctx.ma_tem, lyDo.trim(), soLan, actorId);
  sockets.emit('production:updated', { lenhId: ctx.lenh_san_xuat_id, action: 'reprint', temId });
  const run = await getRun(ctx.lenh_san_xuat_id);
  return { ...run, new_tem_id: temId, reprinted: ctx.ma_tem, so_lan_in: soLan };
}

// `dotVaiId` (tùy chọn): in nhãn cho ĐÚNG phần in của đợt vải đó — dùng khi in tem lệnh GOM SET.
async function temLabel(temId, dotVaiId = null) {
  const data = await repo.getTemLabelData(temId, dotVaiId);
  if (!data) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  // Ca sản xuất = suy từ giờ VN lúc sản xuất + loại ca của tuần (Ngắn/Dài). Query nhẹ riêng (IPS-safe).
  const [parts, map] = await Promise.all([repo.caPartsForTem(temId), planningRepo.caModeMap()]);
  data.ca = caFromParts(parts.ca_gio, parts.ca_phut, parts.ca_nam, parts.ca_tuan, map, parts.loai_chuyen);
  return data;
}

async function temLogs(phieuId) {
  return repo.listTemLogByPhieu(phieuId);
}

// `opts.phan` ('SL' | 'BS', 02/12/2026) = Chạy hoàn tất 1 PHẦN của lệnh lẫn số lượng + bổ sung — xem `finishRunPhan`.
async function finishRun(phieuId, actorId, opts = {}) {
  if (opts && opts.phan) return finishRunPhan(phieuId, opts.phan, actorId);
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await repo.finishPhieu(phieuId, actorId);
  // Vết người bấm (28/10/2026 — cột "Người hoàn tất" của Lịch sử hoàn tất). Phụ — không chặn.
  repo.getPrintedTotal(phieuId)
    .then((daIn) => repo.logChayHoanTat(phieuId, phieu.ma_lenh_san_xuat || null, daIn, actorId))
    .catch((e) => console.error(`[production] ✗ Ghi vết Chạy hoàn tất phiếu ${phieuId}: ${e.message}`));
  const epUi = await sauChayHoanTat(phieu.lenh_san_xuat_id, actorId);
  return { ...(await getRun(phieu.lenh_san_xuat_id)), ep_ui_activated: epUi ? epUi.ma_lenh_san_xuat : null };
}

// ─── CHẠY HOÀN TẤT TỪNG PHẦN — lệnh lẫn SỐ LƯỢNG + BỔ SUNG (02/12/2026) ─────────────────────────────────────────────
// Người dùng: "in bổ sung xong mà không hoàn tất được vì bị số lượng ảnh hưởng — tách ra cho chạy hoàn tất không bị ảnh hưởng bởi
//   số lượng hoặc bổ sung khác" (ca LSX11375: SL 1.200 chưa in + BS 42 đã in ⇒ cả lệnh 42 / 1.242 < 50%). Lệnh vẫn 1 lệnh 1 phiếu
//   (26/11 người dùng chốt "1 lệnh, 2 dòng làm riêng"); mỗi phần hoàn tất RIÊNG theo số CỦA PHẦN (`repo.soPhanSlBs`):
//   · Ngưỡng = đã in + vải hủy của phần ≥ 50% SL release của phần (cùng ngưỡng nút cả lệnh — FE `RunPanel minFinish`).
//   · Phần kia CHƯA hoàn tất ⇒ chỉ ghi vết `lenh_san_xuat` · HOAN_TAT_PHAN: phiếu vẫn ĐANG CHẠY cho phần kia, dòng của phần này
//     rời bảng Đang chạy (`monitorRunning.phan_hoan_tat`). Phần kia ĐÃ hoàn tất ⇒ Chạy hoàn tất cả phiếu như nút thường.
//   · Đọc lại + kiểm TRONG transaction sau khi khóa lệnh (2 người bấm cùng lúc).
const TEN_PHAN = { SL: 'số lượng', BS: 'bổ sung' };
function chuanPhan(phan) {
  const p = String(phan || '').trim().toUpperCase();
  if (!TEN_PHAN[p]) throw new AppError('Phần phải là SL (số lượng) hoặc BS (bổ sung)', { status: 422, errorCode: 'PHAN_SAI' });
  return p;
}
async function docPhanTx(client, phieuId) {
  const phieu = (await client.query(
    `SELECT ps.id, ps.trang_thai, ps.lenh_san_xuat_id, ls.ma_lenh_san_xuat FROM phieu_san_xuat ps
       JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id WHERE ps.id = $1`.replace(/\s+/g, ' '), [phieuId])).rows[0];
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  await client.query('SELECT 1 FROM lenh_san_xuat WHERE id = $1 FOR UPDATE', [phieu.lenh_san_xuat_id]);
  const tt = (await client.query('SELECT trang_thai FROM phieu_san_xuat WHERE id = $1', [phieuId])).rows[0];
  if (!tt || tt.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Phiếu không còn đang chạy — tải lại', { status: 409, errorCode: 'DA_DOI' });
  }
  const so = await repo.soPhanSlBs(phieu.lenh_san_xuat_id, client);
  if (!so || !so.la_mix) {
    throw new AppError('Lệnh không lẫn số lượng + bổ sung — dùng Chạy hoàn tất cả lệnh', { status: 409, errorCode: 'KHONG_LAN_SL_BS' });
  }
  return { phieu, so };
}

async function finishRunPhan(phieuId, phan, actorId) {
  const p = chuanPhan(phan);
  const khac = p === 'BS' ? 'SL' : 'BS';
  let ctx = null;
  await withTransaction(async (client) => {
    const { phieu, so } = await docPhanTx(client, phieuId);
    const x = so[p.toLowerCase()];
    if (x.hoan_tat) {
      throw new AppError(`Phần ${TEN_PHAN[p]} đã chạy hoàn tất rồi — tải lại`, { status: 409, errorCode: 'DA_HOAN_TAT_PHAN' });
    }
    const toiThieu = Math.ceil(x.release * 0.5);
    if (x.da_in + x.huy < toiThieu) {
      throw new AppError(`Phần ${TEN_PHAN[p]} cần đã in + vải hủy tối thiểu 50% SL release của phần (${toiThieu}) — mới ${x.da_in + x.huy}`,
        { status: 422, errorCode: 'CHUA_DU_PHAN' });
    }
    await repo.ghiVetPhanTx(client, phieu.lenh_san_xuat_id, 'HOAN_TAT_PHAN', {
      phan: p, phieu_id: phieuId, ma_lenh: phieu.ma_lenh_san_xuat, sl_release: x.release, da_in: x.da_in, vai_huy: x.huy,
    }, actorId);
    ctx = { lenhId: phieu.lenh_san_xuat_id, xongCa: so[khac.toLowerCase()].hoan_tat };
  });
  // Phần kia đã xong ⇒ hết việc trên phiếu ⇒ Chạy hoàn tất CẢ phiếu như nút thường (vết CHAY_HOAN_TAT + Lịch sử hoàn tất).
  if (ctx.xongCa) return { ...(await finishRun(phieuId, actorId)), phan_vua_hoan_tat: p, hoan_tat_ca_phieu: true };
  sockets.emit('production:updated', { lenhId: ctx.lenhId, action: 'finish-phan', phan: p });
  sockets.emit('dashboard:refresh', {});
  return { ...(await getRun(ctx.lenhId)), phan_vua_hoan_tat: p, hoan_tat_ca_phieu: false };
}

// Mở lại 1 phần đã hoàn tất (bấm nhầm) — phiếu phải còn đang chạy; lý do bắt buộc. Vết MO_LAI_HOAN_TAT_PHAN (dòng mới nhất thắng).
async function moLaiPhanChay(phieuId, phan, lyDo, actorId) {
  const p = chuanPhan(phan);
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Nhập lý do mở lại phần', { status: 422, errorCode: 'NO_LY_DO' });
  let lenhId = null;
  await withTransaction(async (client) => {
    const { phieu, so } = await docPhanTx(client, phieuId);
    if (!so[p.toLowerCase()].hoan_tat) {
      throw new AppError(`Phần ${TEN_PHAN[p]} chưa chạy hoàn tất — tải lại`, { status: 409, errorCode: 'CHUA_HOAN_TAT_PHAN' });
    }
    await repo.ghiVetPhanTx(client, phieu.lenh_san_xuat_id, 'MO_LAI_HOAN_TAT_PHAN',
      { phan: p, phieu_id: phieuId, ma_lenh: phieu.ma_lenh_san_xuat, ly_do: ly }, actorId);
    lenhId = phieu.lenh_san_xuat_id;
  });
  sockets.emit('production:updated', { lenhId, action: 'mo-lai-phan', phan: p });
  sockets.emit('dashboard:refresh', {});
  return getRun(lenhId);
}

// Việc SAU khi phiếu đã HOAN_TAT (dùng chung `finishRun` + `traVeKeHoachSx`): IN KIẾNG (điểm 16) — đợt vừa hoàn tất là
// giai đoạn IN ⇒ kích hoạt đợt ÉP ỦI liên kết sang "chờ chạy"; rồi báo socket. Trả lệnh ép ủi vừa kích hoạt (nếu có).
async function sauChayHoanTat(lenhId, actorId) {
  let epUi = null;
  const gd = await planningRepo.getLenhGiaiDoan(lenhId);
  if (gd && gd.giai_doan === 'IN') {
    epUi = await planningRepo.activateEpUi(lenhId, actorId);
    if (epUi) sockets.emit('workflow:updated', { lenhId: epUi.id, stage: 'RELEASE_2', epUi: true });
  }
  sockets.emit('production:updated', { lenhId, action: 'finish', epUiActivated: !!epUi });
  return epUi;
}

// ─── TRẢ VỀ KẾ HOẠCH KHI ĐANG CHẠY (22/10/2026, người dùng chốt) ─────────────────────────────────────────────────
// "Đang in được 1 nửa có thể trả về để làm lại kế hoạch chuyển qua máy khác in, trả về nhiều phần cùng lúc; số vải còn
// lại nhập tay sửa được." `items` = [{ lenhId, soLuong }] (số vải trả về của TỪNG lệnh — FE đã chia hàng gom nhiều
// lệnh về từng lệnh), lý do BẮT BUỘC. Mỗi lệnh 1 transaction riêng, TUẦN TỰ; lệnh lỗi không chặn lệnh sau ⇒ { ok, loi }.
//   · Lệnh phải đang chạy (phiếu mới nhất DANG_CHAY). 0 ≤ soLuong ≤ SL release − đã in (đọc lại TRONG transaction sau
//     khi khóa lệnh — 2 người bấm cùng lúc thì người sau thấy lệnh đã đóng ⇒ 409).
//   · Đã in > 0 HOẶC trả không trọn: GIẢM SL release đúng số trả về (rút từ đợt vải gắn lệnh SAU CÙNG trước, mỗi đợt
//     qua `manualentry.updateReleaseTx` — cùng hàm của *Cập nhật SL release*, giữ chặn "không dưới SL đã in" + audit
//     `UPDATE_SL_RELEASE`) ⇒ đợt có lại "còn release" và HIỆN LẠI ở Release 1; rồi CHẠY HOÀN TẤT phiếu ở máy này.
//     Trả ít hơn số còn lại ⇒ phần chênh coi như hao hụt (lệnh đóng với SL release = đã in + phần không trả).
//   · Chưa in tem nào + trả TRỌN SL release: không còn gì để giữ ⇒ hủy xác nhận chạy (`undoStartProduction`) rồi hủy
//     lệnh (`planning.rollbackLenh` đích RELEASE_1, force vì lệnh đã có phiếu HUY) ⇒ đợt về Release 1 nguyên vẹn, báo
//     ERP hủy kế hoạch như mọi lần hủy lệnh.
//   · Audit `TRA_VE_KE_HOACH_SX` (lý do · số trả về · đã in · SL release cũ/mới · cách xử lý).
// ⚠ CHƯA báo ERP Release 1 cho lệnh bị GIẢM SL (cùng khoảng trống với *Cập nhật SL release*); phần trả về sẽ đi ERP khi
//   Release 1 lại.
async function traVeKeHoachSx({ items, lyDo } = {}, actorId) {
  const reason = String(lyDo || '').trim();
  if (!reason) throw new AppError('Nhập lý do trả về Kế hoạch', { status: 422, errorCode: 'NO_LY_DO' });
  const ds = (Array.isArray(items) ? items : []).filter((x) => x && x.lenhId);
  if (!ds.length) throw new AppError('Chọn ít nhất 1 lệnh để trả về', { status: 422, errorCode: 'EMPTY' });
  if (new Set(ds.map((x) => String(x.lenhId))).size !== ds.length) {
    throw new AppError('Mỗi lệnh chỉ trả về 1 lần trong 1 lượt', { status: 422, errorCode: 'TRUNG_LENH' });
  }
  for (const x of ds) {
    const v = Number(x.soLuong);
    if (!Number.isInteger(v) || v < 0) throw new AppError('Số lượng trả về phải là số nguyên ≥ 0', { status: 422, errorCode: 'INVALID_QTY' });
  }
  const ok = [];
  const loi = [];
  for (const x of ds) {
    try {
      // eslint-disable-next-line no-await-in-loop
      ok.push(await traVeKeHoachMotLenh(String(x.lenhId), Number(x.soLuong), reason, actorId));
    } catch (e) {
      loi.push({ lenhId: x.lenhId, ma: e.maLenh || null, message: e.message || 'Lỗi', errorCode: e.errorCode || null });
    }
  }
  if (ok.length) {
    sockets.emit('workflow:updated', { stage: 'RELEASE_1', action: 'tra-ve-ke-hoach-sx' });
    sockets.emit('dashboard:refresh', {});
  }
  return { ok, loi };
}

async function traVeKeHoachMotLenh(lenhId, soLuong, lyDo, actorId) {
  const lenh = await repo.getLenhBasic(lenhId);
  const nem = (msg, opt) => { const e = new AppError(msg, opt); e.maLenh = lenh?.ma_lenh_san_xuat || null; throw e; };
  if (!lenh) nem('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const phieu = await repo.getActivePhieu(lenhId);
  if (!phieu || phieu.trang_thai !== 'DANG_CHAY') nem('Lệnh không còn đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });

  let ketQua = null;
  await withTransaction(async (client) => {
    // Khóa lệnh + đọc lại mọi số TRONG transaction.
    const { tt_lenh: ttLenh, tt_phieu: ttPhieu, dots, printed } = await repo.docTraVeKeHoachTx(client, lenhId, phieu.id);
    if (!ttLenh || ttLenh === 'HUY' || ttPhieu !== 'DANG_CHAY') {
      nem('Lệnh vừa được người khác xử lý — tải lại', { status: 409, errorCode: 'DA_DOI' });
    }
    const slRel = dots.reduce((s, d) => s + d.so_luong, 0);
    const toiDa = Math.max(0, slRel - printed);
    if (soLuong > toiDa) {
      nem(`Lệnh ${lenh.ma_lenh_san_xuat}: trả về ${soLuong} vượt vải còn lại ${toiDa} (SL release ${slRel} − đã in ${printed})`,
        { status: 409, errorCode: 'VUOT_CON_LAI' });
    }
    const cach = printed === 0 && soLuong === slRel && slRel > 0 ? 'HUY_LENH' : 'HOAN_TAT';
    if (cach === 'HOAN_TAT') {
      let con = soLuong;
      for (const d of dots) {
        if (con <= 0) break;
        const rut = Math.min(d.so_luong, con);
        if (rut <= 0) continue;
        // eslint-disable-next-line no-await-in-loop
        await manualRepo.updateReleaseTx(client, lenhId, d.dot_vai_ve_id, d.so_luong - rut, actorId);
        con -= rut;
      }
      await repo.finishPhieu(phieu.id, actorId, client);
    }
    await repo.logTraVeKeHoachSx(client, lenhId,
      { so_luong_release: slRel, da_in: printed, phieu_id: phieu.id },
      { ly_do: lyDo, tra_ve: soLuong, so_luong_release: cach === 'HOAN_TAT' ? slRel - soLuong : slRel, cach,
        ma_lenh: lenh.ma_lenh_san_xuat }, actorId);
    ketQua = { lenhId, ma: lenh.ma_lenh_san_xuat, tra_ve: soLuong, da_in: printed, cach };
  });

  if (ketQua.cach === 'HUY_LENH') {
    await undoStartProduction(phieu.id, actorId);
    await planningService.rollbackLenh(lenhId, {
      target: 'RELEASE_1', force: true, lyDo: `Trả về Kế hoạch khi đang chạy: ${lyDo}`,
    }, actorId);
  } else {
    await sauChayHoanTat(lenhId, actorId);
  }
  return ketQua;
}

async function monitor() {
  const [running, queue, slaSauSxPhut] = await Promise.all([
    repo.monitorRunning(), repo.monitorQueue(), repo.downstreamSlaAfterProduction(),
  ]);
  // Bảng "Đang chạy" ở màn Xác nhận chạy khóa theo LỆNH (`lenh_id`), không phải phiếu.
  return { running: await attachPhanInList(running, 'lenh_id'), queue, sla_sau_sx_phut: slaSauSxPhut };
}

async function getXePhoi() {
  const [xe, current] = await Promise.all([repo.listXePhoi(), repo.listCurrentPhoi()]);
  const byXe = {};
  current.forEach((c) => { (byXe[c.xe_phoi_id] = byXe[c.xe_phoi_id] || []).push(c); });
  return xe.map((x) => ({ ...x, tems: byXe[x.id] || [] }));
}

async function listTemChoPhoi(search) {
  return repo.listTemChoPhoi({ search });
}

async function addToXe({ temId, xeId, soLuongPhoi, phut }, actorId) {
  if (!temId || !xeId) throw new AppError('Thiếu tem hoặc xe phơi', { status: 422, errorCode: 'MISSING' });
  await withTransaction((client) => repo.addTemToXe(client, { temId, xeId, soLuongPhoi, phut }, actorId));
  sockets.emit('drying:updated', { temId, xeId });
  return getXePhoi();
}

async function adjustPhoi(temXeId, phut, actorId) {
  const ok = await repo.adjustPhoi(temXeId, phut, actorId);
  if (!ok) throw new AppError('Không tìm thấy lần phơi đang chạy', { status: 404, errorCode: 'NOT_FOUND' });
  sockets.emit('drying:updated', { temXeId });
  return getXePhoi();
}

async function listDrying(search) {
  // Tem hết giờ phơi → tự động chuyển DA_KHO (chờ KCS) trước khi liệt kê.
  try { await repo.promoteFinishedDrying(); } catch (e) { /* bỏ qua */ }
  return repo.listDryingTems({ search });
}

// Phơi lại 1 tem đã khô (từ màn KCS) — đưa tem về đang phơi với thời gian nhập vào.
async function redry(temId, phut, actorId) {
  const tem = await repo.getTemBasic(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai !== 'DA_KHO') {
    throw new AppError('Chỉ phơi lại tem đã khô (chờ KCS)', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const p = Number(phut);
  if (!p || p <= 0) throw new AppError('Nhập thời gian phơi lại (phút)', { status: 422, errorCode: 'INVALID_MIN' });
  const xe = await repo.getDefaultXePhoi();
  if (!xe) throw new AppError('Chưa cấu hình xe phơi', { status: 409, errorCode: 'NO_XE' });
  await withTransaction((client) => repo.redryTem(client, { temId, xeId: xe.id, phut: p }, actorId));
  sockets.emit('drying:updated', { temId, redry: true });
  sockets.emit('quality:updated', { temId, redry: true });
  sockets.emit('dashboard:refresh', {});
  return { ma_tem: tem.ma_tem, phut: p };
}

// ⚠⚠ 27/10/2026 (người dùng: "khi xác nhận khô sớm hơn giờ phải cho nhập owner cho khô với lý do"): phiên phơi chưa tới
//   giờ phơi xong dự kiến ⇒ BẮT BUỘC `owner` (người cho khô sớm — tên, nhiều người ngăn dấu phẩy) + `lyDo`
//   (422 `THIEU_OWNER_KHO` / `THIEU_LY_DO_KHO`); ghi vào audit `XAC_NHAN_KHO` (`som_phut`, `owner`, `ly_do`). Đã quá giờ
//   phơi thì như cũ (không hỏi).
async function confirmDry(temId, actorId, body = {}) {
  const tem = await repo.getTemBasic(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai !== 'DANG_PHOI') {
    throw new AppError('Tem không ở trạng thái đang phơi', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const owner = String(body.owner || '').trim().slice(0, 300);
  const lyDo = String(body.lyDo || '').trim().slice(0, 500);
  await withTransaction(async (client) => {
    const som = await repo.phutKhoSomTx(client, temId);
    if (som > 0) {
      if (!owner) throw new AppError(`Tem còn ${som} phút mới phơi xong — chọn owner cho khô sớm`, { status: 422, errorCode: 'THIEU_OWNER_KHO' });
      if (!lyDo) throw new AppError('Nhập lý do cho khô sớm', { status: 422, errorCode: 'THIEU_LY_DO_KHO' });
    }
    await repo.confirmDry(client, temId, actorId, som > 0 ? { som_phut: som, owner, ly_do: lyDo } : {});
  });
  sockets.emit('drying:updated', { temId, dried: true });
  sockets.emit('quality:updated', { temId, dried: true }); // tem vào hàng đợi KCS ngay
  sockets.emit('dashboard:refresh', {});
  return { ma_tem: tem.ma_tem };
}

// Báo cáo tem KCS kiểm trước giờ phơi xong dự kiến (≤ 93 ngày, mặc định hôm nay) — xem `repo.listKiemTruocKho`.
async function listKiemTruocKho(tuNgay, denNgay) {
  const { tu, den } = require('../../utils/khoangNgay').khoangNgayTuQuery({ tuNgay, denNgay });
  const items = await repo.listKiemTruocKho({ tuNgay: tu, denNgay: den });
  return { tu_ngay: tu, den_ngay: den, items };
}

// ----- HỦY LỆNH IN TEM: HỦY tem chưa kiểm + gỡ khỏi xe phơi, trả SL in về -----
async function listCancelableTem({ search, page, limit, offset }) {
  const { rows, total } = await repo.listCancelableTem({ search, offset, limit });
  return { items: rows, meta: buildMeta(page, limit, total) };
}

// DANH SÁCH TEM ĐÃ IN — xem thông tin tem không cần in ra giấy (2 trang, xem `repo.listTemDaIn`).
// `laGiaCong` do ROUTE quyết định (mỗi module 1 route + 1 quyền riêng), KHÔNG nhận từ query string:
// để client tự chọn thì người chỉ có quyền Kế hoạch sẽ xem được cả tem sản xuất.
async function listTemDaIn(q, laGiaCong = false) {
  const { rows, total, tong } = await repo.listTemDaIn({ ...q, laGiaCong, offset: q.offset, limit: q.limit });
  // Cột Trạng thái tách theo nhãn 15 · 16 · 17 (30/11/2026, `utils/trangThaiNhanTem.js`) — chỉ tem sản xuất của trang.
  if (!laGiaCong) await require('../../utils/trangThaiNhanTem').ganTrangThaiNhan(rows);
  return { items: rows, meta: { ...buildMeta(q.page, q.limit, total), tong } };
}

// KHÓA / MỞ KHÓA TAY THEO TỪNG TEM (18/11/2026, người dùng: "khóa theo từng tem, và mở khóa lại theo từng tem") — CHỈ ADMIN
//   (controller kiểm `laAdmin`). Mỗi tem đổi trạng thái = 1 dòng `audit_log` `tem_khoa` · `KHOA_TEM` | `MO_KHOA_TEM`
//   (dòng mới nhất là giá trị — `utils/khoaTem.js temDaKhoaSql`). Mở khóa hiệu lực 1 ngày rồi tự khóa lại (02/12/2026) —
//   tem đã tự khóa lại vẫn mang dòng MO_KHOA_TEM ⇒ bấm Mở khóa lần nữa ghi dòng mới (`da_khoa` lệch). Tem gia công (13)
//   không thuộc luật khóa ⇒ 409. Tem đang đúng trạng thái muốn đặt ⇒ bỏ qua (không ghi dòng thừa).
const KHOA_TOI_DA = 200;
async function datKhoaTem({ temIds, khoa, lyDo } = {}, actorId) {
  const ids = [...new Set((Array.isArray(temIds) ? temIds : [temIds]).filter(Boolean).map(String))];
  if (!ids.length) throw new AppError('Chọn tem để khóa / mở khóa', { status: 422, errorCode: 'EMPTY' });
  if (ids.length > KHOA_TOI_DA) throw new AppError(`Mỗi lần tối đa ${KHOA_TOI_DA} tem`, { status: 422, errorCode: 'QUA_NHIEU' });
  if (typeof khoa !== 'boolean') throw new AppError('Thiếu "khoa" (true = khóa, false = mở khóa)', { status: 422, errorCode: 'BAD_INPUT' });
  const ly = String(lyDo || '').trim() || null;
  if (ly && ly.length > 300) throw new AppError('Lý do dài quá 300 ký tự', { status: 422, errorCode: 'LY_DO_QUA_DAI' });
  const hd = khoa ? HD_KHOA : HD_MO;

  const tems = await repo.getTemKhoaMany(ids);
  if (tems.length !== ids.length) throw new AppError('Có tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const gc = tems.find((t) => String(t.ma_tem).startsWith('13'));
  if (gc) throw new AppError(`Tem gia công ${gc.ma_tem} không thuộc luật khóa tem`, { status: 409, errorCode: 'TEM_GIA_CONG' });

  const can = tems.filter((t) => t.da_khoa !== khoa || t.khoa_tay_hd !== hd);
  if (can.length) {
    await repo.ghiKhoaTem(can, { bang: BANG_KHOA, hd, khoa, ly, actorId });
    sockets.emit('production:updated', { action: khoa ? 'khoa-tem' : 'mo-khoa-tem' });
  }
  return { khoa, so_tem: can.length, bo_qua: tems.length - can.length, ma_tem: can.map((t) => t.ma_tem) };
}

// Hủy 1 lệnh in tem: đánh dấu tem HỦY (loại khỏi tổng đã in ⇒ trả SL release về) + gỡ xe phơi.
// Chỉ khi tem CHƯA kiểm (IN/phơi/khô, sổ cái KCS/OQC/giao = 0) để không hỏng sổ cái.
async function cancelPrintTem(temId, lyDo, actorId, { boQuaKhoa = false } = {}) {
  const tem = await repo.getTemForCancel(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai === 'HUY') throw new AppError('Tem đã hủy', { status: 409, errorCode: 'ALREADY' });
  if (!['IN', 'DANG_PHOI', 'DA_KHO', 'CHO_CD_SAU'].includes(tem.trang_thai)) { // CHO_CD_SAU = tem công đoạn đầu khô xong (mig 126)
    throw new AppError('Tem đã qua kiểm/giao — không thể hủy lệnh in tem', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const daKiem = tem.sl_kcs_dat + tem.sl_kcs_sua + tem.sl_kcs_huy + tem.sl_oqc_dat + tem.sl_da_giao;
  if (daKiem > 0) {
    throw new AppError('Tem đã được kiểm/giao một phần — không thể hủy lệnh in tem', { status: 409, errorCode: 'HAS_LEDGER' });
  }
  await chanTemKhoa(tem, { boQuaKhoa, viec: 'hủy' });
  const go = await withTransaction((client) => repo.cancelTem(client, temId, actorId)); // HỦY tem + gỡ khỏi xe phơi
  // Ảnh chụp để "Mở lại tem" trả đúng trạng thái + đúng phiên phơi (14/10/2026).
  await repo.logTemCancel(temId, tem.ma_tem, (lyDo || '').trim() || null, actorId,
    { trang_thai_cu: tem.trang_thai, xe_phoi_ids: (go && go.xe_phoi_ids) || [] });
  // Báo ERP hủy phiếu in tem (SF0) theo IDMES của lượt in — chạy ngầm, không chặn (14/10/2026).
  // ⚠ 26/11/2026: qua HÀNG CHỜ HỦY (`utils/erpChoHuy.js`) — lượt SF0 còn đang chạy / lỗi rồi gửi lại sau thì báo hủy khi SF0
  //   thành công (trước đây lúc hủy chưa có lượt thành công là bỏ qua luôn ⇒ ERP giữ phiếu của tem đã hủy).
  //   Dòng HUY_IN_TEM (người hủy · lý do · giờ) phải ghi TRƯỚC — hàng chờ đọc từ đó.
  erpChoHuy.xuLyNgam(temId);
  sockets.emit('production:updated', { lenhId: tem.lenh_san_xuat_id, action: 'huy-tem', temId });
  sockets.emit('drying:updated', { lenhId: tem.lenh_san_xuat_id, action: 'huy-tem' });
  sockets.emit('dashboard:refresh', {});
  return { id: temId, ma_tem: tem.ma_tem, ma_lenh_san_xuat: tem.ma_lenh_san_xuat, so_luong: tem.so_luong };
}

// ----- HỦY LẠI ERP (admin, Danh sách tem in — 26/11/2026): báo ERP hủy lại phiếu SF0 của tem ĐÃ hủy, khỏi Mở lại rồi Hủy.
//   Không đổi gì ở MES — xem `utils/erpChoHuy.huyLai`. Controller kiểm admin.
async function huyLaiErpTem(temId, lyDo, actorId) {
  const ly = String(lyDo || '').trim();
  if (ly.length > 300) throw new AppError('Lý do dài quá 300 ký tự', { status: 422, errorCode: 'LY_DO_QUA_DAI' });
  const kq = await erpChoHuy.huyLai(temId, { actorId, lyDo: ly });
  sockets.emit('production:updated', { action: 'huy-lai-erp', temId });
  return kq;
}

// ----- MỞ LẠI TEM IN ĐÃ HỦY (14/10/2026, người dùng yêu cầu "mở lại tem in, nếu có hủy") -----
// Đảo đúng việc `cancelPrintTem` đã làm: tem về trạng thái TRƯỚC khi hủy (IN / DANG_PHOI / DA_KHO) + các phiên phơi bị gỡ
// về DANG_PHOI (hết giờ phơi thì job tự chuyển DA_KHO) ⇒ SL tem tính lại vào "đã in" của lệnh, tem hiện lại ở Chờ khô/KCS.
// Báo ERP: GỬI LẠI lượt "ghi in tem" (SF0) với CÙNG IDMES (proc SF0 ghi đè theo IDMES — cùng đường nút "Gửi lại ERP")
//   ⇒ phiếu in tem bên ERP (đã hủy theo IDMES lúc hủy tem) được tạo lại. Chạy ngầm, lỗi chỉ ghi Lịch sử API.
// Guard: chỉ tem hủy bằng HUY_IN_TEM, không bị đụng sau lần hủy, lệnh/phiếu còn sống, sổ cái = 0, và cộng lại không vượt
//   110% SL release (cùng trần với In tem — đã in bù tem khác thì có thể không mở được).
async function listReopenableTem({ search, page, limit, offset }) {
  const { rows, total } = await repo.listReopenableTem({ search, offset, limit });
  return { items: rows, meta: buildMeta(page, limit, total) };
}

// `huyTheoLenh` (24/12/2026, CHỈ `phaninadmin/moLaiLuong` truyền): tem bị hủy KÈM lúc hủy cả lệnh (`cancelPhieuTemByLenhTx` không
//   ghi HUY_IN_TEM) — bên gọi đã đối chiếu giờ hủy trùng transaction hủy lệnh. `gomErp` = mảng nhận hàm gửi ERP (gửi tuần tự).
async function reopenPrintTem(temId, lyDo, actorId, { boQuaKhoa = false, huyTheoLenh = false, gomErp = null } = {}) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do mở lại tem', { status: 422, errorCode: 'NO_LY_DO' });
  const tem = await repo.getTemForReopen(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai !== 'HUY') throw new AppError('Tem đang không bị hủy — không cần mở lại', { status: 409, errorCode: 'CHUA_HUY' });
  if (tem.tem_goc_id) {
    throw new AppError('Tem sửa (17) không mở lại ở đây', { status: 409, errorCode: 'TEM_SUA' });
  }
  if (!huyTheoLenh && tem.su_kien_cuoi !== 'HUY_IN_TEM') {
    throw new AppError('Tem này bị hủy theo đường khác (hủy phần in / hủy lệnh / gộp tem / gia công) — không mở lại riêng tem được',
      { status: 409, errorCode: 'KHONG_PHAI_HUY_IN' });
  }
  if (tem.phieu_trang_thai === 'HUY' || tem.lenh_trang_thai === 'HUY') {
    throw new AppError(`Lệnh ${tem.ma_lenh_san_xuat || ''} / phiếu sản xuất của tem đã bị hủy — không mở lại tem được`,
      { status: 409, errorCode: 'LENH_DA_HUY' });
  }
  if (!huyTheoLenh && !tem.mo_lai_duoc) {
    throw new AppError('Tem đã bị thay đổi sau lần hủy in — không mở lại được', { status: 409, errorCode: 'DA_THAY_DOI' });
  }
  if (Number(tem.so_da_kiem) > 0) {
    throw new AppError('Tem đã có số kiểm/giao — không mở lại được', { status: 409, errorCode: 'HAS_LEDGER' });
  }
  await chanTemKhoa(tem, { boQuaKhoa, viec: 'mở lại' });
  // Trần 110% SL release — cùng luật In tem (`printTem`): mở lại = cộng SL tem này vào "đã in" của phiếu.
  const lenh = await repo.getLenhBasic(tem.lenh_san_xuat_id);
  const target = Number(lenh?.so_luong_release) || 0;
  if (target > 0) {
    const sl = Number(tem.so_luong || 0);
    kiemTranIn(target, await repo.getPrintedTach(tem.phieu_san_xuat_id), tem.btp_truoc ? { btp: sl } : sl,
      { tienTo: 'Mở lại tem sẽ vượt 110% SL release', duoi: ' — hủy bớt tem in bù trước' });
  }
  // Trạng thái trả về: ảnh chụp lúc hủy (từ 14/10/2026) — tem hủy trước đó thì SUY: có phiên phơi bị gỡ cùng lúc hủy
  //   ⇒ đang phơi · đã phơi xong ⇒ đã khô · còn lại ⇒ mới in.
  const chup = huyTheoLenh ? {} : (tem.huy_moi || {});
  const xeIds = Array.isArray(chup.xe_phoi_ids) ? chup.xe_phoi_ids : (tem.xe_huy_ids || []);
  let trangThai = ['IN', 'DANG_PHOI', 'DA_KHO', 'CHO_CD_SAU'].includes(chup.trang_thai_cu) ? chup.trang_thai_cu : null;
  if (!trangThai) trangThai = xeIds.length ? 'DANG_PHOI' : (tem.da_phoi_xong ? 'DA_KHO' : 'IN');
  if (trangThai === 'DANG_PHOI' && !xeIds.length) trangThai = tem.da_phoi_xong ? 'DA_KHO' : 'IN';
  // Tem khô: theo cờ HIỆN TẠI của tem (cờ có thể đã được nhả / gắn sau lúc hủy) — công đoạn đầu ⇒ chờ công đoạn sau.
  if (trangThai === 'CHO_CD_SAU' || trangThai === 'DA_KHO') trangThai = tem.cong_doan_dau ? 'CHO_CD_SAU' : 'DA_KHO';

  const ok = await withTransaction((client) => repo.reopenTem(client, temId, { trangThai, xePhoiIds: xeIds }, actorId));
  if (!ok) throw new AppError('Tem vừa được người khác mở lại', { status: 409, errorCode: 'ALREADY' });
  await repo.logTemReopen(temId, tem.ma_tem, ly, actorId, { trang_thai_moi: trangThai, xe_phoi_ids: xeIds });

  // Gửi lại SF0 cùng IDMES — ngầm, KHÔNG chặn (lỗi ⇒ dòng `ERP_GHI_IN_TEM_LOI`, bấm "Gửi lại" ở Cài đặt API).
  const dong = await repo.dongGhiInTemCuoi(temId).catch(() => null);
  if (dong) {
    const { guiLai } = require('../caidatapi/guiLai');
    if (gomErp) gomErp.push({ ten: `In tem ${tem.ma_tem}`, gui: () => guiLai('ERP_GHI_IN_TEM', dong.id, actorId) });
    else guiLai('ERP_GHI_IN_TEM', dong.id, actorId)
      .catch((e) => console.warn(`[mo-lai-tem] ⚠ Chưa gửi lại ERP được (tem ${tem.ma_tem}): ${e.message}`));
  }
  sockets.emit('production:updated', { lenhId: tem.lenh_san_xuat_id, action: 'mo-lai-tem', temId });
  sockets.emit('drying:updated', { lenhId: tem.lenh_san_xuat_id, action: 'mo-lai-tem' });
  sockets.emit('dashboard:refresh', {});
  return {
    id: temId, ma_tem: tem.ma_tem, ma_lenh_san_xuat: tem.ma_lenh_san_xuat, so_luong: tem.so_luong,
    trang_thai: trangThai, gui_lai_erp: !!dong,
  };
}

// ----- ĐÓNG LỆNH SẢN XUẤT (= Chạy hoàn tất, cưỡng bức khi lệch SL không bấm được ở màn SX) -----
async function listCloseCandidates() {
  return repo.monitorRunning(); // các phiếu đang chạy (DANG_CHAY) + printed/target để thấy lệch
}

async function closeProduction(phieuId, lyDo, actorId) {
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Phiếu không ở trạng thái đang chạy (có thể đã hoàn tất)', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const [printed, lenh] = await Promise.all([
    repo.getPrintedTotal(phieuId),
    repo.getLenhBasic(phieu.lenh_san_xuat_id),
  ]);
  await repo.finishPhieu(phieuId, actorId); // giống "Chạy hoàn tất": phiếu → HOAN_TAT (giai đoạn suy sang CHỜ KHÔ)
  await repo.logCloseProduction(phieuId, lenh?.ma_lenh_san_xuat || null, (lyDo || '').trim() || null,
    printed, lenh?.so_luong_release ?? null, actorId);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'finish' });
  sockets.emit('dashboard:refresh', {});
  return { phieu_id: phieuId, lenh_id: phieu.lenh_san_xuat_id, ma_lenh_san_xuat: lenh?.ma_lenh_san_xuat, printed };
}

// ----- MỞ LẠI LỆNH SẢN XUẤT (đã đóng/hoàn tất, cần in tiếp) — trong 2 ngày gần nhất -----
async function listReopenCandidates() {
  return repo.listReopenCandidates();
}

// LỊCH SỬ CHẠY HOÀN TẤT (28/10/2026) — `repo.listLichSuHoanTat`. Khoảng ngày theo lúc hoàn tất (giờ VN), ≤ 93 ngày.
async function listLichSuHoanTat(q) {
  const { rows, total } = await repo.listLichSuHoanTat(q);
  return { items: rows, meta: buildMeta(q.page, q.limit, total) };
}

// `boQuaHan` (19/10/2026): CHỈ trang Quản trị phần in truyền (quyền `PHAN_IN_ADMIN`) — lùi phần in về sản xuất / chờ
//   chạy thì phải mở lại phiếu dù đã đóng lâu hơn 2 ngày. Route của tab Hủy lệnh xác nhận KHÔNG truyền ⇒ luật cũ.
// `lyDo` + `tuLichSu` (28/10/2026 — nút "Mở lại" ở Lịch sử hoàn tất màn Xác nhận chạy): bỏ hạn 2 ngày, lý do BẮT BUỘC,
//   kiểm lại TRONG transaction sau khi khóa lệnh (lệnh chưa HUY · không phiếu khác đang chạy · là phiếu mới nhất của lệnh —
//   `repo.docMoLaiPhieuTx`, gương cờ `mo_lai_duoc` của danh sách).
async function reopenProduction(phieuId, actorId, { boQuaHan = false, lyDo = null, tuLichSu = false } = {}) {
  const ly = String(lyDo || '').trim();
  if (tuLichSu && !ly) throw new AppError('Nhập lý do mở lại', { status: 422, errorCode: 'NO_LY_DO' });
  const phieu = await repo.getPhieuFull(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'HOAN_TAT') {
    throw new AppError('Chỉ mở lại phiếu đã hoàn tất (đang chạy thì không cần mở lại)', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  if (!boQuaHan && !tuLichSu && (!phieu.tg_kt || (Date.now() - new Date(phieu.tg_kt).getTime()) > 2 * 24 * 60 * 60 * 1000)) {
    throw new AppError('Chỉ mở lại được lệnh đã đóng trong 2 ngày gần nhất', { status: 409, errorCode: 'TOO_OLD' });
  }
  await withTransaction(async (client) => {
    if (tuLichSu) {
      const p = await repo.docMoLaiPhieuTx(client, phieuId);
      if (!p || p.trang_thai !== 'HOAN_TAT') throw new AppError('Phiếu vừa đổi trạng thái — tải lại danh sách', { status: 409, errorCode: 'DA_DOI' });
      if (!p.mo_lai_duoc) {
        throw new AppError(p.lenh_trang_thai === 'HUY'
          ? `Lệnh ${p.ma_lenh_san_xuat} đã hủy — không mở lại được`
          : `Lệnh ${p.ma_lenh_san_xuat} đang có phiếu chạy khác hoặc đã có phiếu mới hơn — mở phiếu đó thay vì phiếu này`,
        { status: 409, errorCode: 'KHONG_MO_LAI_DUOC' });
      }
    }
    await repo.reopenPhieuTx(client, phieuId, phieu.lenh_san_xuat_id, actorId);
  });
  await repo.logReopenProduction(phieuId, phieu.ma_lenh_san_xuat, actorId,
    tuLichSu ? { ly_do: ly, nguon: 'LICH_SU_HOAN_TAT' } : {});
  await tracking.moveByLenh(phieu.lenh_san_xuat_id, 'SAN_XUAT', actorId);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'reopen' });
  sockets.emit('dashboard:refresh', {});
  return { phieu_id: phieuId, lenh_id: phieu.lenh_san_xuat_id, ma_lenh_san_xuat: phieu.ma_lenh_san_xuat };
}

// ----- NGỪNG LỆNH CHẠY (ngừng phần in đang chạy để in hàng gấp hơn) -----
// Kết thúc lượt chạy hiện tại (tem đã in đi tiếp Chờ khô/kiểm — giữ nguyên số lượng) và đưa lệnh về
// "chờ chạy" (RELEASE_2, KHÔNG cần test lại) để lập lại kế hoạch / hoán đổi phần in gấp hơn.
async function pauseLenhChay(phieuId, actorId) {
  const phieu = await repo.getPhieuFull(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Phiếu không ở trạng thái đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const printed = await repo.getPrintedTotal(phieuId);
  await repo.finishPhieu(phieuId, actorId);                                        // lượt chạy này kết thúc (tem đi tiếp)
  await withTransaction((client) =>
    repo.setLenhTrangThai(client, phieu.lenh_san_xuat_id, 'RELEASE_2', actorId));  // lệnh về chờ chạy (không test lại)
  await repo.logPauseLenhChay(phieu.lenh_san_xuat_id, phieu.ma_lenh_san_xuat, printed, actorId);
  await tracking.moveByLenh(phieu.lenh_san_xuat_id, 'RELEASE_2', actorId);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'ngung-lenh' });
  sockets.emit('workflow:updated', { lenhId: phieu.lenh_san_xuat_id, stage: 'RELEASE_2' });
  sockets.emit('dashboard:refresh', {});
  return { lenh_id: phieu.lenh_san_xuat_id, ma_lenh_san_xuat: phieu.ma_lenh_san_xuat, printed };
}

// ----- ĐỔI CHUYỀN của lượt chạy (máy hỏng / dồn tải sang chuyền khác) -----
// ⚠⚠ 27/10/2026 (người dùng chốt): CHỈ đổi PHIẾU (`phieu_san_xuat.chuyen_id` = chuyền THỰC TẾ đang in). Chuyền KẾ HOẠCH
//   `lenh_san_xuat.chuyen_id` GIỮ NGUYÊN — Kế hoạch ghi nhận theo kế hoạch, Sản xuất ghi nhận thực tế (trước đó đổi cả lệnh
//   ⇒ màn Kế hoạch "nhảy theo" Sản xuất). Màn theo dõi đang in đọc chuyền của phiếu (`repo.getLenhBasic`, `monitorRunning`…).
// ⚠ KHÔNG đụng tem/xe phơi: tem đã in xong thuộc về lượt in đó, đổi chuyền không làm chúng in lại.
async function doiChuyen(phieuId, { chuyenId, ghiChu }, actorId) {
  const phieu = await repo.getPhieuFull(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Chỉ đổi chuyền được khi lệnh đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  if (!chuyenId) throw new AppError('Chọn chuyền mới', { status: 422, errorCode: 'NO_CHUYEN' });
  const moi = await repo.getChuyenById(chuyenId);
  if (!moi) throw new AppError('Chuyền không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (moi.dang_hoat_dong === false) {
    throw new AppError('Chuyền đã ngừng hoạt động — chọn chuyền khác', { status: 409, errorCode: 'CHUYEN_NGUNG' });
  }
  const lenh = await repo.getLenhBasic(phieu.lenh_san_xuat_id);
  if (lenh && lenh.chuyen_id === chuyenId) {
    throw new AppError('Lệnh đang ở đúng chuyền này rồi', { status: 409, errorCode: 'KHONG_DOI' });
  }

  await withTransaction(async (client) => {
    await repo.setPhieuChuyen(client, phieuId, chuyenId, actorId);
  });
  await repo.logDoiChuyen(phieuId, {
    ma_lenh: phieu.ma_lenh_san_xuat || null,
    chuyen_cu: lenh ? { id: lenh.chuyen_id, ma: lenh.ma_chuyen, ten: lenh.ten_chuyen } : null,
    chuyen_moi: { id: moi.id, ma: moi.ma_chuyen, ten: moi.ten_chuyen },
    ghi_chu: (ghiChu || '').trim() || null,
  }, actorId);

  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'doi-chuyen' });
  sockets.emit('dashboard:refresh', {});
  return {
    phieu_id: phieuId,
    lenh_id: phieu.lenh_san_xuat_id,
    chuyen_cu: lenh ? (lenh.ten_chuyen || lenh.ma_chuyen) : null,
    chuyen_moi: moi.ten_chuyen || moi.ma_chuyen,
  };
}

// ----- HỦY LỆNH ĐANG CHẠY (bấm nhầm Xác nhận chạy) → đưa về danh sách chờ chạy -----
async function listUndoStartCandidates() {
  const running = await repo.monitorRunning();
  return running.filter((r) => Number(r.so_tem) === 0); // chỉ lệnh CHƯA in tem nào
}

async function undoStartProduction(phieuId, actorId) {
  const phieu = await repo.getPhieuById(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Phiếu không ở trạng thái đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const printed = await repo.getPrintedTotal(phieuId);
  if (printed > 0) {
    throw new AppError('Lệnh đã in tem — không thể hủy xác nhận chạy (dùng Hủy lệnh in tem / Đóng lệnh)', { status: 409, errorCode: 'HAS_TEM' });
  }
  const lenh = await repo.getLenhBasic(phieu.lenh_san_xuat_id);
  await withTransaction(async (client) => {
    await repo.cancelPhieuStart(client, phieuId, actorId);                       // phiếu → HUY
    await repo.setLenhTrangThai(client, phieu.lenh_san_xuat_id, 'RELEASE_2', actorId); // lệnh về "chờ chạy"
  });
  await repo.logUndoStart(phieuId, lenh?.ma_lenh_san_xuat || null, actorId);
  sockets.emit('production:updated', { lenhId: phieu.lenh_san_xuat_id, action: 'undo-start' });
  sockets.emit('dashboard:refresh', {});
  return { lenh_id: phieu.lenh_san_xuat_id, ma_lenh_san_xuat: lenh?.ma_lenh_san_xuat };
}

// ----- MỞ LẠI PHIẾU ĐÃ HỦY XÁC NHẬN CHẠY (24/12/2026 — `phaninadmin/moLaiLuong.js`) -----
// Phiếu về `trangThai` trước lúc hủy (DANG_CHAY | HOAN_TAT + `tgKt` cũ), lệnh về SAN_XUAT. Tem mở ở bước sau.
async function moLaiXacNhanChay(phieuId, { trangThai = 'DANG_CHAY', tgKt = null, lyDo } = {}, actorId) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw new AppError('Phải nhập lý do mở lại phiếu', { status: 422, errorCode: 'NO_LY_DO' });
  if (!['DANG_CHAY', 'HOAN_TAT'].includes(trangThai)) throw new AppError('Trạng thái mở lại không hợp lệ', { status: 422, errorCode: 'VALIDATION' });
  const p = await withTransaction(async (client) => {
    const x = await repo.docPhieuHuyTx(client, phieuId);
    if (!x) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
    if (x.trang_thai !== 'HUY') throw new AppError(`Phiếu ${x.ma_phieu_san_xuat} đang không bị hủy`, { status: 409, errorCode: 'CHUA_HUY' });
    if (!['RELEASE_2', 'SAN_XUAT'].includes(x.lenh_trang_thai)) {
      throw new AppError(`Lệnh ${x.ma_lenh_san_xuat} chưa ở Chờ chạy / Sản xuất — mở lại lệnh trước`, { status: 409, errorCode: 'WRONG_STAGE' });
    }
    if (trangThai === 'DANG_CHAY' && x.co_phieu_chay) {
      throw new AppError(`Lệnh ${x.ma_lenh_san_xuat} đang có phiếu khác chạy — chạy hoàn tất / hủy phiếu đó trước`, { status: 409, errorCode: 'CO_PHIEU_CHAY' });
    }
    await repo.moLaiPhieuHuyTx(client, { phieuId, lenhId: x.lenh_id, trangThai, tgKt, maLenh: x.ma_lenh_san_xuat, lyDo: ly }, actorId);
    return x;
  });
  await tracking.moveByLenh(p.lenh_id, 'SAN_XUAT', actorId);
  sockets.emit('production:updated', { lenhId: p.lenh_id, action: 'reopen' });
  sockets.emit('dashboard:refresh', {});
  return { phieu_id: phieuId, lenh_id: p.lenh_id, trang_thai: trangThai };
}

// ----- TRẢ VỀ KỸ THUẬT (màn Xác nhận chạy — cả "Chờ chạy" lẫn "Đang chạy") -----
// Sắp chạy / đang chạy mới phát hiện khuôn-film-mực sai ⇒ HỦY LỆNH + đưa phần in quay lại READY để
// kỹ thuật làm lại. Cùng ý nghĩa với nút "Trả về Kỹ thuật" ở Release 1, chỉ khác điểm xuất phát:
// ở đây lệnh ĐÃ release nên `planning.traVeKyThuat` sẽ bị chính guard `RELEASED` của nó chặn.
//
// ⚠⚠ TÁI DÙNG service đang chạy ngoài giao diện, KHÔNG viết đường ghi riêng (cùng nguyên tắc với
//   trang "Quản trị phần in" đích READY_KT): `planning.rollbackLenh` hủy lệnh (kèm phiếu + tem nếu
//   đã in) rồi `erpsync.reopenReadyForPhanIn` hủy Khuôn/Film/Mực + gắn cờ `can_lam_lai_ready`.
// ⚠⚠ THỨ TỰ BẮT BUỘC — hủy lệnh TRƯỚC: `reopenReadyForPhanIn` chỉ gắn cờ cho đợt vải CHƯA release
//   (`NOT EXISTS` lệnh ≠ HUY); gọi ngược lại thì cờ không được gắn mà cũng không báo lỗi gì.
// ⚠ Lệnh ĐANG CHẠY luôn có phiếu ⇒ phải đi đường `force` của `rollbackLenh` (nhánh thường chặn
//   `HAS_PHIEU`). `force` vẫn GIỮ guard `TEM_DA_XU_LY`: tem đã qua KCS/Sửa/OQC/giao thì chặn, vì hủy
//   lúc đó làm sai SỔ CÁI SỐ LƯỢNG — muốn gỡ phải hủy xác nhận từng công đoạn ở tab KCS/Sửa/OQC trước.
//   Quyền: route dùng `PROD_RUN` — người đứng chuyền chính là người phát hiện lỗi, và họ vốn đã hủy
//   được tem qua "Hủy lệnh in tem" / "Hủy lệnh đang chạy" (cùng quyền này).
async function traVeKyThuat(lenhId, { lyDo }, actorId) {
  const reason = String(lyDo || '').trim();
  if (!reason) throw new AppError('Nhập lý do trả về Kỹ thuật', { status: 422, errorCode: 'NO_LY_DO' });

  const lenh = await planningRepo.getLenhForCancel(lenhId);
  if (!lenh) throw new AppError('Lệnh sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (lenh.trang_thai === 'HUY') throw new AppError('Lệnh đã hủy', { status: 409, errorCode: 'ALREADY' });
  if (!['RELEASE_2', 'SAN_XUAT'].includes(lenh.trang_thai)) {
    throw new AppError('Chỉ trả về Kỹ thuật từ màn Xác nhận chạy (lệnh đang chờ chạy hoặc đang chạy)',
      { status: 409, errorCode: 'WRONG_STAGE' });
  }

  // Lấy phần in TRƯỚC khi hủy lệnh (junction `lenh_sx_dot_vai` không bị xóa, nhưng đọc trước cho chắc).
  const pinIds = await planningRepo.phanInIdsByLenh(lenhId);

  // 1) Hủy lệnh về READY — `force` chỉ khi lệnh đã có phiếu (đang chạy / đã in tem).
  const ketQuaLenh = await planningService.rollbackLenh(
    lenhId, { target: 'READY', lyDo: `[Trả về Kỹ thuật từ Sản xuất] ${reason}`, force: !!lenh.co_phieu }, actorId
  );

  // 2) Đưa phần in về READY: CHỈ hủy QC + gắn cờ làm lại cho đợt chưa release.
  // ⚠⚠ GIỮ NGUYÊN xác nhận Khuôn/Film/Mực (người dùng chốt 16/09/2026) — trước đây gọi
  //   `reopenReadyForPhanIn` hủy sạch, làm mất dấu công tổ kỹ thuật ở 2 sidebar *Lịch sử* +
  //   *Đã hoàn thành* (2 nguồn đó chỉ đọc dòng `DAT`). Đánh đổi: `erpsync.repository.chiHuyQcReady`.
  for (const pinId of pinIds) {
    await erpsyncRepo.chiHuyQcReady(pinId, lenh.giai_doan); // chỉ QC của công đoạn của lệnh (14/11/2026)
    await planningRepo.auditTraVeKyThuat(pinId, null, reason, actorId);
    // Dùng lại loai 'RELEASE1' (mức phần in) ⇒ màn READY/QC READY hiện sẵn badge + lý do mà KHÔNG
    // phải sửa gì bên `technical` (nó đọc `activeReturnsMap('RELEASE1', …)`); cờ tự tắt khi QC xác
    // nhận READY lại (`technical.confirmQC` → `resolveReturns('RELEASE1')`).
    await qaRepo.insertQcTraVe({ loai: 'RELEASE1', phanInId: pinId, lenhId, lyDo: reason }, actorId);
    thongBao.banThongBao({ loaiTraVe: 'RELEASE1', phanInId: pinId, actorId }); // chuông Kỹ thuật (mig 085)
  }

  await planningRepo.logPlanChange(null, lenhId, 'TRA_VE_KY_THUAT_SAN_XUAT',
    { trang_thai: lenh.trang_thai, so_tem: lenh.so_tem || 0 },
    { ma_lenh: lenh.ma_lenh_san_xuat, ly_do: reason, phan_in: pinIds.length, so_tem_huy: ketQuaLenh?.so_tem_huy || 0 },
    actorId);

  // `rollbackLenh` đã `tracking.revertToReady(dotVaiIds)` nên KHÔNG move lại ở đây (tránh ghi 2 lần).
  sockets.emit('production:updated', { lenhId, action: 'tra-ve-ky-thuat' });
  sockets.emit('workflow:updated', { lenhId, stage: 'READY', traVe: true });
  sockets.emit('ready:confirmed', { traVe: true }); // READY & QC READY nghe event này để tải lại ngầm
  sockets.emit('dashboard:refresh', {});
  return {
    lenh_id: lenhId, ma_lenh_san_xuat: lenh.ma_lenh_san_xuat, trang_thai_cu: lenh.trang_thai,
    phan_in: pinIds.length, so_tem_huy: ketQuaLenh?.so_tem_huy || 0, tu_set: ketQuaLenh?.tu_set === true,
  };
}

// ===== VƯỢT SẢN XUẤT =====
// Cộng SL vượt vào so_luong_release của lệnh + TRỪ SL đó khỏi các đợt vải CHƯA release của
// cùng phần in (đợt về 0 → ẩn). Ghi lịch sử. SL trừ là best-effort (thiếu đợt chưa release thì trừ được bao nhiêu hay bấy nhiêu).
async function vuotSanXuat(phieuId, soLuong, actorId) {
  const qty = Number(soLuong);
  if (!(qty > 0)) throw new AppError('Số lượng vượt phải > 0', { status: 422, errorCode: 'INVALID_QTY' });
  const ctx = await repo.getVuotContext(phieuId);
  if (!ctx) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const phanInIds = (ctx.phan_in_ids || []).filter(Boolean);

  const result = await withTransaction(async (client) => {
    const releaseSau = await repo.incLenhRelease(client, ctx.lenh_id, qty, actorId);
    // Trừ SL vượt khỏi các đợt vải chưa release (cùng phần in), theo thứ tự ngày vải về.
    // adjustDotVaiQty/markDotVaiGop dùng chung từ planningRepo.
    const dots = phanInIds.length ? await repo.listUnreleasedDotVaiForPhanIn(phanInIds) : [];
    let remain = qty;
    const chiTiet = [];
    for (const d of dots) {
      if (remain <= 0) break;
      const take = Math.min(remain, d.so_luong_vai_ve);
      if (take <= 0) continue;
      const conLai = await planningRepo.adjustDotVaiQty(client, d.id, -take, actorId);
      if (conLai <= 0) await planningRepo.markDotVaiGop(client, d.id, actorId);
      remain -= take;
      chiTiet.push({ dot_vai_ve_id: d.id, ma_dot_vai: d.ma_dot_vai, tru: take, con_lai: conLai });
    }
    const daTru = qty - remain;
    await repo.insertVuotHistory(client, {
      phieuId, lenhId: ctx.lenh_id, phanInId: phanInIds[0] || null,
      soLuongVuot: qty, releaseTruoc: ctx.so_luong_release, releaseSau,
      soLuongDaTru: daTru, chiTietTru: chiTiet,
    }, actorId);
    return { release_truoc: ctx.so_luong_release, release_sau: releaseSau, so_luong_da_tru: daTru, chi_tiet: chiTiet };
  });

  sockets.emit('production:updated', { lenhId: ctx.lenh_id, action: 'vuot-san-xuat' });
  sockets.emit('order:updated', { source: 'vuot' });
  sockets.emit('dashboard:refresh', {});
  return result;
}

module.exports = {
  listCandidates, getRun, startProduction, startProductionBatch, startProductionSpecial, printTem, printTemBatch, reprintTem, temLabel, temLogs, finishRun, moLaiPhanChay, monitor, vuotSanXuat,
  getXePhoi, listTemChoPhoi, addToXe, adjustPhoi, listDrying, confirmDry, listKiemTruocKho, redry,
  stopLine, resumeLine, listNgungChoHuy, huyNgungChuyen, addVaiHuy, xemVaiTem, suaVaiTheoTem, suaTem, gopLenhCungPhan, tachLenhTheoNgc, dsGopCuaLenh, tachLenhGop, savePhanCong, suaPhanCongPhieuXong,
  dsLyDoNgung, taoLyDoNgung, suaLyDoNgung, doiTrangThaiLyDoNgung,
  dsToIn, taoToIn, suaToIn, doiTrangThaiToIn,
  dsLyDoBoSung, taoLyDoBoSung, suaLyDoBoSung, doiTrangThaiLyDoBoSung, luuLyDoBoSungDotVai,
  listCancelableTem, listTemDaIn, datKhoaTem, cancelPrintTem, huyLaiErpTem, listReopenableTem, reopenPrintTem,
  listCloseCandidates, closeProduction,
  listReopenCandidates, reopenProduction, moLaiXacNhanChay, pauseLenhChay, doiChuyen, listLichSuHoanTat,
  listUndoStartCandidates, undoStartProduction,
  traVeKyThuat,
  traVeKeHoachSx, sauChayHoanTat,
  guiGhiInTem, // export để kiểm thực (không có route nào gọi trực tiếp)
  __test: { caInTemHienTai }, // kiểm thực luật lượt ca (ca trước / ca sau) với giờ giả
};

'use strict';

const { withTransaction } = require('../../config/db');
const repo = require('./quality.repository');
const AppError = require('../../utils/AppError');
const erpHuy = require('../../utils/erpHuy');
const sockets = require('../../sockets');
const tracking = require('../workflow/tracking.service');
const planningRepo = require('../planning/planning.repository');
const { caFromParts } = require('../../utils/ca');
// Ghép tiền tố công đoạn vào mã tem (mã ERP 12 số → thay 2 số đầu; mã cũ `TEM…` → nối gạch).
// Dùng để đặt `ma_tem` cho TEM CON nhãn 17 (mig 091).
const { temCode } = require('../../utils/temPrefix');
const { layBarcodeTem17 } = require('../../utils/erpTemBarcode');
const suaDatErp = require('./suaDatErp');
const kiemPhamErp = require('./kiemPhamErp');
const oqcErp = require('./oqcErp');
const { ganThongTinPhanIn, ganCongDoan } = require('../../utils/thongTinLichSu');
const anKcs = require('./anKcsCongDoan');
const truHuyPll = require('./huyKcsTruHuyPll');

const num = (x) => Math.max(0, Number(x) || 0);

async function requireTem(temId, expectStatus) {
  const tem = await repo.getTemBasic(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (tem.trang_thai !== expectStatus) {
    throw new AppError(`Tem không ở trạng thái ${expectStatus}`, { status: 409, errorCode: 'WRONG_STAGE' });
  }
  return tem;
}

// ----- KCS (đầu vào: tem DA_KHO) -----
const prodRepo = require('../production/production.repository');
async function listKcsCandidates({ search, filters }) {
  // Tem hết giờ phơi → tự động sang DA_KHO (chờ KCS) trước khi liệt kê.
  try { await prodRepo.promoteFinishedDrying(); } catch (e) { /* bỏ qua */ }
  const rows = await repo.listKcsCand({ search, filters }); // còn phần chưa kiểm (con_kcs > 0)
  // Đánh dấu tem bị OQC trả về (badge + lọc).
  const rm = await repo.activeReturnsMap('OQC', rows.map((r) => r.tem_id));
  rows.forEach((r) => { r.tra_ve = rm[r.tem_id] || null; r.tra_ve_ly_do = rm[r.tem_id]?.ly_do || null; });
  await attachPrevConfirmer(rows, 'nguoi_in'); // trạm trước của KCS = in tem
  return rows;
}

// EXCEL "DANH SÁCH PHIẾU NHẬT KÝ KIỂM PHẨM CHƯA KIỂM" của màn KCS (10/11/2026, người dùng gửi khuôn tờ ERP — "danh sách
//   hàng tồn"): tem còn phần chưa kiểm theo CÙNG bộ lọc màn KCS, `gomDangPhoi` ⇒ gồm cả tem đang phơi (chưa tới KCS).
//   Mỗi dòng = dòng `TEM_CTX` (+ cờ OQC trả về để FE lọc như màn) + giờ SX từ/đến · tổ in · thợ in · mã ngày ca · GC màu vải
//   (ĐÚNG luật đã gửi ERP SF0 — đọc qua `production.repository.duLieuGhiInTem`, đừng chép luật giờ ca đêm) + màu in · tính
//   chất in · độ in · ngày ca · phiên phơi · IDMES SF0 (`thongTinTonKcs`). Chỉ đọc.
// `ctTu` / `ctDen` ('YYYY-MM-DD', tùy chọn) + `gioTu` / `gioDen` ('HH:MM', tùy chọn): lọc theo MỐC của tem = NGÀY CHỨNG TỪ
//   (ngày CT người in nhập — `NGAY_CT_TEM_SQL`; tem cũ chưa ghi ⇒ ngày in giờ VN) ghép GIỜ IN TEM (giờ VN — ngày CT không có
//   giờ). Khoảng [ctTu gioTu, ctDen gioDen], thiếu giờ ⇒ 00:00 / 23:59. Lọc sau khi gắn thông tin (tồn KCS vài nghìn tem).
async function tonChuaKiemKcs({ search, filters, gomDangPhoi = true, phoi = null, ctTu = null, ctDen = null, gioTu = null, gioDen = null }) {
  try { await prodRepo.promoteFinishedDrying(); } catch (e) { /* bỏ qua */ }
  const rows = await repo.listKcsTon({ search, filters }, phoi || (gomDangPhoi ? 'TAT_CA' : 'DA_KHO'));
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.tem_id);
  const [rm, erp, them] = await Promise.all([
    repo.activeReturnsMap('OQC', ids),
    prodRepo.duLieuGhiInTem(ids.map((temId) => ({ temId }))),
    repo.thongTinTonKcs(ids),
  ]);
  const theoErp = new Map(erp.map((x) => [x.tem_id, x]));
  const theoThem = new Map(them.map((x) => [x.tem_id, x]));
  const ngayCtCua = (id) => { const x = theoThem.get(id) || {}; return x.ngay_ct || x.ngay_in_vn || null; };
  // Mốc 'YYYY-MM-DD HH:MM' — so chuỗi đúng thứ tự thời gian.
  const tu = ctTu ? `${ctTu} ${gioTu || '00:00'}` : null;
  const den = ctDen ? `${ctDen} ${gioDen || '23:59'}` : null;
  const trongKy = (id) => {
    if (!tu && !den) return true;
    const d = ngayCtCua(id);
    if (!d) return false;
    const m = `${d} ${(theoThem.get(id) || {}).gio_in_vn || '00:00'}`;
    return (!tu || m >= tu) && (!den || m <= den);
  };
  return rows.filter((r) => trongKy(r.tem_id)).map((r) => {
    const e = theoErp.get(r.tem_id) || {};
    const x = theoThem.get(r.tem_id) || {};
    return {
      ngay_ct: ngayCtCua(r.tem_id),
      ...r,
      tra_ve: rm[r.tem_id] || null, tra_ve_ly_do: rm[r.tem_id]?.ly_do || null,
      ma_ngay_ca: e.ma_ngay_ca || null, gc_mau_vai: e.gc_mau_vai || null, ma_to: e.ma_to || null,
      tho_in: e.tho_in || null, chuyen_truong: e.chuyen_truong || null,
      tu_gio: e.tu_gio || null, den_gio: e.den_gio || null, // 'YYYY/MM/DD HH:MM:SS' giờ VN
      ngay_ca: x.ngay_ca || null, mau_in: x.mau_in || null, tinh_chat_in: x.tinh_chat_in || null, do_in: x.do_in || null,
      tg_bd_phoi: x.tg_bd_phoi || null, tg_kt_phoi: x.tg_kt_phoi || null, phoi_trang_thai: x.phoi_trang_thai || null,
      so_phut_phoi: x.so_phut_phoi ?? null, id_mes: x.id_mes || null,
      ma_loai_chuyen: r.ma_loai_chuyen || x.ma_loai_chuyen || null, // cột "Khu chuyền" Excel tồn KCS (02/12/2026)
    };
  });
}

// Gắn "người xác nhận trạm trước" vào từng dòng (field `nguoi_truoc`) — query nhẹ theo tem_id.
async function attachPrevConfirmer(rows, key) {
  if (!rows || rows.length === 0) return;
  const pc = await repo.prevConfirmerByTems(rows.map((r) => r.tem_id));
  const map = new Map(pc.map((x) => [x.tem_id, x]));
  // Tem GIA CÔNG không có KCS/Sửa/in tem → người xác nhận trạm trước = người Release 1 (người gửi gia công).
  rows.forEach((r) => {
    const x = map.get(r.tem_id) || {};
    r.nguoi_truoc = x.la_gia_cong ? (x.nguoi_release1 || null) : (x[key] || null);
    r.la_gia_cong = !!x.la_gia_cong; // FE hiện nguồn "Gia công" thay "KCS" cho tem gia công
  });
}

// OQC trả tem về trạm trước THEO NGUỒN của phần chờ OQC (kèm LỖI + lý do bắt buộc) — mig 047:
//   nguồn KCS (tem 15- / tem 17 giao trước) → phần chờ OQC quay lại CHƯA KIỂM (con_kcs) → tem về màn KCS kiểm lại
//     (03/12/2026 — người dùng đổi lại sau 1 ngày đi thẳng Phân loại lỗi; KCS kiểm lại có hư ⇒ Phân loại lại ⇒ Sửa).
//   nguồn SỬA (tem 17-) → phần chờ OQC quay lại CHỜ SỬA  (con_sua) → tem về màn Sửa.
// (Trả nguồn Sửa mà giảm sl_kcs_dat thì sổ cái không đổi ⇒ tem nằm lại OQC — lỗi cũ.)
// HÀNG GIA CÔNG bị OQC đánh không đạt → KHÔNG trả về KCS (gia công không hề qua KCS — tem được seed
// `sl_kcs_dat` chỉ để lọt vào OQC) mà **trả về KẾ HOẠCH**: hủy tem đó ⇒ SL quay lại phần "Còn lại" của
// lệnh, lệnh `HOAN_TAT → GIA_CONG` để hiện lại ở màn Kế hoạch > Gia công với badge "OQC trả về".
// Kế hoạch bấm "Trả lại nhà gia công" (planning.service.traLaiNhaGiaCong) rồi nhận về lại như thường.
async function returnOqcGiaCong(t, lyDo, actorId) {
  await withTransaction(async (client) => {
    await planningRepo.cancelGiaCongTemTx(client, {
      temId: t.tem_id, phieuId: t.phieu_id, lenhId: t.lenh_id, lenhTrangThai: t.lenh_trang_thai,
    }, actorId);
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('lenh_san_xuat', $1, 'OQC_TRA_VE_GIA_CONG', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`.replace(/\s+/g, ' '),
      [String(t.lenh_id), JSON.stringify({
        ma_lenh: t.ma_lenh_san_xuat, ma_tem: t.ma_tem, so_luong: t.so_luong, ly_do: lyDo,
      }), actorId]
    );
  });
  // Cờ sống trên LỆNH (tem đã hủy) → màn Gia công hiện badge + biết đang chờ trả lại nhà gia công.
  await repo.insertQcTraVe({ loai: 'OQC_GIA_CONG', lenhId: t.lenh_id, temId: t.tem_id, lyDo }, actorId);
  sockets.emit('quality:updated', { temId: t.tem_id, stage: 'OQC', next: 'TRA_VE_GIA_CONG' });
  sockets.emit('workflow:updated', { lenhId: t.lenh_id, stage: 'GIA_CONG', giaCong: true });
  sockets.emit('dashboard:refresh', {});
  return {
    tem_id: t.tem_id, nguon: 'GIA_CONG', so_luong: t.so_luong, next: 'TRA_VE_GIA_CONG',
    lenh_id: t.lenh_id, ma_lenh: t.ma_lenh_san_xuat, tem_sua_huy: null,
  };
}

// OQC trả về một TEM CON (nhãn 17, mig 091) ⇒ số lượng quay lại **chờ sửa của TEM GỐC**.
// Đảo đúng 2 bút toán mà `recordSua` đã ghi lúc tách:
//   tem con  `sl_kcs_dat -= qty`  (hết sạch thì HỦY tem con — nó không còn đại diện cho lô nào)
//   tem gốc  `sl_sua_dat -= qty` + `sl_sua_tach -= qty`
// ⇒ `con_sua` của tem gốc TĂNG đúng qty (về màn Sửa), còn `con_oqc_sua` vẫn 0 vì trừ song song
//   cả 2 vế ⇒ không sinh hàng ma ở OQC.
async function returnOqcTemCon(temCon, lyDo, actorId, loiTraVe = null) {
  const gocId = temCon.tem_goc_id;
  const qty = Number(temCon.con_oqc) || 0;
  if (qty <= 0) {
    throw new AppError('Tem sửa (17) không còn phần chờ OQC để trả về', { status: 409, errorCode: 'NO_OQC' });
  }
  await withTransaction(async (client) => {
    await repo.congSlTemCon(client, temCon.id, -qty, actorId);
    await repo.huyTemConNeuRong(client, temCon.id, actorId);
    await repo.addSuaLedger(client, gocId, { dat: -qty, huy: 0 }, actorId);
    await repo.congSuaTach(client, gocId, -qty, actorId);
    await repo.recomputeTemStageMany(client, [temCon.id, gocId], actorId);
  });
  // Badge + lý do phải nằm trên TEM GỐC — đó mới là dòng hiện ở màn Sửa.
  await repo.insertQcTraVe({ loai: 'OQC_SUA', temId: gocId, lyDo, checklistList: loiTraVe }, actorId);
  await tracking.moveByTem(gocId, 'SUA', actorId);
  sockets.emit('quality:updated', { temId: gocId, stage: 'OQC', next: 'TRA_VE_SUA' });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: gocId, tem_con_id: temCon.id, nguon: 'SUA', so_luong: qty, next: 'TRA_VE_SUA' };
}

// OQC trả về TEM 17 CỦA LƯỢT KCS MỘT PHẦN (mig 122) ⇒ tem 17 bị hủy, số lượng quay lại CHƯA KIỂM của TEM GỐC (màn KCS — 03/12/2026,
//   như trước 02/12). Đảo các bút toán tách (`sl_kcs_tach`/`sl_sua_tach`) + trừ `sl_kcs_dat` của gốc + trừ phần đạt khỏi CHÍNH lượt
//   KCS đã sinh ra tem 17 (`dieuChinhKcsSauTraVe` `chiLuotId`; lượt về 0 ⇒ tự hủy, lượt KCS kiểm lại dùng lại IDMES của nó).
async function returnOqcTemConKcs(temCon, lyDo, actorId, loiTraVe = null) {
  const gocId = temCon.tem_goc_id;
  const qty = Number(temCon.con_oqc) || 0;
  if (qty <= 0) {
    throw new AppError('Tem 17 không còn phần chờ OQC để trả về', { status: 409, errorCode: 'NO_OQC' });
  }
  let dieuChinh = [];
  await withTransaction(async (client) => {
    const moi = await repo.getTemLedger(temCon.id, { client, khoa: true });
    if ((Number(moi.con_oqc) || 0) !== qty) {
      throw new AppError(`Tem ${temCon.ma_tem} vừa được người khác xác nhận OQC — tải lại danh sách rồi nhập lại`,
        { status: 409, errorCode: 'DA_DOI' });
    }
    const goc = await repo.getTemLedger(gocId, { client, khoa: true });
    await repo.congSlTemCon(client, temCon.id, -qty, actorId);
    await repo.huyTemConNeuRong(client, temCon.id, actorId);
    await repo.reduceKcsDat(client, gocId, qty, actorId);
    await repo.congKcsTach(client, gocId, -qty, actorId);
    dieuChinh = await repo.dieuChinhKcsSauTraVe(client, gocId,
      { dat: qty, maTem: goc.ma_tem, lyDo, chiLuotId: temCon.kcs_tach_id }, actorId);
    await repo.recomputeTemStageMany(client, [temCon.id, gocId], actorId);
  });
  // Lượt còn hiệu lực nhưng đổi số ⇒ gửi lại Sh6 cùng IDMES; lượt tự hủy ⇒ lượt KCS kiểm lại dùng lại IDMES của nó.
  for (const k of dieuChinh) {
    if (!k.da_huy) kiemPhamErp.guiLaiSauDieuChinhNgam(k, gocId, actorId);
  }
  // Tem 17 vừa bị HỦY ⇒ báo ERP hủy phiếu SK6 đã gửi lúc in tem 17 (08/11/2026; chưa gửi thì không gọi gì).
  if (temCon.kcs_tach_id) erpHuy.baoHuyNgam('SUA', temCon.kcs_tach_id, { lyDo, actorId, maHien: temCon.ma_tem });
  // Badge + lỗi + lý do nằm trên TEM GỐC — dòng hiện ở màn KCS (khối "OQC trả về" trên đầu).
  await repo.insertQcTraVe({ loai: 'OQC', temId: gocId, lyDo, checklistList: loiTraVe }, actorId);
  await tracking.moveByTem(gocId, 'KIEM', actorId);
  sockets.emit('quality:updated', { temId: gocId, stage: 'OQC', next: 'TRA_VE_KCS' });
  sockets.emit('dashboard:refresh', {});
  return {
    tem_id: gocId, tem_con_id: temCon.id, nguon: 'KCS', so_luong: qty, next: 'TRA_VE_KCS', tem_sua_huy: null,
    kcs_dieu_chinh: dieuChinh.map((k) => ({ id: k.id, da_huy: k.da_huy, tra_dat: k.tra_dat })),
  };
}

// LỖI OQC KHI TRẢ VỀ (03/12/2026, người dùng: "khi OQC trả về KCS … có thông báo OQC trả về do lỗi gì"): BẮT BUỘC chọn ≥ 1 lỗi ĐANG
//   DÙNG của Danh mục lỗi (cùng danh mục ô "Lỗi cho giao", `GET /quality/oqc/loai-loi`) khi trả về KCS / Sửa. Lưu thành CHUỖI ở
//   `qc_tra_ve.checklist_list` ("Tên lỗi (mã); …" — cột TEXT sẵn có, loại OQC chưa dùng) ⇒ badge / khối "OQC trả về" ở KCS · Sửa ·
//   Phân loại lỗi hiện lỗi cạnh lý do. Không migration. Trả về gia công (về Kế hoạch) không hỏi lỗi.
async function dsLoiTraVeOqc(loaiLoiIds) {
  const ids = [...new Set((Array.isArray(loaiLoiIds) ? loaiLoiIds : [])
    .map((x) => String(x == null ? '' : x).trim()).filter(Boolean))];
  if (!ids.length) throw new AppError('Chọn lỗi OQC trả về (Danh mục lỗi)', { status: 422, errorCode: 'NO_LOI_TRA_VE' });
  if (ids.length > TOI_DA_LOI_CHO_GIAO) {
    throw new AppError(`Chọn tối đa ${TOI_DA_LOI_CHO_GIAO} lỗi`, { status: 422, errorCode: 'QUA_NHIEU_LOI' });
  }
  const ds = await repo.getLoaiLoiDangDungNhieu(ids);
  if (ds.length !== ids.length) {
    throw new AppError('Lỗi trả về không có trong Danh mục lỗi (hoặc đã tắt) — chọn lại', { status: 422, errorCode: 'LOI_KHONG_HOP_LE' });
  }
  return ds;
}
// Chuỗi lỗi "Tên (mã); …" lưu ở `qc_tra_ve.checklist_list` — `slTheoId` (Map id → SL) có ⇒ thêm " ×SL" sau từng lỗi.
const chuoiLoiTraVe = (ds, slTheoId = null) => ds.map((l) => `${l.ma_loi ? `${l.ten_loi} (${l.ma_loi})` : l.ten_loi}`
  + `${slTheoId && slTheoId.has(String(l.id)) ? ` ×${slTheoId.get(String(l.id))}` : ''}`).join('; ');
async function loiTraVeOqc(body) {
  return chuoiLoiTraVe(await dsLoiTraVeOqc(body.loaiLoiIds));
}

async function returnOqcToKcs(temId, body, actorId) {
  const nguon = body.nguon === 'SUA' ? 'SUA' : 'KCS';
  const tram = nguon === 'SUA' ? 'Sửa' : 'KCS';
  const lyDo = (body.lyDo || '').trim();

  // Tem GIA CÔNG rẽ nhánh riêng — kiểm TRƯỚC vì thông báo lý do khác trạm đích.
  const gc = await planningRepo.getGiaCongTem(temId);
  if (gc && gc.ma_loai_chuyen === 'GIA_CONG') {
    if (!lyDo) throw new AppError('Nhập lý do trả hàng gia công về Kế hoạch', { status: 422, errorCode: 'NO_LY_DO' });
    if (gc.trang_thai === 'HUY') throw new AppError('Tem đã bị hủy', { status: 409, errorCode: 'DA_HUY' });
    // Cùng điều kiện với `listGiaCongTemCancelable`: OQC đã ĐẠT thì SL đã sang Giao — hủy tem lúc này
    // sẽ làm sổ cái âm (`con_oqc = sl_kcs_dat − sl_oqc_dat`).
    if (Number(gc.sl_oqc_dat) > 0 || Number(gc.sl_da_giao) > 0) {
      throw new AppError('Tem đã qua OQC đạt hoặc đã giao — không trả về được', { status: 409, errorCode: 'DA_XU_LY' });
    }
    return returnOqcGiaCong(gc, lyDo, actorId);
  }

  if (!lyDo) throw new AppError(`Nhập lý do trả về ${tram}`, { status: 422, errorCode: 'NO_LY_DO' });
  const loiTraVe = await loiTraVeOqc(body);
  const tem = await repo.getTemLedger(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });

  // ⚠⚠⚠ TEM CON (nhãn 17 — hàng sửa đạt, mig 091) rẽ nhánh RIÊNG, bỏ qua `nguon` FE gửi lên.
  //   Tem con mang số lượng ở `sl_kcs_dat` nên màn OQC hiện nó là nguồn "KCS"; đi theo nhánh KCS
  //   thường thì `reduceKcsDat` sẽ trừ số lượng mà **KHÔNG trả nó về đâu cả** — `con_kcs` của tem con
  //   bị kẹp 0 (`conKcsSql`) nên hàng BIẾN MẤT KHỎI SỔ CÁI, không ai thấy để xử lý.
  //   Đúng nghĩa nghiệp vụ: hàng đã sửa mà OQC đánh rớt thì phải quay lại **CHỜ SỬA của tem GỐC**.
  //   Tem 17 của KCS một phần (mig 122) chưa từng qua Sửa ⇒ về CHƯA KIỂM của tem gốc (màn KCS).
  if (tem.tem_goc_id) {
    return tem.kcs_tach_id
      ? returnOqcTemConKcs(tem, lyDo, actorId, loiTraVe)
      : returnOqcTemCon(tem, lyDo, actorId, loiTraVe);
  }

  // Phần chờ OQC tách theo nguồn (mig 047 bắt buộc ⇒ 2 sub-counter luôn có giá trị).
  const con = Number(nguon === 'SUA' ? tem.con_oqc_sua : tem.con_oqc_kcs) || 0;
  if (con <= 0) {
    const nhan = nguon === 'SUA' ? 'đã sửa (tem 17-)' : 'đạt từ KCS (tem 15-)';
    throw new AppError(`Tem không còn phần chờ OQC nguồn ${nhan} để trả về`, { status: 409, errorCode: 'NO_OQC' });
  }

  // ⚠⚠ NGUỒN KCS ⇒ VỀ KCS KIỂM LẠI (03/12/2026, người dùng: "OQC trả về thì tem đó quay lại màn KCS, có thông báo OQC trả về do
  //   lỗi gì. KCS tích lại, phân lỗi lại, nếu có sửa thì qua sửa. Dữ liệu ở KCS / phân lỗi / sửa lấy của lần 2, còn OQC đánh dấu tem
  //   này có trả về" — bỏ luồng 02/12 "trả thẳng Phân loại lỗi"):
  //   · sổ cái: phần đạt đang chờ OQC quay lại CHƯA KIỂM (`reduceKcsDat` ⇒ `con_kcs` += n) ⇒ tem lên khối "OQC trả về" ở màn KCS
  //     (cờ `qc_tra_ve` 'OQC' + lỗi ở `checklist_list`).
  //   · "LẤY SỐ LẦN 2": phần đó được TRỪ khỏi chính lượt KCS đã ghi nó (`dieuChinhKcsSauTraVe`: đạt + kiểm −= x; lượt về 0 ⇒ tự hủy
  //     `HUY_XAC_NHAN` nguon OQC_TRA_VE_KCS) ⇒ lịch sử / báo cáo kiểm hàng / ERP chỉ còn số của lượt KCS kiểm lại, không đúp. Lượt KCS
  //     kiểm lại dùng lại IDMES của lượt đã tự hủy (`idMesKcsDaHuy`) ⇒ ERP thay phiếu; lượt còn sống đổi số ⇒ gửi lại Sh6 cùng IDMES.
  //   · KCS kiểm lại có HƯ ⇒ `recordKcs` chép cờ sang 'OQC_PLL' ⇒ Phân loại lỗi phân loại LẠI (sửa phiếu cũ, Σ = toàn bộ hư) ⇒ Sửa.
  //   · Phân loại / nhận sửa / sửa cũ của tem GIỮ NGUYÊN (KHÔNG tự hủy tem sửa như luồng về KCS trước 02/12).
  //   Chạy CÙNG transaction để sổ cái không áp dụng nửa vời. Trả về nguồn SỬA ⇒ về Sửa như cũ.
  let kcsDieuChinh = [];
  await withTransaction(async (client) => {
    if (nguon === 'SUA') {
      await repo.reduceSuaDat(client, temId, con, actorId); // chờ OQC → về chờ sửa
    } else {
      const moi = await repo.getTemLedger(temId, { client, khoa: true });
      if ((Number(moi.con_oqc_kcs) || 0) !== con) {
        throw new AppError(`Tem ${tem.ma_tem} vừa được người khác xác nhận OQC — tải lại danh sách rồi nhập lại`,
          { status: 409, errorCode: 'DA_DOI' });
      }
      await repo.reduceKcsDat(client, temId, con, actorId); // chờ OQC → chưa kiểm (màn KCS)
      kcsDieuChinh = await repo.dieuChinhKcsSauTraVe(client, temId, { dat: con, maTem: tem.ma_tem, lyDo }, actorId);
    }
    await repo.recomputeTemStageMany(client, [temId], actorId);
  });
  // Lượt KCS cũ còn hiệu lực nhưng ĐÃ ĐỔI SỐ ⇒ gửi lại ERP Sh6 số mới với CHÍNH IDMES cũ (proc xóa phiếu cùng Soctcu rồi tạo lại).
  //   Lượt đã tự hủy ⇒ lượt KCS kiểm lại của tem dùng lại IDMES của nó. Chạy ngầm, không chặn thao tác.
  for (const k of kcsDieuChinh) {
    if (!k.da_huy) kiemPhamErp.guiLaiSauDieuChinhNgam(k, temId, actorId);
  }
  // loai 'OQC_SUA' → badge/lý do ở màn Sửa; 'OQC' → khối "OQC trả về" ở màn KCS.
  await repo.insertQcTraVe({ loai: nguon === 'SUA' ? 'OQC_SUA' : 'OQC', temId, lyDo, checklistList: loiTraVe }, actorId);
  await tracking.moveByTem(temId, nguon === 'SUA' ? 'SUA' : 'KIEM', actorId);

  const next = nguon === 'SUA' ? 'TRA_VE_SUA' : 'TRA_VE_KCS';
  sockets.emit('quality:updated', { temId, stage: 'OQC', next });
  sockets.emit('dashboard:refresh', {});
  return {
    tem_id: temId, nguon, so_luong: con, next, tem_sua_huy: null,
    kcs_dieu_chinh: kcsDieuChinh.map((k) => ({ id: k.id, da_huy: k.da_huy, tra_dat: k.tra_dat })),
  };
}

// Lịch sử QC trả về theo loại + ngày (cho trang toggle 3 loại).
// Tab OQC gộp các đích trả về: 'OQC' (→ KCS) · 'OQC_SUA' (→ Sửa). 'OQC_PLL' KHÔNG vào (03/12/2026): nó là cờ "phân loại lại" chép từ
//   chính lần trả về 'OQC' khi KCS kiểm lại ra hư — đưa vào là 1 lần trả về hiện 2 dòng. (Cờ 'OQC_PLL' của 02–03/12 được script
//   `traVePllVeKcs` chép lại thành 'OQC'.)
async function qcTraVeHistory(loai, date) {
  const L = ['READY', 'TEST_RUN', 'OQC'].includes(loai) ? loai : 'READY';
  return repo.listQcTraVe(L === 'OQC' ? ['OQC', 'OQC_SUA', 'OQC_GHI_NHAN'] : [L], date);
}

// GHI NHẬN TRẢ VỀ (03/12/2026, người dùng: "ở OQC cho ghi nhận lại những lần trả về, nhập trả về là lỗi gì"): hàng đã bị OQC trả về
//   và KCS đã kiểm lại NGOÀI XƯỞNG trước khi hệ thống được tích ⇒ OQC chỉ GHI LẠI lần trả về (lỗi bắt buộc + số lần + lý do), tem
//   KHÔNG bị đẩy về KCS. Đọc body: `ghiNhanTraVe` (true) · `loaiLoiTraVeIds` · `soLanTraVe` (1–10) · `lyDoTraVe` · `slLoiTraVe` +
//   `slKiemTraVe` (06/12/2026 — số nguyên ≥ 0, không bắt buộc, SL lỗi ≤ SL kiểm). Trả null khi không ghi.
const TOI_DA_LAN_GHI_NHAN = 10;
// ⚠ SL TỪNG LỖI (10/12/2026, người dùng: "với lỗi ghi nhận trả về, tách số lượng theo từng mã lỗi"): `slLoiTraVeTheoLoi` =
//   [{ id, sl }] (chỉ lỗi đã chọn, ô trống không gửi) ⇒ SL lỗi = TỔNG các lỗi (bỏ `slLoiTraVe`); chuỗi lỗi mang " ×SL", vết
//   `GHI_NHAN_TRA_VE` thêm `ds_loi` [{ loai_loi_id, ma_loi, ten_loi, sl_loi? }]. Không bắt buộc (như SL lỗi chung trước đó).
async function docGhiNhanTraVe(body) {
  if (!body || !body.ghiNhanTraVe) return null;
  const dsLoi = await dsLoiTraVeOqc(body.loaiLoiTraVeIds);
  const slTheoId = docSlTungLoi(body.slLoiTraVeTheoLoi, dsLoi.map((l) => String(l.id)), 'SL từng lỗi trả về', 'SL_TRA_VE_SAI');
  const loi = chuoiLoiTraVe(dsLoi, slTheoId);
  const soLan = body.soLanTraVe == null || body.soLanTraVe === '' ? 1 : Number(body.soLanTraVe);
  if (!Number.isInteger(soLan) || soLan < 1 || soLan > TOI_DA_LAN_GHI_NHAN) {
    throw new AppError(`Số lần trả về phải từ 1 đến ${TOI_DA_LAN_GHI_NHAN}`, { status: 422, errorCode: 'SO_LAN_TRA_VE' });
  }
  const so = (v, ten) => {
    if (v == null || String(v).trim() === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 10000000) throw new AppError(`${ten} phải là số nguyên ≥ 0`, { status: 422, errorCode: 'SL_TRA_VE_SAI' });
    return n;
  };
  const slLoi = slTheoId.size ? [...slTheoId.values()].reduce((s, n) => s + n, 0) : so(body.slLoiTraVe, 'SL lỗi');
  const slKiem = so(body.slKiemTraVe, 'SL kiểm');
  if (slLoi != null && slKiem != null && slLoi > slKiem) {
    throw new AppError(`SL lỗi (${slLoi}) không được lớn hơn SL kiểm (${slKiem})`, { status: 422, errorCode: 'SL_LOI_VUOT_KIEM' });
  }
  const lyDo = String(body.lyDoTraVe || '').trim().slice(0, 500) || 'Ghi nhận trả về (đã kiểm lại ngoài xưởng)';
  const dsLoiLuu = dsLoi.map((l) => ({
    loai_loi_id: String(l.id), ma_loi: l.ma_loi, ten_loi: l.ten_loi,
    ...(slTheoId.has(String(l.id)) ? { sl_loi: slTheoId.get(String(l.id)) } : {}),
  }));
  return { loi, soLan, lyDo, slLoi, slKiem, dsLoi: dsLoiLuu };
}

// Ghi nhận trả về cho 1 lượt OQC ĐÃ xác nhận (sidebar "Đã hoàn thành") — giờ = giờ lượt − 1 ms ⇒ dấu "Có trả về" của lượt.
async function ghiNhanTraVeLuotOqc(oqcId, body, actorId) {
  if (!/^[0-9a-fA-F-]{36}$/.test(String(oqcId || ''))) throw new AppError('Lượt OQC không hợp lệ', { status: 400, errorCode: 'BAD_ID' });
  const l = await repo.luotOqcGhiNhan(oqcId);
  if (!l) throw new AppError('Lượt OQC không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (l.da_huy) throw new AppError('Lượt OQC này đã bị hủy xác nhận', { status: 409, errorCode: 'DA_HUY' });
  const g = await docGhiNhanTraVe({ ...body, ghiNhanTraVe: true });
  const ids = await withTransaction((client) => repo.ghiNhanTraVeOqc(client,
    { oqcId, gocId: l.goc_id, soLan: g.soLan, loi: g.loi, lyDo: g.lyDo, slLoi: g.slLoi, slKiem: g.slKiem, dsLoi: g.dsLoi, truocLuc: l.created_date }, actorId));
  sockets.emit('quality:updated', { temId: l.tem_id, stage: 'OQC', action: 'GHI_NHAN_TRA_VE' });
  return { oqc_id: oqcId, ma_tem: l.ma_tem, so_lan: ids.length, loi: g.loi };
}

// Danh sách trả về theo loại (modal "Danh sách trả về" ở từng màn). Chỉ nhận loại đã khai ở RETURN_COL
// (whitelist) — loại lạ bị bỏ, không nội suy chuỗi client vào SQL.
const LOAI_TRA_VE_HOP_LE = ['READY', 'RELEASE1', 'TEST_RUN_KT', 'TEST_RUN', 'TEST_RUN_KH', 'OQC', 'OQC_SUA', 'OQC_PLL', 'OQC_GIA_CONG', 'TRA_VE_GN'];
async function traVeDanhSach({ loai, tuNgay, denNgay }) {
  const loais = String(loai || '').split(',').map((x) => x.trim().toUpperCase())
    .filter((x) => LOAI_TRA_VE_HOP_LE.includes(x));
  if (!loais.length) throw new AppError('Thiếu loại trả về hợp lệ', { status: 422, errorCode: 'NO_LOAI' });
  const ngay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
  return repo.listTraVeChiTiet({ loais, tuNgay: ngay(tuNgay), denNgay: ngay(denNgay) });
}

// Người kiểm của 1 lượt KCS: tên bắt buộc (≤ NGUOI_KIEM_TOI_DA ký tự), tài khoản tùy chọn (chỉ nhận uuid). Dùng chung cho
//   xác nhận KCS (`recordKcs`) và modal In tem ở sidebar Đã hoàn thành (`luuNguoiKiemKcs`).
function chuanNguoiKiem(ten, id, loiThieu = 'Nhập người kiểm trước khi xác nhận KCS') {
  const nguoiKiem = String(ten || '').trim().replace(/\s+/g, ' ');
  if (!nguoiKiem) throw new AppError(loiThieu, { status: 422, errorCode: 'NO_NGUOI_KIEM' });
  if (nguoiKiem.length > NGUOI_KIEM_TOI_DA) {
    throw new AppError(`Tên người kiểm dài quá ${NGUOI_KIEM_TOI_DA} ký tự`, { status: 422, errorCode: 'NGUOI_KIEM_QUA_DAI' });
  }
  return { nguoiKiem, nguoiKiemId: UUID_RE.test(String(id || '')) ? id : null };
}

async function recordKcs(temId, body, actorId) {
  const tem = await repo.getTemLedger(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (['IN', 'DANG_PHOI'].includes(tem.trang_thai)) throw new AppError('Tem chưa khô', { status: 409, errorCode: 'WRONG_STAGE' });
  const conKcs = Number(tem.con_kcs) || 0;
  // HÀNG ĐỢI TÍCH TEM (19/11/2026, `hangdoi/hangDoi.js`): mục mang số còn kiểm LÚC XẾP — tem đã đổi số (người khác vừa KCS / máy chủ
  //   tắt ngang sau khi ghi lượt) ⇒ KHÔNG ghi lượt thứ 2. Kiểm lại trong transaction có khóa bên dưới (so với `conKcs`).
  // 30/11/2026: bảng Tích tem KCS cũng gửi số còn kiểm LÚC QUÉT (mạng chập chờn, lượt trước đã lưu mà mất phản hồi ⇒ bấm lại
  //   không ghi đôi) ⇒ câu báo không nói riêng "hàng đợi".
  if (body.conKcsMongDoi != null && Number(body.conKcsMongDoi) !== conKcs) {
    throw new AppError(`Tem ${tem.ma_tem} đã đổi số từ lúc quét / xếp hàng đợi (còn kiểm ${body.conKcsMongDoi} → ${conKcs}) — có thể đã được xác nhận, kiểm lại tem này`,
      { status: 409, errorCode: 'DA_DOI_HANG_DOI' });
  }
  if (conKcs <= 0) throw new AppError('Tem không còn phần chờ KCS', { status: 409, errorCode: 'DONE' });

  // ⚠⚠ NGƯỜI KIỂM BẮT BUỘC (09/11/2026, người dùng: "thêm cột người kiểm ở các chỗ xác nhận KCS, gửi dữ liệu Sh6 phải là
  //   tên người này"): lưu TÊN (người chưa có tài khoản vẫn gõ được) + tài khoản nếu chọn từ danh sách — cùng nơi nhớ
  //   `NGUOI_KIEM_KCS` của modal In tem (03/11/2026) ⇒ sidebar Đã hoàn thành + tem in ra có sẵn tên. Sh6 lấy người này làm
  //   `dsthoin` (`kiemPhamErp`).
  const nguoiKiem = chuanNguoiKiem(body.nguoiKiem, body.nguoiKiemId);
  const dat = num(body.soLuongDat);                          // đạt → chờ OQC
  const hu = num(body.soLuongHu);                            // hư (khuyết tật) → TOÀN BỘ vào chờ sửa
  // MẪU (29/10/2026, người dùng: "số lượng mẫu vẫn tính vào tổng — 616 = đạt 615 + mẫu 1 là ok"): mẫu lấy ra khỏi lô ⇒
  //   TÍNH vào vế cân đối và TRỪ khỏi tổng cần kiểm của tem: sổ cái `tem.sl_chenh_lech` cộng `dư − thiếu − mẫu`. Cột
  //   `kcs.so_luong_chenh_lech` của LƯỢT vẫn chỉ là dư − thiếu (hành trình / lịch sử / ERP thiếu đọc như cũ) — Hủy xác
  //   nhận KCS cộng trả mẫu (`mauTruTong`). KHÔNG vào SL kiểm / đạt / hư, không gửi ERP. Không migration.
  const mau = num(body.soLuongMau);
  const thieu = num(body.soLuongThieu);
  const du = num(body.soLuongDu);
  const chenh = du - thieu;                                  // dư(+)/thiếu(−) → đổi TỔNG CẦN KIỂM = so_luong + Σchênh

  // ⚠⚠ ĐÃ BỎ 2 Ô "QUYẾT ĐỊNH SỬA" + "SỐ LƯỢNG HỦY" (chốt 04/09/2026): KCS chỉ chốt ĐẠT/HƯ, chia
  //   sửa–hủy theo từng loại lỗi làm ở trang *Sản xuất › Phân loại lỗi* (mig 075 — số ở đó là CHÍNH
  //   THỨC, ghi ĐÈ `sl_kcs_sua`/`sl_kcs_huy`). ⇒ ở đây TOÀN BỘ hư vào `sl_kcs_sua` (chờ sửa), đúng
  //   hành vi cũ khi "Quyết định sửa" mặc định = hư. Bất biến của mig 075 vẫn giữ: Σ(sửa+hủy) = SL hư.
  // ⚠ VẪN NHẬN `soLuongSua`/`soLuongHuy` nếu ai đó gọi API trực tiếp (tương thích ngược) — nhưng FE
  //   không gửi nữa, và chúng KHÔNG tham gia công thức cân đối bên dưới.
  const quyetDinhSua = body.soLuongSua === undefined ? hu : Math.min(num(body.soLuongSua), hu);
  const huyTrucTiep = num(body.soLuongHuy);
  const huyTaiKcs = (hu - quyetDinhSua) + huyTrucTiep;       // phần hư không sửa + hủy trực tiếp → loại

  // SL kiểm được lần này = đạt + hư + hủy (mẫu không vào SL kiểm, nhưng vào TỔNG cân đối `tong`).
  const kiem = dat + hu + huyTrucTiep;
  if (kiem <= 0) throw new AppError('Nhập số lượng kiểm (đạt/hư)', { status: 422, errorCode: 'EMPTY' });
  const tong = kiem + mau;
  const conSauChenh = conKcs + chenh; // dư làm tăng, thiếu làm giảm phần còn được kiểm
  const chenhSoCai = chenh - mau;     // ghi SỔ CÁI tem: mẫu lấy ra khỏi lô (lượt giữ `chenh`)

  // ⚠⚠ CÂN ĐỐI BẮT BUỘC: **SL cần kiểm + dư − thiếu = đạt + hư** — lệch dù 1 pcs là KHÔNG lưu.
  //   Trước đây chỉ chặn "vượt SL còn lại", nhập THIẾU thì lặng lẽ coi là "kiểm lần sau" nên số đạt/hư
  //   sai mà không ai biết (vd tem 50, nhập đạt 45 + hư 3 = 48 vẫn lưu, mất dấu 2 pcs).
  //   Ví dụ người dùng đưa: kiểm 50 · đạt 45 · hư 6 ⇒ +1 (chặn) · hư 3 ⇒ −2 (chặn).
  // ⚠⚠ KIỂM TRƯỚC MỘT PHẦN (27/10/2026, người dùng: "kiểm trước khoảng 1 nửa số lượng, nếu còn số lượng thì vẫn còn ở
  //   trang này" — rồi cùng ngày: "khỏi cần tích ô một phần, số lượng nhỏ hơn là biết 1 phần rồi"): KHÔNG nhập thiếu/dư
  //   và đạt + hư < SL cần kiểm ⇒ TỰ coi là lượt một phần — phần còn lại giữ `con_kcs` > 0 ⇒ tem ở lại màn KCS (sổ cái →
  //   `DA_KHO`), phần đạt lên OQC ngay. Có nhập thiếu/dư = lượt CHỐT ⇒ vẫn cân đối tuyệt đối như trên. Vượt cần kiểm mà
  //   không nhập dư ⇒ vẫn chặn. (Chốt 04/09 "nhập thiếu là chặn" nay chỉ còn ở lượt có thiếu/dư — người dùng chấp nhận.)
  const motPhan = !thieu && !du && tong < conKcs;
  // Tem gốc đang có phần GIAO TRƯỚC (tem 17 tách từ lượt KCS một phần) còn hiệu lực — xem ⚠⚠ "LƯỢT CHỐT SAU GIAO TRƯỚC".
  const daGiaoTruoc = (Number(tem.sl_kcs_tach) || 0) > 0;
  if (!motPhan && tong !== conSauChenh) {
    const lech = tong - conSauChenh;
    throw new AppError(
      `Chênh lệch ${lech > 0 ? '+' : ''}${lech} — phải bằng 0 mới lưu được. `
      + `Cần kiểm ${conKcs}${du ? ` + dư ${du}` : ''}${thieu ? ` − thiếu ${thieu}` : ''} = ${conSauChenh}, `
      + `đã nhập đạt ${dat} + hư ${hu}${huyTrucTiep ? ` + hủy ${huyTrucTiep}` : ''}${mau ? ` + mẫu ${mau}` : ''} = ${tong}`,
      { status: 422, errorCode: 'LECH_CAN_DOI' }
    );
  }

  const data = {
    soLuongKiem: kiem, soLuongMau: mau, soLuongDat: dat, soLuongLoi: hu,
    soLuongHuy: huyTaiKcs, soLuongChenhLech: chenh,
    ketQua: (hu > 0 || huyTrucTiep > 0) ? 'CO_LOI' : 'DAT',
    ghiChu: motPhan ? [`[Kiểm một phần ${tong}/${conKcs}]`, body.ghiChu].filter(Boolean).join(' ')
      : (dat > 0 && daGiaoTruoc ? ['[Chốt sau giao trước]', body.ghiChu].filter(Boolean).join(' ') : body.ghiChu),
  };

  // ⚠⚠ KCS MỘT PHẦN ⇒ PHẦN ĐẠT THÀNH TEM 17 RIÊNG (mig 122, người dùng chốt 03/11/2026: "KCS kiểm trước khoảng 1 nửa số
  //   lượng để giao gấp trước thì tem đó qua OQC thành tem 17").
  // ⚠⚠ LƯỢT CHỐT SAU GIAO TRƯỚC CŨNG RA TEM 17 RIÊNG (18/11/2026, người dùng: "lượt chốt cũng là tem 17 riêng luôn"):
  //   tem gốc đang có phần đã tách tem 17 còn hiệu lực (`sl_kcs_tach` > 0 — hủy xác nhận / OQC trả về tem 17 đều trừ lại)
  //   ⇒ mọi lượt KCS sau đó (kể cả lượt kiểm hết phần còn lại) tách phần đạt sang 1 tem 17 MỚI. Trước đây lượt chốt đi bằng
  //   tem 15 ⇒ xưởng cầm 2 nhãn giao của cùng lô, 1 nhãn 17 + 1 nhãn 15. Tem chưa từng giao trước ⇒ vẫn tem 15 như cũ.
  //   ERP y hệt lượt một phần: 1 phiếu Sh6 lúc xác nhận — `BarcodeIn` tem 15 + `Barcode17` tem 17, KHÔNG SK6 (`kiemPhamErp`).
  //   Xin mã TRƯỚC transaction (luật `layBarcodeTem*`, như `recordSua`). `null` = API xin mã 17 đang TẮT hoặc chưa chạy
  //   mig ⇒ giữ hành vi cũ: phần đạt đi bằng tem 15. ERP lỗi ⇒ `layBarcodeTem17` ném lỗi, KHÔNG lưu lượt kiểm — người dùng
  //   bấm lại (nếu lưu xong đi bằng tem 15 thì nhãn giấy sai mà không ai biết).
  //   `daGiaoTruoc` (khai ở trên, cạnh `motPhan`) đọc ngoài transaction nhưng an toàn: mọi thao tác làm `sl_kcs_tach` đổi
  //   đều đổi luôn `con_kcs` ⇒ bị chặn `DA_DOI` ở bước đọc lại có khóa bên dưới.
  const tachTem17 = dat > 0 && (motPhan || daGiaoTruoc);
  const maTem17 = tachTem17 && await repo.coKcsTach() ? await layBarcodeTem17(actorId) : null;
  // Tem đang có cờ "OQC trả về KCS" (03/12/2026) — đọc TRƯỚC khi ghi lượt (xử lý cờ ở cuối hàm).
  const coOqcTraVe = (await repo.activeReturnsMap('OQC', [temId]))[temId] || null;

  let kcsId = null;
  let temConId = null;
  await withTransaction(async (client) => {
    // ⚠ Khóa tem + đọc lại (21/10/2026): kiểm ở trên chạy NGOÀI transaction ⇒ 2 người lưu cùng lúc cùng thấy
    //   "còn 500" và cùng cộng 500 (tem 500 thành 1.000 đạt). Số đổi giữa chừng ⇒ người sau phải tải lại.
    const moi = await repo.getTemLedger(temId, { client, khoa: true });
    if ((Number(moi.con_kcs) || 0) !== conKcs) {
      throw new AppError(`Tem ${tem.ma_tem} vừa được người khác xác nhận KCS — tải lại danh sách rồi nhập lại`,
        { status: 409, errorCode: 'DA_DOI' });
    }
    kcsId = await repo.insertKcs(client, temId, data, actorId);
    await repo.luuNguoiKiemKcs([{ kcsId, ...nguoiKiem }], actorId, client);
    // Cộng dồn sổ cái: đạt → chờ OQC; quyết định sửa → chờ sửa; (hư không sửa + hủy) → loại; chênh lệch → tổng cần kiểm.
    await repo.addKcsLedger(client, temId, { dat, sua: quyetDinhSua, huy: huyTaiKcs, chenh: chenhSoCai }, actorId);
    if (maTem17) {
      temConId = await repo.taoTemConKcs(client, {
        temGocId: temId, phieuId: tem.phieu_san_xuat_id, maTem: maTem17, soLuong: dat, kcsId,
      }, actorId);
      await repo.congKcsTach(client, temId, dat, actorId);
    }
    await repo.recomputeTemStageMany(client, [temId, temConId].filter(Boolean), actorId);
    // Phần in 2 công đoạn (06/12/2026): KCS tem công đoạn này ⇒ ẩn khỏi KCS tem công đoạn kia CÙNG ĐỢT (`anKcsCongDoan`).
    await anKcs.anSauKcsTx(client, temId, { kcsId, nguon: 'KCS', actorId });
  });
  await tracking.moveByTem(temId, 'KIEM', actorId);
  const conLai = conSauChenh - tong; // = 0 khi cân đối; > 0 ở lượt "kiểm một phần" (27/10/2026)
  // ⚠ OQC TRẢ VỀ ⇒ KCS KIỂM LẠI (03/12/2026, người dùng: "KCS tích lại, phân lỗi lại, nếu có sửa thì qua sửa"):
  //   · lượt kiểm lại có HƯ ⇒ CHÉP cờ sang 'OQC_PLL' (giữ lý do · lỗi · người trả về) ⇒ Phân loại lỗi hiện tem ở khối "OQC trả về"
  //     và bắt phân loại LẠI (tem đã có phiếu vẫn là "chưa phân loại"; phần hư mới chưa vào Chờ nhận sửa — `utils/choSua.js`).
  //   · cờ 'OQC' chỉ TẮT khi KCS đã kiểm HẾT phần còn lại (lượt một phần ⇒ tem vẫn ở khối "OQC trả về" của màn KCS).
  if (coOqcTraVe) {
    if (hu > 0) await repo.chepCoTraVe(temId, 'OQC', 'OQC_PLL');
    if (conLai <= 0) await repo.resolveReturns('OQC', temId);
  }
  sockets.emit('quality:updated', { temId, stage: 'KCS' });
  sockets.emit('dashboard:refresh', {});
  // Đẩy kết quả kiểm sang ERP (/gui-erp-kiem-pham) — NGẦM, không bao giờ chặn việc xác nhận KCS.
  // Lượt đã tách tem 17 (giao trước) ⇒ Sh6 mang thêm `Barcode17` = tem 17 (`BarcodeIn` vẫn tem 15), không SK6.
  if (kcsId) kiemPhamErp.guiNgam(kcsId, temId, { dat, hu, thieu }, actorId);
  return {
    tem_id: temId, next: 'KCS', so_luong_dat: dat, so_luong_sua: quyetDinhSua, so_luong_huy: huyTaiKcs, con_kcs: conLai,
    tem_con_id: temConId, ma_tem_17: maTem17, kcs_id: kcsId, nguoi_kiem: nguoiKiem.nguoiKiem,
  };
}

// ----- GỘP TEM (KCS) — do in dư tem vì nhập thiếu SL: dồn SL các tem về tem ĐẦU TIÊN, hủy các tem còn lại -----
// Điều kiện: tất cả tem CÙNG PHẦN IN, CHƯA kiểm/giao (sổ cái = 0), chưa HỦY. Tem đích nhận thêm Σ SL các tem nguồn.
async function gopTem({ targetTemId, sourceTemIds }, actorId) {
  const sources = [...new Set((sourceTemIds || []).filter((id) => id && id !== targetTemId))];
  if (!targetTemId) throw new AppError('Thiếu tem đích', { status: 422, errorCode: 'NO_TARGET' });
  if (sources.length === 0) throw new AppError('Chọn ít nhất 2 tem để gộp', { status: 422, errorCode: 'NEED_2' });

  const rows = await repo.getTemsForMerge([targetTemId, ...sources]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const target = byId.get(targetTemId);
  if (!target) throw new AppError('Tem đích không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (sources.some((id) => !byId.get(id))) throw new AppError('Có tem nguồn không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });

  const all = [target, ...sources.map((id) => byId.get(id))];
  // Cùng phần in.
  const pin = target.phan_in_id;
  if (all.some((t) => t.phan_in_id !== pin || !pin)) {
    throw new AppError('Chỉ gộp các tem CÙNG PHẦN IN', { status: 409, errorCode: 'DIFF_PHAN_IN' });
  }
  // Chưa hủy + chưa kiểm/giao (giữ đúng sổ cái, không mất dữ liệu đã ghi).
  for (const t of all) {
    if (t.trang_thai === 'HUY') throw new AppError(`Tem ${t.ma_tem} đã hủy`, { status: 409, errorCode: 'CANCELLED' });
    if (Number(t.da_xu_ly) > 0) throw new AppError(`Tem ${t.ma_tem} đã có KCS/OQC/giao — không thể gộp`, { status: 409, errorCode: 'ALREADY_PROCESSED' });
  }

  const addQty = sources.reduce((s, id) => s + (Number(byId.get(id).so_luong) || 0), 0);
  const anyPhoi = sources.some((id) => byId.get(id).da_qua_phoi);

  await withTransaction(async (client) => {
    await repo.addTemSoLuong(client, targetTemId, addQty, anyPhoi, actorId);
    for (const id of sources) await prodRepo.cancelTem(client, id, actorId); // hủy tem nguồn + gỡ xe phơi
    await repo.recomputeTemStage(client, targetTemId, actorId);
    await repo.logGopTem(client, targetTemId, target.ma_tem,
      sources.map((id) => ({ ma_tem: byId.get(id).ma_tem, so_luong: byId.get(id).so_luong })), actorId);
  });
  sockets.emit('quality:updated', { temId: targetTemId, stage: 'KCS', action: 'GOP_TEM' });
  sockets.emit('production:updated', {});
  sockets.emit('dashboard:refresh', {});
  return {
    target_tem_id: targetTemId, ma_tem: target.ma_tem,
    so_tem_gop: sources.length, sl_gop_them: addQty, so_luong_moi: (Number(target.so_luong) || 0) + addQty,
  };
}

// ----- SỬA (còn phần chờ sửa: con_sua > 0) -----
async function listSuaCandidates({ search, filters }) {
  const rows = await repo.listSuaCand({ search, filters });
  if (rows.length === 0) return rows;
  // 14/11/2026 (Nhận sửa, `utils/choSua.js`): `con_sua` của dòng = phần ĐANG SỬA (đã nhận, chưa sửa) — FE tính "cần sửa"
  //   theo cột này. Tổng còn phải sửa ở `con_sua_tong`, phần chưa nhận ở `cho_nhan_sua`.
  const so = new Map((await repo.soSuaCuaTem(rows.map((r) => r.tem_id))).map((x) => [x.tem_id, x]));
  rows.forEach((r) => {
    const x = so.get(r.tem_id);
    if (!x) return;
    r.con_sua_tong = r.con_sua;
    r.con_sua = Number(x.dang_sua) || 0;
    r.cho_nhan_sua = Number(x.cho_nhan) || 0;
    r.da_nhan_sua = Number(x.da_nhan) || 0;
  });
  // Suy ca sản xuất: giờ/tuần VN (query nhẹ riêng) + loại ca của tuần (Ngắn/Dài).
  const [parts, map] = await Promise.all([
    repo.caPartsForTems(rows.map((r) => r.tem_id)),
    planningRepo.caModeMap(),
  ]);
  const partMap = new Map(parts.map((p) => [p.tem_id, p]));
  const out = rows.map((r) => {
    const p = partMap.get(r.tem_id) || {};
    return { ...r, ca: caFromParts(p.ca_gio, p.ca_phut, p.ca_nam, p.ca_tuan, map, p.loai_chuyen) };
  });
  // Đánh dấu tem bị OQC trả về SỬA (badge + lý do) — giống badge "Bị OQC trả về" ở KCS.
  const rm = await repo.activeReturnsMap('OQC_SUA', out.map((r) => r.tem_id));
  out.forEach((r) => { r.tra_ve = rm[r.tem_id] || null; r.tra_ve_ly_do = rm[r.tem_id]?.ly_do || null; });
  await attachPrevConfirmer(out, 'nguoi_kcs'); // trạm trước của Sửa = KCS
  return out;
}

async function recordSua(temId, body, actorId) {
  const tem = await repo.getTemLedger(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if ((Number(tem.con_sua) || 0) <= 0) throw new AppError('Tem không còn phần chờ sửa', { status: 409, errorCode: 'DONE' });
  // 14/11/2026 (luật `utils/choSua.js`): hàng hư phải qua PHÂN LOẠI LỖI rồi NHẬN SỬA — chỉ sửa được phần ĐÃ NHẬN.
  const [so0] = await repo.soSuaCuaTem([temId]);
  if (!so0 || !so0.vao_sua_duoc) {
    throw new AppError(`Tem ${tem.ma_tem} chưa phân loại lỗi — vào Phân loại lỗi chia sửa/hủy trước rồi mới sửa`,
      { status: 409, errorCode: 'CHUA_PHAN_LOAI_LOI' });
  }
  const conSua = Number(so0.dang_sua) || 0;
  // HÀNG ĐỢI TÍCH TEM (19/11/2026, `hangdoi/hangDoi.js`): mục mang số "đang sửa" lúc xếp — lệch ⇒ không ghi lượt thứ 2.
  if (body.conSuaMongDoi != null && Number(body.conSuaMongDoi) !== conSua) {
    throw new AppError(`Tem ${tem.ma_tem} đã đổi số từ lúc xếp hàng đợi (đang sửa ${body.conSuaMongDoi} → ${conSua}) — có thể đã được xác nhận, kiểm lại tem này`,
      { status: 409, errorCode: 'DA_DOI_HANG_DOI' });
  }
  if (conSua <= 0) {
    throw new AppError(`Tem ${tem.ma_tem} chưa nhận sửa (${so0.cho_nhan} pcs đang chờ nhận) — bấm "Nhận sửa" trước`,
      { status: 409, errorCode: 'CHUA_NHAN_SUA' });
  }

  const huyThang = num(body.soLuongHuyThang);
  const suaDat = num(body.soLuongSuaDat);
  const suaHuy = num(body.soLuongSuaHuy) + huyThang;
  const total = suaDat + suaHuy; // SL xử lý lần này
  if (total <= 0) throw new AppError('Nhập số lượng sửa', { status: 422, errorCode: 'EMPTY' });
  if (total > conSua) {
    throw new AppError(`SL sửa lần này (${total}) vượt SL đã nhận sửa còn lại (${conSua})${Number(so0.cho_nhan) > 0
      ? ` — còn ${so0.cho_nhan} pcs chưa nhận, bấm "Nhận sửa" thêm` : ''}`, { status: 422, errorCode: 'OVER' });
  }

  const ghiChu = [body.ghiChu, huyThang > 0 ? `Hủy thẳng: ${huyThang}` : null].filter(Boolean).join(' · ') || null;
  // NGƯỜI SỬA (tùy chọn, 09/11/2026 — modal "Tích tem" trang Sửa nhập từng dòng rồi "Xác nhận và in tem"): ghi luôn vào
  //   lượt sửa như modal In tem ở sidebar (`luuNguoiSua`). Hộp sửa lẻ không gửi ⇒ như cũ (nhập lúc in tem 17).
  const nguoiSua = String(body.nguoiSua || '').trim().replace(/\s+/g, ' ');
  if (nguoiSua.length > NGUOI_KIEM_TOI_DA) {
    throw new AppError(`Tên người sửa dài quá ${NGUOI_KIEM_TOI_DA} ký tự`, { status: 422, errorCode: 'NGUOI_SUA_QUA_DAI' });
  }
  const nguoiSuaId = nguoiSua && UUID_RE.test(String(body.nguoiSuaId || '')) ? body.nguoiSuaId : null;

  // ⚠⚠⚠ MÃ TEM 17 XIN RIÊNG CỦA ERP (chốt 06/09/2026) — KHÔNG còn suy từ mã tem gốc bằng
  //   `temCode(ma,17)`. Liên kết "tem 17 này là hàng sửa đạt của tem 15 kia" do cột `tem.tem_goc_id`
  //   (mig 091) gánh, nên mã rời nhau hoàn toàn không mất thông tin gì.
  // ⚠⚠⚠ TỪ MIG 100: **MỖI LƯỢT SỬA ĐẠT = 1 TEM 17 RIÊNG** (người dùng chốt 16/09/2026) — 1 tem 15 có
  //   NHIỀU tem con. Trước đây mỗi tem gốc chỉ 1 tem con và các lượt sửa CỘNG DỒN vào nó, chỉ xin mã
  //   ERP một lần ⇒ nhiều lô sửa khác nhau dùng CHUNG một nhãn giấy, ERP không tách được từng lô.
  // ⚠ Gọi TRƯỚC transaction (luật chung của `layBarcodeTem*`): giữ transaction hở suốt thời gian chờ
  //   HTTP sẽ khóa bảng `tem`, mà lỗi mạng còn abort cả transaction.
  // ⚠⚠ `null` = API bị TẮT ở *Hệ thống > Cài đặt API* ⇒ **LÙI VỀ HÀNH VI CŨ (cộng dồn vào tem con
  //   đã có)**, KHÔNG tự bịa mã mới. Lý do: mã lùi duy nhất có thể suy ra là `temCode(ma_goc, 17)` —
  //   dùng cho tem con THỨ HAI là trùng `ma_tem` (cột có UNIQUE index) ⇒ 500 giữa lúc xác nhận sửa.
  //   Đây là lựa chọn an toàn: tắt API thì mất tính năng, không phải hỏng thao tác.
  const maTem17 = suaDat > 0 ? await layBarcodeTem17(actorId) : null;

  let temConId = null;
  let maTemCon = null;
  let suaId = null;
  let conSuaMoi = conSua;
  await withTransaction(async (client) => {
    // ⚠ Khóa tem + kiểm lại trong transaction (21/10/2026 — cùng lỗi 2 người lưu cùng lúc như KCS). Sửa cho phép
    //   xử lý TỪNG PHẦN ⇒ 2 lượt cùng lúc vẫn hợp lệ nếu tổng còn đủ; chỉ chặn khi vượt phần còn lại MỚI.
    await repo.getTemLedger(temId, { client, khoa: true });
    // Đọc lại PHẦN ĐANG SỬA (đã nhận) sau khi khóa — luật Nhận sửa (`utils/choSua.js`).
    const [soMoi] = await repo.soSuaCuaTem([temId], client);
    conSuaMoi = Number(soMoi && soMoi.dang_sua) || 0;
    if (total > conSuaMoi) {
      throw new AppError(`Tem ${tem.ma_tem} vừa được người khác xác nhận sửa — còn ${conSuaMoi} pcs chờ sửa, tải lại rồi nhập lại`,
        { status: 409, errorCode: 'DA_DOI' });
    }
    // ⚠⚠ TÁCH PHẦN SỬA ĐẠT RA **TEM CON** (nhãn 17 — mig 091). Trước đây tem 17 chỉ là phần
    //   `con_oqc_sua` ẩn trong chính tem gốc, mã `17…` do FE ghép lúc hiện/in ⇒ không truy được
    //   "lô sửa này gồm bao nhiêu" như một đơn vị độc lập.
    // ⚠ `sl_sua_tach` của tem GỐC tăng đúng bằng phần đã tách ⇒ `con_oqc_sua` về 0, số lượng nằm
    //   trọn ở tem con, KHÔNG bị đếm 2 lần ở OQC/Giao.
    if (suaDat > 0) {
      await repo.congSuaTach(client, temId, suaDat, actorId);
      if (maTem17) {
        // ĐƯỜNG CHÍNH: mỗi lượt 1 tem con RIÊNG, mã ERP riêng.
        temConId = await repo.taoTemCon(client, {
          temGocId: temId, phieuId: tem.phieu_san_xuat_id, maTem: maTem17, soLuong: suaDat,
        }, actorId);
        maTemCon = maTem17;
      } else {
        // ĐƯỜNG LÙI (API `ERP_BARCODE_TEM_17` đang TẮT): giữ HÀNH VI CŨ — cộng dồn vào tem con đã có,
        // chưa có thì tạo bằng mã suy từ tem gốc. Không bịa mã mới ⇒ không đụng UNIQUE `ma_tem`.
        const con = await repo.getTemConCuaGoc(temId, client);
        if (con) {
          temConId = con.id; maTemCon = con.ma_tem;
          await repo.congSlTemCon(client, con.id, suaDat, actorId);
        } else {
          maTemCon = temCode(tem.ma_tem, 17);
          temConId = await repo.taoTemCon(client, {
            temGocId: temId, phieuId: tem.phieu_san_xuat_id, maTem: maTemCon, soLuong: suaDat,
          }, actorId);
        }
      }
    }
    // ⚠ `insertSua` ĐẶT SAU khi có `temConId` để neo lượt sửa ↔ đúng tem con của nó (mig 100) —
    //   thiếu neo thì hủy xác nhận Sửa không biết trừ ngược vào tem con nào.
    suaId = await repo.insertSua(client, temId,
      { soLuongSua: total, soLuongSuaDat: suaDat, soLuongSuaHuy: suaHuy, ghiChu, temConId, nguoiSua, nguoiSuaId }, actorId);
    // Sửa đạt → quay lại pool OQC; sửa hủy → hủy.
    await repo.addSuaLedger(client, temId, { dat: suaDat, huy: suaHuy }, actorId);
    // Tính lại trạng thái CẢ HAI: tem gốc (hết phần chờ sửa thì rời màn Sửa) và tem con (vào CHO_OQC).
    await repo.recomputeTemStageMany(client, [temId, temConId].filter(Boolean), actorId);
  });
  await tracking.moveByTem(temId, 'SUA', actorId);
  await repo.resolveReturns('OQC_SUA', temId); // Sửa làm lại xong → tắt cờ "bị OQC trả về"
  // Báo ERP lượt SỬA (proc MES_spr_MES2SK6) — NGẦM, đúng 1 lần/lượt. Lượt chỉ có hủy (30/11/2026, người dùng chốt) VẪN gửi:
  // mã = nhãn 16, SL đạt 0, SL lỗi = hủy. Xem `suaDatErp.js dungThanSk6`.
  if ((suaDat > 0 || suaHuy > 0) && suaId) suaDatErp.guiNgam(suaId, actorId);
  sockets.emit('quality:updated', { temId, stage: 'SUA' });
  sockets.emit('dashboard:refresh', {});
  return {
    tem_id: temId, next: 'SUA', so_luong_sua_dat: suaDat, con_sua: conSuaMoi - total,
    tem_con_id: temConId, sua_id: suaId, so_luong_sua: total, so_luong_sua_huy: suaHuy, nguoi_sua: nguoiSua || null,
    // Mã tem 17 THẬT (ERP cấp) để FE hiện/in đúng — đừng suy lại bằng `temCode(ma_goc, 17)`.
    ma_tem_17: maTemCon,
  };
}

// ----- HỦY TEM SỬA — trang "Hủy lệnh xác nhận" -----
// "Tem sửa" (nhãn 16-) = PHẦN CHỜ SỬA của tem (`con_sua`), không phải dòng tem riêng. Hủy = XÓA SL sửa:
//   · KCS đã có SL đạt (`sl_kcs_dat > 0`) → SL sửa dồn sang **hủy** (`sl_kcs_huy`), tem KHÔNG về màn KCS.
//   · Chưa có SL đạt (`sl_kcs_dat = 0`)   → **chỉ xóa** SL sửa ⇒ SL quay lại `con_kcs` (KCS kiểm lại).
// Cả 2 nhánh đều giữ `so_luong` tem không đổi; `con_sua`→0 nên tem tự rời màn Sửa (không cần cờ ẩn).
const listTemSuaCancelable = ({ search } = {}) => repo.listTemSua({ search });
const listTemSuaDeleted = ({ search } = {}) => repo.listTemSuaDaHuy({ search });

// Hủy: dồn con_sua sang hủy khi đã có SL đạt KCS, ngược lại chỉ trừ SL sửa.
// Nhận sửa (mig 132): phần ĐÃ NHẬN hạ xuống phần đã sửa xong (sau hủy `sl_kcs_sua` = phần đó) ⇒ hư mới sau này (KCS kiểm lại)
//   phải nhận lại, không lọt thẳng vào màn Sửa. `dNhan` ≤ 0, lưu vào audit để Mở lại cộng trả.
const planHuy = (t) => {
  const x = Number(t.con_sua) || 0;
  const daCongHuy = (Number(t.sl_kcs_dat) || 0) > 0;
  const xuLy = (Number(t.sl_sua_dat) || 0) + (Number(t.sl_sua_huy) || 0);
  const nhan = t.sl_nhan_sua == null ? null : Number(t.sl_nhan_sua) || 0;
  const dNhan = nhan == null ? 0 : Math.min(nhan, xuLy) - nhan;
  return { temId: t.tem_id, ma_tem: t.ma_tem, sl: x, da_cong_huy: daCongHuy, dSua: -x, dHuy: daCongHuy ? x : 0, dNhan };
};

// Đọc + validate cả lô TRƯỚC khi ghi (không áp dụng một phần khi 1 tem trong lô hỏng); 1 query đọc cho cả lô.
async function loadTemSuaBatch(temIds, verb) {
  const ids = [...new Set((temIds || []).filter(Boolean))];
  if (ids.length === 0) throw new AppError(`Chọn tem sửa cần ${verb}`, { status: 422, errorCode: 'EMPTY' });
  const rows = await repo.getTemSuaRows(ids);
  if (rows.length !== ids.length) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  return rows;
}

async function huyTemSua(temIds, lyDo, actorId, tuDong = false) {
  const reason = (lyDo || '').trim();
  if (!reason) throw new AppError('Nhập lý do hủy tem sửa', { status: 422, errorCode: 'NO_LY_DO' });
  const rows = await loadTemSuaBatch(temIds, 'hủy');
  for (const t of rows) {
    if ((Number(t.con_sua) || 0) <= 0) {
      throw new AppError(`Tem ${t.ma_tem} không còn phần chờ sửa để hủy`, { status: 409, errorCode: 'NO_SUA' });
    }
  }
  const plans = rows.map(planHuy);
  await withTransaction(async (client) => { await applyHuyTemSua(client, plans, reason, actorId, tuDong); });
  sockets.emit('quality:updated', { stage: 'SUA', action: 'HUY_TEM_SUA' });
  sockets.emit('dashboard:refresh', {});
  return temSuaResult(plans);
}

// Áp dụng hủy trong 1 transaction ĐANG MỞ (dùng chung cho tab Hủy tem sửa + OQC trả về KCS tự hủy).
async function applyHuyTemSua(client, plans, reason, actorId, tuDong) {
  await repo.applyTemSuaLedgerMany(client, plans, actorId);
  await repo.recomputeTemStageMany(client, plans.map((p) => p.temId), actorId);
  // Snapshot delta để "Mở lại tem sửa" đảo ngược chính xác.
  await repo.logTemSuaMany(client, 'HUY_TEM_SUA', plans.map((p) => ({
    temId: p.temId,
    payload: { ma_tem: p.ma_tem, ly_do: reason, tu_dong: !!tuDong, sl: p.sl, da_cong_huy: p.da_cong_huy, d_nhan: p.dNhan || 0 },
  })), actorId);
}

const temSuaResult = (plans) => ({
  so_tem: plans.length,
  items: plans.map((p) => ({ tem_id: p.temId, ma_tem: p.ma_tem, sl: p.sl, da_cong_huy: p.da_cong_huy })),
});

// Mở lại tem sửa đã hủy — đảo đúng 2 delta của lần hủy gần nhất (đọc snapshot từ audit_log).
async function moTemSua(temIds, lyDo, actorId) {
  const ids = [...new Set((temIds || []).filter(Boolean))];
  if (ids.length === 0) throw new AppError('Chọn tem sửa cần mở lại', { status: 422, errorCode: 'EMPTY' });
  const all = await repo.listTemSuaDaHuy({});
  const byId = new Map(all.map((r) => [r.tem_id, r]));

  const plans = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) throw new AppError('Tem sửa không ở trạng thái đã hủy', { status: 409, errorCode: 'NOT_CANCELLED' });
    const x = Number(r.sl_huy) || 0;
    if (x <= 0) throw new AppError(`Tem ${r.ma_tem}: lần hủy không có số lượng để mở lại`, { status: 409, errorCode: 'NO_QTY' });
    // Guard đảo sổ cái: SL phải còn nguyên ở nơi lần hủy đã đẩy nó tới.
    if (r.da_cong_huy && (Number(r.sl_kcs_huy) || 0) < x) {
      throw new AppError(`Tem ${r.ma_tem}: SL hủy đã đổi — không mở lại được`, { status: 409, errorCode: 'LEDGER' });
    }
    if (!r.da_cong_huy && (Number(r.con_kcs) || 0) < x) {
      throw new AppError(`Tem ${r.ma_tem}: ${x} pcs đã được KCS kiểm lại — không mở lại được`, { status: 409, errorCode: 'LEDGER' });
    }
    plans.push({ temId: id, ma_tem: r.ma_tem, sl: x, da_cong_huy: r.da_cong_huy, dSua: x, dHuy: r.da_cong_huy ? -x : 0,
      dNhan: -(Number(r.d_nhan) || 0) });
  }

  await withTransaction(async (client) => {
    await repo.applyTemSuaLedgerMany(client, plans, actorId);
    await repo.recomputeTemStageMany(client, plans.map((p) => p.temId), actorId);
    await repo.logTemSuaMany(client, 'MO_TEM_SUA', plans.map((p) => ({
      temId: p.temId,
      payload: { ma_tem: p.ma_tem, ly_do: (lyDo || '').trim() || null, sl: p.sl, da_cong_huy: p.da_cong_huy },
    })), actorId);
  });
  sockets.emit('quality:updated', { stage: 'SUA', action: 'MO_TEM_SUA' });
  sockets.emit('dashboard:refresh', {});
  return temSuaResult(plans);
}

// Danh sách id "Lỗi cho giao" của body OQC (02/12/2026): `loaiLoiChoGiaoIds` (mảng) + `loaiLoiChoGiaoId` (1 lỗi — FE cũ), bỏ
//   trống / trùng, giữ thứ tự chọn.
const TOI_DA_LOI_CHO_GIAO = 20;
function idsLoiChoGiao(body) {
  const ds = [...(Array.isArray(body.loaiLoiChoGiaoIds) ? body.loaiLoiChoGiaoIds : []), body.loaiLoiChoGiaoId]
    .map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
  return [...new Set(ds)];
}
// SL TỪNG LỖI cho giao (10/12/2026): `raw` = [{ id, sl }] (hoặc object { id: sl }) ⇒ Map id → số nguyên ≥ 0, chỉ lỗi có trong
//   `ids` (lỗi đã chọn), ô trống bỏ qua; số sai ⇒ 422 `SL_LOI_CHO_GIAO_SAI`.
function docSlTungLoi(raw, ids, ten = 'SL từng lỗi cho giao', errorCode = 'SL_LOI_CHO_GIAO_SAI') {
  const m = new Map();
  if (!raw || !ids.length) return m;
  const cap = Array.isArray(raw) ? raw.map((x) => [x && x.id, x && x.sl]) : Object.entries(raw);
  const coId = new Set(ids.map(String));
  cap.forEach(([id, sl]) => {
    const k = String(id == null ? '' : id).trim();
    if (!coId.has(k) || sl == null || String(sl).trim() === '') return;
    const n = Number(sl);
    if (!Number.isInteger(n) || n < 0 || n > 10000000) {
      throw new AppError(`${ten} phải là số nguyên ≥ 0`, { status: 422, errorCode });
    }
    m.set(k, n);
  });
  return m;
}

// ----- OQC (còn phần chờ kiểm cuối: con_oqc > 0) -----
async function listOqcCandidates({ search, filters }) {
  const rows = await repo.listOqcCand({ search, filters });
  await attachPrevConfirmer(rows, 'nguoi_kcs_sua'); // trạm trước của OQC = KCS hoặc Sửa (mới nhất)
  // "Ngày kiểm" theo nguồn (18/10/2026) — FE lọc khoảng ngày + hiện cột; xem `repo.tgKiemByTems`.
  if (rows.length) {
    const ids = rows.map((r) => r.tem_id);
    const [tgRows, xnRows] = await Promise.all([repo.tgKiemByTems(ids), repo.xacNhanLaiSauTraVe(ids)]);
    const tg = new Map(tgRows.map((x) => [x.tem_id, x]));
    // Badge "Đã xác nhận lại" (01/12/2026) — theo NGUỒN của dòng: `xac_nhan_lai_kcs` / `xac_nhan_lai_sua` (FE chọn theo dòng).
    const xn = new Map(xnRows.map((x) => [`${x.tem_id}|${x.nguon}`, {
      so_lan: x.so_lan, loai: x.loai, tg_tra_ve: x.tg_tra_ve, ly_do: x.ly_do, nguoi_tra_ve: x.nguoi_tra_ve,
      tg_xac_nhan_lai: x.tg_xac_nhan_lai, nguoi_xac_nhan_lai: x.nguoi_xac_nhan_lai,
    }]));
    rows.forEach((r) => {
      const x = tg.get(r.tem_id) || {};
      r.tg_kiem_kcs = x.tg_kcs || null; r.tg_kiem_sua = x.tg_sua || null;
      r.xac_nhan_lai_kcs = xn.get(`${r.tem_id}|KCS`) || null;
      r.xac_nhan_lai_sua = xn.get(`${r.tem_id}|SUA`) || null;
    });
  }
  return rows;
}

// OQC = kiểm BỐC MẪU theo từng NGUỒN (KCS-đạt = tem 15- / Sửa-đạt = tem 17-):
//  - so_luong_kiem = SL BỐC MẪU (mẫu lấy ra), so_luong_dat ≤ bốc mẫu.
//  - Kết quả ĐẠT (hoặc cho giao ngoại lệ) → TOÀN BỘ phần chờ OQC của nguồn đó qua Giao (không phải kiểm bao nhiêu qua bấy nhiêu).
//  - Không đạt & không cho giao → nằm lại OQC (cả lô).
async function recordOqc(temId, body, actorId) {
  const tem = await repo.getTemLedger(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const nguon = body.nguon === 'SUA' ? 'SUA' : 'KCS';
  const pending = nguon === 'SUA' ? (Number(tem.con_oqc_sua) || 0) : (Number(tem.con_oqc_kcs) || 0);
  const nhan = nguon === 'SUA' ? 'đã sửa (tem 17-)' : 'đạt từ KCS (tem 15-)';
  if (pending <= 0) throw new AppError(`Tem không còn phần chờ OQC nguồn ${nhan}`, { status: 409, errorCode: 'DONE' });

  const bocMau = num(body.soLuongKiem);   // SL bốc mẫu
  const dat = num(body.soLuongDat);        // đạt trong mẫu
  if (bocMau <= 0) throw new AppError('Nhập SL bốc mẫu', { status: 422, errorCode: 'EMPTY' });
  if (dat > bocMau) throw new AppError(`SL đạt (${dat}) không vượt SL bốc mẫu (${bocMau})`, { status: 422, errorCode: 'DAT_OVER' });
  if (bocMau > pending) throw new AppError(`SL bốc mẫu (${bocMau}) vượt SL chờ OQC của nguồn ${nhan} (${pending})`, { status: 422, errorCode: 'OVER' });
  const loi = bocMau - dat;
  // ⚠⚠ GỬI KHÁCH HÀNG KIỂM TRA (03/12/2026, người dùng: "hàng lỗi không đạt mà hủy cũng không được nên gửi cho khách xem" ⇒ "check
  //   là phải cho xác nhận, coi như check cái đó là ĐẠT luôn"): tích ⇒ lượt ghi ĐẠT (cả lô qua giao) dù mẫu có lỗi, KHÔNG cần owner /
  //   lỗi / lý do cho giao (lỗi chọn thì vẫn lưu). Vết `oqc` · `GUI_KH_KIEM_TRA` ⇒ badge tím + Excel ghi chú "GỬI KH KIỂM TRA".
  const guiKh = body.guiKhKiemTra === true;
  const ketQua = guiKh ? 'DAT' : (body.ketQua === 'KHONG_DAT' ? 'KHONG_DAT' : 'DAT');
  // ⚠ ĐẠT = ĐẠT HẾT MẪU (người dùng chốt 30/09/2026): bốc 50 mà đạt 20 là KHÔNG ĐẠT — FE tự nhảy toggle,
  //   đây là chốt chặn phía server (gửi thẳng API cũng không lọt được "Đạt" với mẫu có lỗi). Gửi KH kiểm tra là ngoại lệ.
  if (ketQua === 'DAT' && dat < bocMau && !guiKh) {
    throw new AppError(`Mẫu có ${loi} pcs lỗi (đạt ${dat}/${bocMau}) — phải chọn Không đạt`, { status: 422, errorCode: 'DAT_THIEU' });
  }
  // ⚠⚠ NGƯỜI KIỂM OQC BẮT BUỘC (01/12/2026, người dùng: "chỗ xác nhận OQC cho thêm người kiểm") — cùng luật người kiểm KCS
  //   (`chuanNguoiKiem`: tên bắt buộc, tài khoản tùy chọn), nhớ ở `audit_log` `oqc` · `NGUOI_KIEM_OQC` (không migration).
  const nguoiKiem = chuanNguoiKiem(body.nguoiKiem, body.nguoiKiemId, 'Nhập người kiểm trước khi xác nhận OQC');
  // Đạt ⇒ bỏ owner / lý do (FE luôn hiện 2 ô này — ghi vào lượt đạt là sai nghĩa "cho giao ngoại lệ").
  const ownerChoGiaoId = ketQua === 'KHONG_DAT' ? (body.ownerChoGiaoId || null) : null;
  const lyDoChoGiao = ketQua === 'KHONG_DAT' ? ((body.lyDoChoGiao || '').trim() || null) : null;
  const ghiNhan = await docGhiNhanTraVe(body);
  const truongHopGiaoId = body.truongHopGiaoId || null;
  let choGiao = false;
  let next;

  if (ketQua === 'DAT') {
    next = 'OQC_DAT'; // đạt → sẵn sàng giao (cả lô nguồn)
  } else {
    // ⚠⚠ KHÔNG ĐẠT BẮT BUỘC OWNER + LÝ DO CHO GIAO (01/12/2026, người dùng: "nếu không đạt và chưa nhập owner và lý do cho
    //   giao thì không cho bấm xác nhận") ⇒ bỏ nhánh "nằm lại OQC" (GIU_OQC): không cho giao thì dùng "Trả về KCS / Sửa".
    //   (Bỏ yêu cầu chọn "trường hợp giao đặc biệt"; cột truong_hop_giao_id giữ lại cho dữ liệu cũ.)
    if (!ownerChoGiaoId) throw new AppError('Không đạt: chọn owner cho giao (người chịu trách nhiệm)', { status: 422, errorCode: 'NO_OWNER' });
    if (!idsLoiChoGiao(body).length) throw new AppError('Không đạt: chọn lỗi cho giao', { status: 422, errorCode: 'NO_LOI_CHO_GIAO' });
    if (!lyDoChoGiao) throw new AppError('Không đạt: nhập lý do cho giao', { status: 422, errorCode: 'NO_LY_DO' });
    choGiao = true;
    next = 'CHO_GIAO_NGOAI_LE';
  }
  // ⚠ LỖI CHO GIAO (01/12/2026, người dùng: "thêm 1 ô nhập lỗi cho giao, chọn lỗi ở Danh mục lỗi") — bắt buộc khi Không đạt,
  //   phải là lỗi ĐANG DÙNG của danh mục; lưu ở `audit_log` `oqc` · `LOI_CHO_GIAO_OQC` (không migration). Đạt ⇒ bỏ qua.
  //   02/12/2026 (người dùng: "1 tem cho chọn nhiều lỗi"): nhận `loaiLoiChoGiaoIds` (mảng, giữ thứ tự chọn) — `loaiLoiChoGiaoId`
  //   (1 lỗi, FE cũ) vẫn nhận. MỌI lỗi phải đang dùng, không thì chặn cả lượt.
  const idsLoi = ketQua === 'KHONG_DAT' || guiKh ? idsLoiChoGiao(body) : [];
  if (idsLoi.length > TOI_DA_LOI_CHO_GIAO) {
    throw new AppError(`Chọn tối đa ${TOI_DA_LOI_CHO_GIAO} lỗi cho giao`, { status: 422, errorCode: 'QUA_NHIEU_LOI' });
  }
  const dsLoiChoGiao = idsLoi.length ? await repo.getLoaiLoiDangDungNhieu(idsLoi) : [];
  if (dsLoiChoGiao.length !== idsLoi.length) {
    throw new AppError('Lỗi cho giao không có trong Danh mục lỗi (hoặc đã tắt) — chọn lại', { status: 422, errorCode: 'LOI_KHONG_HOP_LE' });
  }
  // SL LỖI CHO GIAO (09/12/2026, người dùng: "dưới chỗ lỗi cho nhập thêm số lượng lỗi cho giao") — KHÔNG bắt buộc; số nguyên ≥ 0,
  //   ≤ SL chờ OQC của nguồn (cả lô đi giao). Lưu cùng vết `LOI_CHO_GIAO_OQC` (`sl_loi`) ⇒ chỉ khi có lỗi cho giao. Đạt ⇒ bỏ.
  // ⚠ SL TỪNG LỖI (10/12/2026, người dùng: "có nhiều lỗi thì mỗi 1 lỗi là nhập số lượng lỗi" — Excel QCO tách mỗi lỗi 1 dòng):
  //   `slLoiTheoLoi` = [{ id, sl }] (chỉ lỗi đã chọn; ô trống không gửi). Có ⇒ SL lỗi cho giao = TỔNG các lỗi (bỏ `slLoiChoGiao`).
  //   Không đạt (không phải gửi KH kiểm tra) + ≥ 2 lỗi ⇒ BẮT BUỘC đủ SL mọi lỗi (422 `THIEU_SL_TUNG_LOI`); 1 lỗi ⇒ không bắt buộc.
  const slTheoId = docSlTungLoi(body.slLoiTheoLoi, idsLoi);
  if (ketQua === 'KHONG_DAT' && idsLoi.length >= 2) {
    const thieu = dsLoiChoGiao.filter((l) => !slTheoId.has(String(l.id))).map((l) => l.ma_loi);
    if (thieu.length) {
      throw new AppError(`Nhiều lỗi cho giao: nhập số lượng từng lỗi (thiếu ${thieu.join(', ')})`, { status: 422, errorCode: 'THIEU_SL_TUNG_LOI' });
    }
  }
  const slLoiRaw = slTheoId.size ? [...slTheoId.values()].reduce((s, n) => s + n, 0) : body.slLoiChoGiao;
  let slLoiChoGiao = null;
  if (idsLoi.length && slLoiRaw != null && String(slLoiRaw).trim() !== '') {
    slLoiChoGiao = Number(slLoiRaw);
    if (!Number.isInteger(slLoiChoGiao) || slLoiChoGiao < 0) {
      throw new AppError('SL lỗi cho giao phải là số nguyên ≥ 0', { status: 422, errorCode: 'SL_LOI_CHO_GIAO_SAI' });
    }
    if (slLoiChoGiao > pending) {
      throw new AppError(`SL lỗi cho giao (${slLoiChoGiao}) vượt SL chờ OQC của nguồn ${nhan} (${pending})`, { status: 422, errorCode: 'SL_LOI_CHO_GIAO_VUOT' });
    }
  }

  // GHI CHÚ LỖI CHO GIAO (10/12/2026, người dùng: "thêm ô nhập ghi chú lỗi cho giao, ô đó link ra cột Ghi chú") — không bắt buộc,
  //   ≤ 500 ký tự, chỉ khi có lỗi cho giao; lưu cùng vết `LOI_CHO_GIAO_OQC` (`ghi_chu`) ⇒ cột "Ghi chú" Excel QCO.
  const ghiChuLoiChoGiao = idsLoi.length ? (String(body.ghiChuLoiChoGiao || '').trim().slice(0, 500) || null) : null;

  // ĐẠT / cho giao ngoại lệ → TOÀN BỘ phần chờ OQC của nguồn qua "chờ giao".
  const quaGiao = (ketQua === 'DAT' || choGiao) ? pending : 0;
  let oqcId = null;
  await withTransaction(async (client) => {
    // ⚠ Khóa tem + kiểm lại (21/10/2026): OQC cho qua CẢ LÔ của nguồn ⇒ 2 người lưu cùng lúc là đếm lô 2 lần.
    //   Lần kiểm thứ mấy cũng đọc SAU khi giữ khóa — người trước đã commit nên không trùng số lần.
    const moi = await repo.getTemLedger(temId, { client, khoa: true });
    const pendingMoi = nguon === 'SUA' ? (Number(moi.con_oqc_sua) || 0) : (Number(moi.con_oqc_kcs) || 0);
    if (pendingMoi !== pending) {
      throw new AppError(`Tem ${tem.ma_tem} vừa được người khác xác nhận OQC — tải lại danh sách rồi nhập lại`,
        { status: 409, errorCode: 'DA_DOI' });
    }
    const lanKiem = await repo.nextOqcRound(temId);
    oqcId = await repo.insertOqc(client, temId, {
      lanKiem, soLuongKiem: bocMau, soLuongDat: dat, soLuongLoi: loi,
      ketQua, choGiao, lyDoChoGiao, ownerChoGiaoId, truongHopGiaoId, ghiChu: body.ghiChu,
      nguon, slQuaGiao: quaGiao,
    }, actorId);
    await repo.luuNguoiKiemOqc(client, oqcId, nguoiKiem, actorId);
    await repo.luuLoiChoGiaoOqc(client, oqcId, dsLoiChoGiao, actorId, slLoiChoGiao, slTheoId, ghiChuLoiChoGiao);
    if (guiKh) await repo.luuGuiKhKiemTra(client, oqcId, actorId);
    // Giờ transaction − 1 ms ⇒ trước giờ lượt (cùng CURRENT_TIMESTAMP) ⇒ lượt này mang dấu "Có trả về".
    if (ghiNhan) {
      await repo.ghiNhanTraVeOqc(client, { oqcId, gocId: moi.tem_goc_id || temId, soLan: ghiNhan.soLan, loi: ghiNhan.loi, lyDo: ghiNhan.lyDo,
        slLoi: ghiNhan.slLoi, slKiem: ghiNhan.slKiem, dsLoi: ghiNhan.dsLoi }, actorId);
    }
    if (quaGiao > 0) await repo.addOqcLedger(client, temId, quaGiao, actorId, nguon === 'SUA');
    await repo.recomputeTemStage(client, temId, actorId);
  });
  await tracking.moveByTem(temId, 'OQC', actorId);
  if (quaGiao > 0) await tracking.moveByTem(temId, 'FINISH', actorId);
  // Báo ERP kết quả OQC (proc MES2QO6) — NGẦM, chỉ lượt có hàng qua giao; xem `oqcErp.js`.
  if (oqcId && quaGiao > 0) oqcErp.guiNgam(oqcId, actorId);
  sockets.emit('quality:updated', { temId, stage: 'OQC', next });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: temId, next, nguon, qua_giao: quaGiao, gui_kh_kiem_tra: guiKh, ghi_nhan_tra_ve: ghiNhan ? ghiNhan.soLan : 0 };
}

const q0 = (v) => (v === null || v === undefined ? 0 : v);

async function kcsHistory(date) {
  const rows = await repo.kcsHistoryByDate(date);
  return ganThongTinPhanIn(rows.map((r) => {
    const cl = q0(r.so_luong_chenh_lech);
    const chenh = cl ? ` · Chênh ${cl > 0 ? '+' + cl : cl}` : '';
    return {
      id: r.luot_id, tem_id: r.tem_id, // khóa của nút "Hủy" ở panel Lịch sử (14/10/2026)
      tg: r.tg, nguoi: r.nguoi || '—',
      hanh_dong: `KCS${r.ket_qua ? ' · ' + r.ket_qua : ''}`,
      doi_tuong: r.ma_tem || '', ma_phan: r.ma_phan || '', tem_17: r.ma_tem_17 || '',
      chi_tiet: `Đạt ${q0(r.so_luong_dat)} · Hư ${q0(r.so_luong_loi)} · Hủy ${q0(r.so_luong_huy)}${chenh}`
        + (r.ma_tem_17 ? ' · Đạt tách tem 17' : ''),
    };
  }));
}

async function suaHistory(date) {
  const rows = await repo.suaHistoryByDate(date);
  return ganThongTinPhanIn(rows.map((r) => ({
    id: r.luot_id, tem_id: r.tem_id,
    tg: r.tg, nguoi: r.nguoi || '—', hanh_dong: 'Sửa',
    // Màn Sửa làm trên NHÃN 16 (nhãn hàng lỗi) ⇒ đối tượng hiện mã 16; `tem_17` = tem 17 sửa đạt của lượt (27/11/2026).
    doi_tuong: temCode(r.ma_tem || '', 16), ma_phan: r.ma_phan || '', tem_17: r.ma_tem_17 || '',
    chi_tiet: `Sửa ${q0(r.so_luong_sua)} · Đạt ${q0(r.so_luong_sua_dat)} · Hủy ${q0(r.so_luong_sua_huy)}`,
  })));
}

async function oqcHistory(date) {
  const rows = await repo.oqcHistoryByDate(date);
  const src = (n) => (n === 'SUA' ? 'Sửa' : 'KCS');
  const pre = (n) => (n === 'SUA' ? '17-' : '15-');
  return ganThongTinPhanIn(rows.map((r) => ({
    id: r.luot_id, tem_id: r.tem_id,
    tg: r.tg, nguoi: r.nguoi || '—',
    hanh_dong: `OQC${r.ket_qua ? ' · ' + r.ket_qua : ''}`,
    doi_tuong: `${pre(r.nguon)}${r.ma_tem || ''}`, ma_phan: r.ma_phan || '',
    // Dấu "có trả về" (03/12/2026): số lần OQC đã trả tem này về TRƯỚC lượt này + lỗi/lý do lần gần nhất — cột "Trả về trước".
    so_lan_tra_ve: Number(r.so_lan_tra_ve) || 0, ly_do_tra_ve: r.ly_do_tra_ve || null, gui_kh_kiem_tra: !!r.gui_kh_kiem_tra,
    ghi_nhan_tra_ve: r.ghi_nhan_tra_ve || null,
    // Thêm NGUỒN (KCS/Sửa) + SL từ nguồn đó chuyền qua giao (sl_qua_giao) + người kiểm / owner cho giao (01/12/2026).
    chi_tiet: `Nguồn ${src(r.nguon)} · Bốc mẫu ${q0(r.so_luong_kiem)} · Đạt ${q0(r.so_luong_dat)} · Qua giao ${q0(r.sl_qua_giao)}`
      + (r.nguoi_kiem ? ` · Người kiểm ${r.nguoi_kiem}` : '')
      + (r.owner_cho_giao ? ` · Owner cho giao ${r.owner_cho_giao}${r.ly_do_cho_giao ? ` (${r.ly_do_cho_giao})` : ''}` : '')
      // Có SL từng lỗi (10/12/2026) ⇒ "L01 — Tróc ×12; L05 — Lem ×10".
      + (r.ma_loi_cho_giao ? ` · Lỗi cho giao ${(Array.isArray(r.ds_loi_cho_giao) && r.ds_loi_cho_giao.some((l) => l.sl_loi != null)
        ? r.ds_loi_cho_giao.map((l) => `${l.ma_loi} — ${l.ten_loi || ''}${l.sl_loi != null ? ` ×${l.sl_loi}` : ''}`).join('; ')
        : `${r.ma_loi_cho_giao} — ${r.ten_loi_cho_giao || ''}`)}` : '')
      + (r.sl_loi_cho_giao != null && r.sl_loi_cho_giao !== '' ? ` · SL lỗi cho giao ${r.sl_loi_cho_giao}` : '')
      + (r.ghi_chu_loi_cho_giao ? ` · Ghi chú lỗi cho giao: ${r.ghi_chu_loi_cho_giao}` : ''),
  })));
}

// ----- HỦY XÁC NHẬN KCS / SỬA / OQC (lỡ xác nhận lộn / nhập sai số) -----
// Đảo sổ cái tem về trước lần xác nhận + đánh dấu bản ghi đã hủy (audit_log). Chỉ hủy được khi phần
// SL của lần đó CHƯA đi tiếp công đoạn sau (đạt chưa lên OQC, sửa chưa xử lý, OQC chưa giao).
async function listCancelKcs(date) { return repo.listCancelKcs(date); }
async function listCancelSua(date) { return repo.listCancelSua(date); }
async function listCancelOqc(date) { return repo.listCancelOqc(date); }

const N = (v) => Number(v) || 0;

// Mẫu của lượt KCS đã bị trừ khỏi tổng cần kiểm ở SỔ CÁI tem chưa — chỉ lượt ghi từ 29/10/2026 (luật mẫu vào tổng).
//   Lượt cũ (prod 29/10: 2 lượt có mẫu — 04/09 không trừ, 27/10 người kiểm tự nhập thiếu 3 thay mẫu 3) không trừ.
const MAU_TRU_TONG_TU = new Date('2026-10-29T00:00:00+07:00').getTime();
const mauTruTong = (r) => (r && new Date(r.created_date).getTime() >= MAU_TRU_TONG_TU ? N(r.so_luong_mau) : 0);

async function cancelKcs(kcsId, lyDo, actorId) {
  const r = await repo.getCancelKcsRow(kcsId);
  if (!r) throw new AppError('Bản ghi KCS không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (r.da_huy) throw new AppError('Lần xác nhận này đã bị hủy', { status: 409, errorCode: 'ALREADY' });
  const dat = N(r.so_luong_dat);
  const sua = N(r.so_luong_kiem) - N(r.so_luong_dat) - N(r.so_luong_huy); // = quyết định sửa lần đó
  const huy = N(r.so_luong_huy);
  // Lượt từ 29/10/2026: mẫu đã trừ khỏi tổng cần kiểm ở sổ cái (xem `recordKcs`) ⇒ đảo luôn phần đó.
  const chenh = N(r.so_luong_chenh_lech) - mauTruTong(r);
  // 11/12/2026: phần sửa của lượt không trừ được (hạ dưới phần đã sửa xong / đã nhận sửa) mà Phân loại lỗi đã chuyển phần hư
  //   sang HỦY ⇒ trừ vào phần hủy + sửa phiếu PLL (`huyKcsTruHuyPll`). `pll` = null ⇒ đi đường cũ.
  const { kh, phieu: phieuPll, daXuLy } = await truHuyPll.docKeHoach(r);
  const pll = kh && kh.ap ? kh : null;
  if (kh && !kh.ap && N(r.sl_kcs_sua) - sua < daXuLy) {
    throw new AppError(`Phần sửa của lần KCS này đã được xử lý ở màn Sửa — hủy xác nhận Sửa trước (không trừ được vào phần hủy của phân loại lỗi: ${kh.ly_do})`,
      { status: 409, errorCode: 'CONSUMED_SUA' });
  }
  const truSua = pll ? pll.sua : sua;
  const truHuy = pll ? pll.huy : huy;
  const newDat = N(r.sl_kcs_dat) - dat;
  const newSua = N(r.sl_kcs_sua) - truSua;
  const newHuy = N(r.sl_kcs_huy) - truHuy;
  if (newDat < 0 || newSua < 0 || newHuy < 0) {
    throw new AppError('Không thể đảo sổ cái (số liệu đã đổi) — không hủy được lần KCS này', { status: 409, errorCode: 'LEDGER' });
  }
  // ⚠ Lượt kiểm một phần (mig 122): phần đạt nằm trên TEM 17 của lượt ⇒ kiểm + đảo cả tem đó.
  const temCon = dat > 0 ? await repo.temConCuaLuotKcs(kcsId) : null;
  if (temCon) {
    const slCon = N(temCon.sl_kcs_dat);
    if (slCon < dat) {
      throw new AppError('Không đủ số lượng trên tem 17 để đảo — không hủy được lần KCS này', { status: 409, errorCode: 'LEDGER' });
    }
    if (slCon - dat < N(temCon.sl_oqc_dat)) {
      throw new AppError(`Tem 17 ${temCon.ma_tem} của lần KCS này đã qua OQC — hủy xác nhận OQC trước`, { status: 409, errorCode: 'CONSUMED_OQC' });
    }
  }
  // Sau khi đảo, tem gốc vẫn phải đủ hàng cho phần OQC đã ghi. Phần đã tách sang tem con không còn ở tem gốc ⇒ phải trừ
  //   (thiếu là hủy được lượt chốt dù hàng của nó đã qua OQC, vì phần đạt của lượt tách vẫn nằm trong `sl_kcs_dat`).
  const tachMoi = N(r.sl_sua_tach) - (temCon ? dat : 0);
  if (newDat + N(r.sl_sua_dat) - tachMoi < N(r.sl_oqc_dat)) {
    throw new AppError('Phần đạt của lần KCS này đã đi tiếp OQC — hủy xác nhận OQC trước', { status: 409, errorCode: 'CONSUMED_OQC' });
  }
  if (newSua < N(r.sl_sua_dat) + N(r.sl_sua_huy)) {
    throw new AppError('Phần sửa của lần KCS này đã được xử lý ở màn Sửa — hủy xác nhận Sửa trước', { status: 409, errorCode: 'CONSUMED_SUA' });
  }
  await withTransaction(async (client) => {
    // Trừ vào phần hủy PLL: khóa tem + kiểm lại kế hoạch trên số vừa khóa rồi mới ghi phiếu (lệch ⇒ `DA_DOI`, không ghi gì).
    if (pll) await truHuyPll.apDungPhieuTx(client, { r, luot: { sua, huy }, kh: pll, phieu: phieuPll, actorId });
    await repo.addKcsLedger(client, r.tem_id, { dat: -dat, sua: -truSua, huy: -truHuy, chenh: -chenh }, actorId);
    if (temCon) {
      await repo.congKcsTach(client, r.tem_id, -dat, actorId);
      await repo.congSlTemCon(client, temCon.id, -dat, actorId);
      await repo.huyTemConNeuRong(client, temCon.id, actorId);
    }
    await repo.recomputeTemStageMany(client, [r.tem_id, temCon && temCon.id].filter(Boolean), actorId);
  });
  // `tem_con_id` = tem 17 vừa đảo cùng lượt (null = phần đạt nằm ở tem gốc) — để MỞ LẠI bật đúng tem đó (25/11/2026).
  await repo.logCancelQc('kcs', kcsId, r.tem_id, r.ma_tem, lyDo, actorId,
    { tem_con_id: temCon ? temCon.id : null, ...(pll ? truHuyPll.vetHuy(pll, phieuPll) : {}) });
  // Tem công đoạn kia bị ẩn do lượt này (06/12/2026) ⇒ xét lại: đợt không còn lượt KCS sống của công đoạn này ⇒ nhả về KCS.
  //   Chạy SAU dấu hủy (luật đọc `HUY_XAC_NHAN`); lỗi không làm hỏng việc hủy (admin vẫn Mở lại tay được).
  try {
    await withTransaction((client) => anKcs.xetLaiTx(client, { kcsIds: [kcsId], actorId, lyDo: `Hủy xác nhận KCS: ${lyDo || ''}`.trim() }));
  } catch (e) { console.error(`[an-kcs-cong-doan] xét lại sau hủy KCS ${kcsId} lỗi: ${e.message}`); }
  // Báo ERP hủy phiếu kiểm phẩm của lượt này theo IDMES — chạy ngầm (14/10/2026, `utils/erpHuy.js`).
  //   Trừ vào phần hủy PLL ⇒ gửi lại PLL cùng IDMES TRƯỚC rồi mới báo hủy (tuần tự, vẫn ngầm).
  if (pll) {
    truHuyPll.guiErpSau({ r, kh: pll, lyDo, actorId })
      .catch((e) => console.error(`[huy-kcs-tru-huy-pll] ✗ ERP ${kcsId}: ${e.message}`));
  } else erpHuy.baoHuyNgam('KCS', kcsId, { lyDo, actorId, maHien: r.ma_tem });
  // Lượt kiểm một phần đã gửi SK6 cho tem 17 (08/11/2026, dòng Lịch sử `ten_bang='sua'` mang id LƯỢT KCS) ⇒ báo hủy cả
  //   phiếu đó; lượt chưa từng gửi SK6 thì `baoHuy` không gọi gì.
  if (temCon) erpHuy.baoHuyNgam('SUA', kcsId, { lyDo, actorId, maHien: temCon.ma_tem || r.ma_tem });
  await tracking.moveByTem(r.tem_id, 'KIEM', actorId);
  sockets.emit('quality:updated', { temId: r.tem_id, stage: 'KCS', huy: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: r.tem_id, ma_tem: r.ma_tem };
}

async function cancelSua(suaId, lyDo, actorId) {
  const r = await repo.getCancelSuaRow(suaId);
  if (!r) throw new AppError('Bản ghi Sửa không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (r.da_huy) throw new AppError('Lần xác nhận này đã bị hủy', { status: 409, errorCode: 'ALREADY' });
  const dat = N(r.so_luong_sua_dat);
  const huy = N(r.so_luong_sua_huy);
  const newDat = N(r.sl_sua_dat) - dat;
  const newHuy = N(r.sl_sua_huy) - huy;
  if (newDat < 0 || newHuy < 0) {
    throw new AppError('Không thể đảo sổ cái (số liệu đã đổi) — không hủy được lần Sửa này', { status: 409, errorCode: 'LEDGER' });
  }
  if (N(r.sl_kcs_dat) + newDat < N(r.sl_oqc_dat)) {
    throw new AppError('Phần sửa đạt của lần này đã đi tiếp OQC — hủy xác nhận OQC trước', { status: 409, errorCode: 'CONSUMED_OQC' });
  }
  // ⚠⚠ ĐẢO CẢ TEM CON (mig 091) — phần sửa đạt đã được TÁCH sang tem 17 riêng, nên hủy lần sửa mà
  //   chỉ trừ `sl_sua_dat` của tem gốc là **để lại số lượng mồ côi trên tem con** (vẫn nằm ở OQC).
  //   Guard đọc NGOÀI transaction (chỉ SELECT) rồi kiểm hết trước khi ghi bất cứ thứ gì.
  let temCon = null;
  if (dat > 0) {
    // ⚠⚠⚠ TỪ MIG 100 một tem gốc có NHIỀU tem con ⇒ phải trừ ngược vào ĐÚNG tem con của lượt này
    //   (`sua.tem_con_id`). Lấy `getTemConCuaGoc` như trước sẽ trừ nhầm sang tem con MỚI NHẤT —
    //   sổ cái tổng vẫn "cân" nên KHÔNG AI PHÁT HIỆN, chỉ là số lượng nằm sai tem, in nhãn sai lô.
    // ⚠ Dòng CŨ (`tem_con_id` NULL: lượt trước mig 100, hoặc môi trường chưa chạy migration) thì lùi
    //   về cách cũ — lúc đó mỗi tem gốc vốn chỉ có 1 tem con nên không mập mờ.
    temCon = r.tem_con_id
      ? await repo.getTemConById(r.tem_con_id)
      : await repo.getTemConCuaGoc(r.tem_id);
    // ⚠ (19/10/2026) Lượt sửa CŨ trước mig 091: KHÔNG có tem con và tem gốc chưa tách (`sl_sua_tach` < SL đạt của lượt)
    //   ⇒ hàng sửa đạt nằm luôn trên tem gốc ⇒ chỉ đảo tem gốc như trước mig 091 (guard OQC của tem gốc ở trên vẫn giữ).
    //   Bản cũ ném "không tìm thấy tem 17" ⇒ 4 lượt trên prod (đo 19/10) không hủy được.
    const kieuCu = !temCon && !r.tem_con_id && N(r.sl_sua_tach) < dat;
    if (!kieuCu) {
      const slCon = N(temCon && temCon.sl_kcs_dat);
      if (!temCon || slCon < dat) {
        throw new AppError('Không tìm thấy đủ số lượng trên tem sửa (17) để đảo — không hủy được lần Sửa này',
          { status: 409, errorCode: 'LEDGER' });
      }
      if (slCon - dat < N(temCon.sl_oqc_dat)) {
        throw new AppError('Tem sửa (17) của lần này đã qua OQC — hủy xác nhận OQC trước', { status: 409, errorCode: 'CONSUMED_OQC' });
      }
    }
  }
  await withTransaction(async (client) => {
    await repo.addSuaLedger(client, r.tem_id, { dat: -dat, huy: -huy }, actorId);
    if (dat > 0 && temCon) {
      await repo.congSuaTach(client, r.tem_id, -dat, actorId);
      await repo.congSlTemCon(client, temCon.id, -dat, actorId);
      await repo.huyTemConNeuRong(client, temCon.id, actorId); // hết sạch SL ⇒ tem 17 biến mất khỏi OQC
    }
    await repo.recomputeTemStageMany(client, [r.tem_id, temCon && temCon.id].filter(Boolean), actorId);
  });
  await repo.logCancelQc('sua', suaId, r.tem_id, r.ma_tem, lyDo, actorId, { tem_con_id: dat > 0 && temCon ? temCon.id : null });
  erpHuy.baoHuyNgam('SUA', suaId, { lyDo, actorId, maHien: r.ma_tem }); // báo ERP hủy phiếu sửa đạt của lượt này
  await tracking.moveByTem(r.tem_id, 'SUA', actorId);
  sockets.emit('quality:updated', { temId: r.tem_id, stage: 'SUA', huy: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: r.tem_id, ma_tem: r.ma_tem };
}

// ----- MỞ LẠI LƯỢT ĐÃ HỦY XÁC NHẬN KCS / SỬA (25/11/2026, người dùng: "kcs, phân loại lỗi, sửa khi hủy vẫn cho mở lại
//   được" — trang Hệ thống › Hủy lệnh xác nhận) -----
// Mở lại = ĐẢO ĐÚNG phép trừ của lần hủy (cùng công thức `cancelKcs` / `cancelSua`, số đọc từ CHÍNH lượt — lượt không bị
//   sửa khi hủy) + bật lại tem 17 của lượt (bị lần hủy đưa về 0 + HUY) + bỏ dấu hủy (`repo.boDauHuyQcTx`) + gửi lại ERP
//   CÙNG IDMES lần gửi thành công trước (proc ghi đè; chưa từng gửi ⇒ gửi như lượt mới). Lý do BẮT BUỘC.
// Chặn: phần hàng của lượt đã được kiểm / sửa lại bằng lượt khác (`con_kcs` / `con_sua` không đủ) · lượt tự hủy do OQC trả
//   về KCS · lượt kiểm lại đã dùng lại IDMES của lượt này · tem đã HỦY.
const loiMoLai = (msg, code, status = 409) => new AppError(msg, { status, errorCode: code });
const listMoLaiKcs = (q) => repo.listDaHuyQc('kcs', q);
const listMoLaiSua = (q) => repo.listDaHuyQc('sua', q);

// `gomErp` (24/12/2026, `phaninadmin/moLaiLuong`) = mảng nhận hàm gửi ERP để bên gọi gửi TUẦN TỰ; không truyền ⇒ gửi ngầm như cũ.
async function moLaiKcs(kcsId, lyDo, actorId, { gomErp = null } = {}) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw loiMoLai('Phải nhập lý do mở lại', 'NO_LY_DO', 422);
  const r = await repo.getCancelKcsRow(kcsId);
  if (!r) throw loiMoLai('Bản ghi KCS không tồn tại', 'NOT_FOUND', 404);
  if (!r.da_huy) throw loiMoLai('Lượt KCS này đang còn hiệu lực — không có gì để mở lại', 'CHUA_HUY');
  const dau = await repo.dauHuyQcMoiNhat('kcs', kcsId);
  const g = (dau && dau.gia_tri_moi) || {};
  if (g.nguon === 'OQC_TRA_VE_KCS') {
    throw loiMoLai('Lượt này tự hủy vì OQC trả về KCS (hàng đã quay lại chờ kiểm) — kiểm lại ở màn KCS, không mở lại', 'HUY_TU_DONG');
  }
  // Lượt hủy bằng cách trừ vào phần hủy của phiếu phân loại lỗi (11/12/2026) ⇒ đảo ngược không khớp phiếu PLL đã sửa.
  if (g.tru_huy_pll) {
    throw loiMoLai('Lượt này được hủy bằng cách trừ vào phần hủy của phiếu phân loại lỗi — không mở lại tự động; kiểm lại ở màn KCS rồi phân loại lỗi lại', 'TRU_HUY_PLL');
  }
  const temKhac = await repo.luotKhacDungIdMesKcs(kcsId);
  if (temKhac) {
    throw loiMoLai(`Lượt kiểm lại sau (tem ${temKhac}) đã dùng phiếu ERP của lượt này — hủy lượt đó trước rồi mới mở lại`, 'IDMES_DA_DUNG');
  }
  const dat = N(r.so_luong_dat);
  const sua = N(r.so_luong_kiem) - N(r.so_luong_dat) - N(r.so_luong_huy);
  const huy = N(r.so_luong_huy);
  const chenh = N(r.so_luong_chenh_lech) - mauTruTong(r);
  // Tem 17 mà lần hủy đã đảo: bản ghi từ 25/11/2026 nói rõ (`tem_con_id`, null = phần đạt ở tem gốc); lần hủy cũ hơn ⇒ tem 17
  //   sinh ra bởi lượt (lần hủy đưa nó về 0 + HUY — đo prod 25/11: 12/12 lượt đều vậy). Tem 17 còn số ⇒ không đoán, chặn.
  let temCon = null;
  if (dat > 0) {
    if (Object.prototype.hasOwnProperty.call(g, 'tem_con_id')) {
      temCon = g.tem_con_id ? await repo.getTemConById(g.tem_con_id) : null;
      if (g.tem_con_id && !temCon) throw loiMoLai('Không tìm thấy tem 17 của lượt này', 'KHONG_TEM_17');
    } else {
      temCon = await repo.temConTachCuaLuotKcs(kcsId);
      if (temCon && (N(temCon.sl_kcs_dat) !== 0 || N(temCon.sl_oqc_dat) !== 0 || N(temCon.sl_da_giao) !== 0)) {
        throw loiMoLai(`Tem 17 ${temCon.ma_tem} của lượt này còn số lượng — không mở lại tự động được`, 'TEM_17_LECH');
      }
    }
  }
  const canKiem = dat + sua + huy - chenh; // phần "chưa kiểm" của tem mà lượt chiếm lại
  await withTransaction(async (client) => {
    const dauHuy = await repo.boDauHuyQcTx(client, 'kcs', kcsId);
    if (!dauHuy) throw loiMoLai('Lượt này vừa được mở lại', 'DA_MO');
    const sd = await repo.getTemLedger(r.tem_id, { client, khoa: true });
    if (!sd || sd.trang_thai === 'HUY') throw loiMoLai(`Tem ${r.ma_tem} đã bị hủy — không mở lại được`, 'TEM_HUY');
    if (N(sd.con_kcs) < canKiem) {
      throw loiMoLai(`Tem ${r.ma_tem} chỉ còn ${N(sd.con_kcs)} pcs chưa kiểm, lượt này cần ${canKiem} — phần hàng đã được kiểm lại bằng lượt khác (hủy lượt đó trước)`, 'DA_KIEM_LAI');
    }
    await repo.addKcsLedger(client, r.tem_id, { dat, sua, huy, chenh }, actorId);
    if (temCon) {
      await repo.congKcsTach(client, r.tem_id, dat, actorId);
      await repo.congSlTemCon(client, temCon.id, dat, actorId); // tem 17 đang HUY ⇒ CHO_OQC
    }
    await repo.recomputeTemStageMany(client, [r.tem_id, temCon && temCon.id].filter(Boolean), actorId);
    await anKcs.anSauKcsTx(client, r.tem_id, { kcsId, nguon: 'MO_LAI_KCS', actorId }); // lượt sống lại ⇒ ẩn lại như KCS mới
    await repo.logMoLaiQcTx(client, 'kcs', kcsId, {
      tem_id: r.tem_id, ma_tem: r.ma_tem, ly_do: ly, huy_audit_id: dauHuy.id, huy_luc: dauHuy.thoi_gian,
      so: { dat, sua, huy, chenh }, tem_con_id: temCon ? temCon.id : null, ma_tem_17: temCon ? temCon.ma_tem : null,
    }, actorId);
  });
  // ERP: lượt từng gửi Sh6 thành công ⇒ gửi lại CÙNG IDMES (proc tạo lại phiếu đã bị báo hủy); chưa ⇒ gửi như lượt mới.
  const idMes = await repo.idMesGuiGanNhat('kcs', kcsId, kiemPhamErp.MA_API).catch(() => null);
  if (gomErp) gomErp.push({ ten: `KCS tem ${r.ma_tem}`, gui: () => kiemPhamErp.guiLaiTheoLuot(kcsId, actorId) });
  else if (idMes) kiemPhamErp.guiLaiSauMoLaiNgam(kcsId, actorId);
  else kiemPhamErp.guiNgam(kcsId, r.tem_id, { dat, hu: N(r.so_luong_loi), thieu: Math.max(0, -N(r.so_luong_chenh_lech)) }, actorId);
  await tracking.moveByTem(r.tem_id, 'KIEM', actorId);
  sockets.emit('quality:updated', { temId: r.tem_id, stage: 'KCS', moLai: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: r.tem_id, ma_tem: r.ma_tem, ma_tem_17: temCon ? temCon.ma_tem : null };
}

async function moLaiSua(suaId, lyDo, actorId, { gomErp = null } = {}) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw loiMoLai('Phải nhập lý do mở lại', 'NO_LY_DO', 422);
  const r = await repo.getCancelSuaRow(suaId);
  if (!r) throw loiMoLai('Bản ghi Sửa không tồn tại', 'NOT_FOUND', 404);
  if (!r.da_huy) throw loiMoLai('Lượt Sửa này đang còn hiệu lực — không có gì để mở lại', 'CHUA_HUY');
  const dau = await repo.dauHuyQcMoiNhat('sua', suaId);
  const g = (dau && dau.gia_tri_moi) || {};
  const dat = N(r.so_luong_sua_dat);
  const huy = N(r.so_luong_sua_huy);
  // Tem 17 (sửa đạt) mà lần hủy đã đảo: bản ghi từ 25/11/2026 (`tem_con_id`), cũ hơn ⇒ `sua.tem_con_id` của lượt (mig 100).
  //   Lượt cũ không neo tem 17 mà có sửa đạt ⇒ không biết tem nào, chặn (đo prod 25/11: 2 lượt như vậy đều không có sửa đạt).
  let temCon = null;
  if (dat > 0) {
    const id17 = Object.prototype.hasOwnProperty.call(g, 'tem_con_id') ? g.tem_con_id : r.tem_con_id;
    if (id17) {
      temCon = await repo.getTemConById(id17);
      if (!temCon) throw loiMoLai('Không tìm thấy tem 17 của lượt sửa này', 'KHONG_TEM_17');
    } else if (!Object.prototype.hasOwnProperty.call(g, 'tem_con_id')) {
      throw loiMoLai('Lượt sửa cũ chưa neo tem 17 — không mở lại tự động được', 'KHONG_MO_TU_DONG');
    }
  }
  await withTransaction(async (client) => {
    const dauHuy = await repo.boDauHuyQcTx(client, 'sua', suaId);
    if (!dauHuy) throw loiMoLai('Lượt này vừa được mở lại', 'DA_MO');
    const sd = await repo.getTemLedger(r.tem_id, { client, khoa: true });
    if (!sd || sd.trang_thai === 'HUY') throw loiMoLai(`Tem ${r.ma_tem} đã bị hủy — không mở lại được`, 'TEM_HUY');
    if (N(sd.con_sua) < dat + huy) {
      throw loiMoLai(`Tem ${r.ma_tem} chỉ còn ${N(sd.con_sua)} pcs chờ sửa, lượt này cần ${dat + huy} — phần đó đã được sửa lại bằng lượt khác / đã hủy tem sửa (xử lý cái đó trước)`, 'DA_SUA_LAI');
    }
    await repo.addSuaLedger(client, r.tem_id, { dat, huy }, actorId);
    if (dat > 0 && temCon) {
      await repo.congSuaTach(client, r.tem_id, dat, actorId);
      await repo.congSlTemCon(client, temCon.id, dat, actorId); // tem 17 đang HUY ⇒ CHO_OQC
    }
    await repo.recomputeTemStageMany(client, [r.tem_id, temCon && temCon.id].filter(Boolean), actorId);
    await repo.logMoLaiQcTx(client, 'sua', suaId, {
      tem_id: r.tem_id, ma_tem: r.ma_tem, ly_do: ly, huy_audit_id: dauHuy.id, huy_luc: dauHuy.thoi_gian,
      so: { dat, huy }, tem_con_id: temCon ? temCon.id : null, ma_tem_17: temCon ? temCon.ma_tem : null,
    }, actorId);
  });
  // ERP SK6 khi có sửa đạt HOẶC hủy (30/11/2026): từng gửi thành công ⇒ gửi lại CÙNG IDMES, chưa ⇒ gửi như lượt mới.
  if (dat > 0 || huy > 0) {
    const idMes = await repo.idMesGuiGanNhat('sua', suaId, suaDatErp.MA_API).catch(() => null);
    if (gomErp) {
      gomErp.push({ ten: `Sửa tem ${r.ma_tem}`, gui: () => suaDatErp.guiSuaDat(suaId, actorId, idMes ? { guiLai: true, idMes } : {}) });
    } else if (idMes) {
      suaDatErp.guiSuaDat(suaId, actorId, { guiLai: true, idMes })
        .catch((e) => console.error(`[gui-sua-dat] ✗ Gửi lại sau khi mở lại lượt sửa ${suaId}: ${e.message}`));
    } else suaDatErp.guiNgam(suaId, actorId);
  }
  await tracking.moveByTem(r.tem_id, 'SUA', actorId);
  sockets.emit('quality:updated', { temId: r.tem_id, stage: 'SUA', moLai: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: r.tem_id, ma_tem: r.ma_tem, ma_tem_17: temCon ? temCon.ma_tem : null };
}

async function cancelOqc(oqcId, lyDo, actorId) {
  const r = await repo.getCancelOqcRow(oqcId);
  if (!r) throw new AppError('Bản ghi OQC không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (r.da_huy) throw new AppError('Lần xác nhận này đã bị hủy', { status: 409, errorCode: 'ALREADY' });
  const nguonSua = r.nguon === 'SUA';
  // SL đã cộng vào "chờ giao" ở lần này = sl_qua_giao (mig 047). Dữ liệu cũ (null) suy theo công thức cũ.
  const oqcDatInc = r.sl_qua_giao != null && r.nguon != null
    ? N(r.sl_qua_giao)
    : N(r.so_luong_dat) + (r.cho_giao ? N(r.so_luong_loi) : 0);
  const newOqcDat = N(r.sl_oqc_dat) - oqcDatInc;
  if (newOqcDat < 0) {
    throw new AppError('Không thể đảo sổ cái (số liệu đã đổi) — không hủy được lần OQC này', { status: 409, errorCode: 'LEDGER' });
  }
  if (newOqcDat < N(r.sl_da_giao)) {
    throw new AppError('Phần OQC đạt của lần này đã được GIAO — không thể hủy xác nhận OQC', { status: 409, errorCode: 'DELIVERED' });
  }
  // Nguồn SỬA: đảm bảo không âm sl_oqc_dat_sua khi đảo.
  if (nguonSua && N(r.sl_oqc_dat_sua) - oqcDatInc < 0) {
    throw new AppError('Không thể đảo sổ cái nguồn sửa — không hủy được lần OQC này', { status: 409, errorCode: 'LEDGER' });
  }
  await withTransaction(async (client) => {
    if (oqcDatInc > 0) await repo.addOqcLedger(client, r.tem_id, -oqcDatInc, actorId, nguonSua);
    await repo.recomputeTemStage(client, r.tem_id, actorId);
  });
  await repo.logCancelQc('oqc', oqcId, r.tem_id, r.ma_tem, lyDo, actorId);
  // Lần trả về chỉ ghi nhận kèm lượt này (03/12/2026) đi theo lượt ⇒ đổi sang 'OQC_GN_HUY' (không còn đếm).
  await repo.huyGhiNhanTraVeCuaLuot(oqcId, actorId).catch((e) => console.error(`[oqc] ✗ hủy ghi nhận trả về: ${e.message}`));
  erpHuy.baoHuyNgam('OQC', oqcId, { lyDo, actorId, maHien: r.ma_tem }); // báo ERP hủy phiếu OQC của lượt này
  await tracking.moveByTem(r.tem_id, 'OQC', actorId);
  sockets.emit('quality:updated', { temId: r.tem_id, stage: 'OQC', huy: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: r.tem_id, ma_tem: r.ma_tem };
}

// MỞ LẠI LƯỢT OQC ĐÃ HỦY XÁC NHẬN (24/12/2026) — đảo đúng phép trừ của `cancelOqc`. ERP QO6: từng gửi thành công ⇒ gửi lại cùng
//   IDMES + ngày giờ lần trước (`caidatapi/guiLai`), chưa ⇒ gửi như lượt mới.
async function moLaiOqc(oqcId, lyDo, actorId, { gomErp = null } = {}) {
  const ly = String(lyDo || '').trim();
  if (!ly) throw loiMoLai('Phải nhập lý do mở lại', 'NO_LY_DO', 422);
  const r = await repo.getCancelOqcRow(oqcId);
  if (!r) throw loiMoLai('Bản ghi OQC không tồn tại', 'NOT_FOUND', 404);
  if (!r.da_huy) throw loiMoLai('Lượt OQC này đang còn hiệu lực — không có gì để mở lại', 'CHUA_HUY');
  const nguonSua = r.nguon === 'SUA';
  const sl = r.sl_qua_giao != null && r.nguon != null
    ? N(r.sl_qua_giao)
    : N(r.so_luong_dat) + (r.cho_giao ? N(r.so_luong_loi) : 0);
  await withTransaction(async (client) => {
    const dauHuy = await repo.boDauHuyQcTx(client, 'oqc', oqcId);
    if (!dauHuy) throw loiMoLai('Lượt này vừa được mở lại', 'DA_MO');
    const sd = await repo.getTemLedger(r.tem_id, { client, khoa: true });
    if (!sd || sd.trang_thai === 'HUY') throw loiMoLai(`Tem ${r.ma_tem} đã bị hủy — không mở lại được`, 'TEM_HUY');
    const con = N(nguonSua ? sd.con_oqc_sua : sd.con_oqc_kcs);
    if (con < sl) {
      throw loiMoLai(`Tem ${r.ma_tem} chỉ còn ${con} pcs chờ OQC, lượt này cần ${sl} — phần đó đã được kiểm lại bằng lượt khác (hủy lượt đó trước)`, 'DA_KIEM_LAI');
    }
    if (sl > 0) await repo.addOqcLedger(client, r.tem_id, sl, actorId, nguonSua);
    await repo.recomputeTemStage(client, r.tem_id, actorId);
    await repo.moLaiGhiNhanTraVeTx(client, oqcId, actorId);
    await repo.logMoLaiQcTx(client, 'oqc', oqcId,
      { tem_id: r.tem_id, ma_tem: r.ma_tem, ly_do: ly, huy_audit_id: dauHuy.id, huy_luc: dauHuy.thoi_gian, so: { qua_giao: sl } }, actorId);
  });
  if (sl > 0) {
    const gui = async () => {
      const dong = await repo.dongGuiErpCuoi('oqc', oqcId, oqcErp.MA_API);
      return dong ? require('../caidatapi/guiLai').guiLai(oqcErp.MA_API, dong, actorId, { giuNgayGio: true }) : oqcErp.guiOqc(oqcId, actorId);
    };
    if (gomErp) gomErp.push({ ten: `OQC tem ${r.ma_tem}`, gui });
    else gui().catch((e) => console.error(`[gui-oqc] ✗ Gửi lại sau khi mở lại lượt OQC ${oqcId}: ${e.message}`));
  }
  await tracking.moveByTem(r.tem_id, 'OQC', actorId);
  if (sl > 0) await tracking.moveByTem(r.tem_id, 'FINISH', actorId);
  sockets.emit('quality:updated', { temId: r.tem_id, stage: 'OQC', moLai: true });
  sockets.emit('dashboard:refresh', {});
  return { tem_id: r.tem_id, ma_tem: r.ma_tem, qua_giao: sl };
}

// Hành trình 1 tem (gộp KCS/Sửa/OQC/Giao) — cho panel "Hành trình theo tem".
async function temHanhTrinh(temId) {
  const tem = await repo.getTemLedger(temId);
  if (!tem) throw new AppError('Tem không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  const rows = await repo.temTimeline(temId);
  // Chữ từng bước theo đúng điều xưởng cần đọc (15/12/2026): In SL · Kiểm/Đạt/Hư/Hủy/Dư/Thiếu · Sửa/Đạt/Hủy ·
  //   OQC bốc mẫu/kết quả/tổng qua giao · Giao SL + phiếu. Thứ tự + giờ do `repo.temTimeline`.
  const fmt = (v) => q0(v).toLocaleString('vi-VN');
  const TT_PHIEU = { DA_GIAO: 'Đã giao', TAO: 'Chờ xác nhận giao', HUY: 'Phiếu đã hủy' };
  const events = rows.map((r) => {
    const n = (v) => q0(v);
    let chi_tiet = '';
    if (r.loai === 'IN') {
      chi_tiet = `SL in ${fmt(r.n1)}` + (r.txt ? ` · tem gốc ${r.txt}` : '');
    } else if (r.loai === 'KCS') {
      const cl = n(r.n5);
      chi_tiet = [`Kiểm ${fmt(r.n1)}`, `Đạt ${fmt(r.n2)}`, n(r.n3) ? `Hư (chờ sửa) ${fmt(r.n3)}` : null,
        `Hủy ${fmt(r.n4)}`, cl > 0 ? `Dư ${fmt(cl)}` : null, cl < 0 ? `Thiếu ${fmt(-cl)}` : null].filter(Boolean).join(' · ');
    } else if (r.loai === 'SUA') {
      chi_tiet = `Sửa ${fmt(r.n1)} · Đạt ${fmt(r.n2)}` + (n(r.n3) ? ` · Hủy ${fmt(r.n3)}` : '');
    } else if (r.loai === 'OQC') {
      const [kq, nguon] = String(r.txt || '').split('|');
      const dat = kq === 'DAT';
      chi_tiet = [`Bốc mẫu ${fmt(r.n1)}`, `Mẫu đạt ${fmt(r.n2)}`, dat ? 'Kết quả: ĐẠT' : 'Kết quả: KHÔNG ĐẠT',
        r.n4 != null ? `Tổng qua giao bán hàng ${fmt(r.n4)}${!dat && n(r.n5) ? ' (giao ngoại lệ)' : ''}` : null,
        nguon === 'SUA' ? 'nguồn Sửa' : null].filter(Boolean).join(' · ');
    } else if (r.loai === 'GIAO') {
      const [phieu, tt, nguon] = String(r.txt || '').split('|');
      chi_tiet = [`SL giao ${fmt(r.n1)}`, phieu ? `Phiếu ${phieu}` : null, TT_PHIEU[tt] || tt || null,
        nguon === 'SUA' ? 'nguồn Sửa' : null].filter(Boolean).join(' · ');
    }
    return { loai: r.loai, tg: r.tg, nguoi: r.nguoi || '—', so_luong: n(r.n1), chi_tiet };
  });
  return {
    tem: {
      tem_id: tem.id, ma_tem: tem.ma_tem, so_luong: tem.so_luong, trang_thai: tem.trang_thai,
      con_kcs: tem.con_kcs, con_sua: tem.con_sua, con_oqc: tem.con_oqc, con_giao: tem.con_giao,
    },
    events,
  };
}

// ----- Danh sách "đã hoàn thành" theo ngày (cho DonePanel bên trái) -----
// Lượt kiểm một phần (mig 122): sidebar hiện + tìm theo mã tem 17 của lượt, giữ mã tem 15 ở `ma_tem_goc`.
async function kcsDone(date) {
  const rows = await repo.temDoneByDate('kcs', date);
  // Badge công đoạn (phần in 2 công đoạn) ở cột Code phần — `ganCongDoan` (30/11/2026).
  return ganCongDoan(rows.map((r) => (r.ma_tem_17 ? { ...r, ma_tem_goc: r.ma, ma: r.ma_tem_17 } : r)));
}
// Kèm trạng thái gửi ERP sửa đạt (`erp_sua_dat`: 'OK' | 'LOI' | null) của TỪNG lượt — nguồn cho nút
// "Gửi lại ERP" ở sidebar. Lỗi đọc trạng thái bị NUỐT: đây là thông tin thêm, không được chặn sidebar.
async function suaDone(date) {
  const rows = await repo.temDoneByDate('sua', date);
  try {
    const tt = await suaDatErp.trangThaiGui(rows.map((r) => r.sua_id));
    rows.forEach((r) => { r.erp_sua_dat = tt[String(r.sua_id)] || null; });
  } catch (e) { /* bỏ qua */ }
  return ganCongDoan(rows);
}

// NÚT "GỬI LẠI ERP" cho 1 lượt sửa đạt (bài học 20/09: chiều đẩy nuốt lỗi thì phải có đường đẩy lại).
// ⚠ Khác nhánh ngầm: CÓ `await` và trả lỗi cho người bấm. Đã gửi thành công ⇒ 409, KHÔNG gửi lần hai
//   (proc ERP ghi trùng lượt sửa là sai số liệu mà không ai báo).
async function guiLaiErpSua(suaId, actorId) {
  const kq = await suaDatErp.guiSuaDat(suaId, actorId);
  if (kq.ok && kq.ly_do === 'DA_GUI') {
    throw new AppError('Lượt sửa này đã gửi ERP thành công — không gửi lại', { status: 409, errorCode: 'DA_GUI' });
  }
  if (kq.ok) return { ok: true };
  const LY_DO = {
    NOT_FOUND: ['Lượt sửa không tồn tại', 404],
    DA_HUY: ['Lượt sửa này đã bị hủy xác nhận', 409],
    KHONG_SUA_DAT: ['Lượt sửa không có SL sửa đạt lẫn sửa hủy — không có gì để gửi', 409],
    KHONG_TEM_17: ['Không tìm thấy tem 17 của lượt sửa', 409],
    KHONG_DU_LIEU: ['Không đọc được dữ liệu tem 17', 409],
    API_DANG_TAT: ['API "Gửi sửa đạt sang ERP" đang TẮT ở Hệ thống › Cài đặt API', 409],
  };
  const [msg, status] = LY_DO[kq.ly_do] || [`ERP báo lỗi: ${kq.error || 'không rõ'}`, 502];
  throw new AppError(msg, { status, errorCode: kq.ly_do || 'ERP_LOI' });
}
// + `day_chuyen` (MTD · Banin · RB · MT · LG · MEP) theo loại chuyền — cùng luật nhóm của Báo cáo sản xuất (`nhomCuaLoai`)
//   cho cột "Dây chuyền" của Excel "DANH SÁCH KIỂM TRA CHẤT LƯỢNG ĐẦU RA" (14/10/2026).
async function oqcDone(date) {
  const rows = await repo.temDoneByDate('oqc', date);
  const { nhomCuaLoai, NHOM } = require('../../utils/baoCaoSanXuat');
  const nhan = Object.fromEntries(NHOM.map((n) => [n.key, n.label]));
  rows.forEach((r) => {
    const k = nhomCuaLoai(r.ma_loai_chuyen);
    r.day_chuyen = r.ma_loai_chuyen ? (nhan[k] || 'Khác') : null;
  });
  return ganCongDoan(rows);
}
async function inlineDone(date) { return repo.inlineDoneByDate(date); }

// Ghi NGƯỜI SỬA cho các lượt sửa được chọn (nhập ở modal In tem của trang Sửa, mig 080).
// Nhận NHIỀU dòng 1 lượt vì mỗi lần in được tối đa 2 tem (tờ decal 2-up).
// ⚠ Tên là BẮT BUỘC (in lên tem thì phải có gì mà in); `nguoiSuaId` tùy chọn — người sửa khoán chưa
//   có tài khoản thì chỉ có tên.
async function luuNguoiSua(items, actorId) {
  const ds = (Array.isArray(items) ? items : []).filter((x) => x && x.suaId);
  if (!ds.length) throw new AppError('Chưa chọn lượt sửa nào', { status: 422, errorCode: 'NO_ITEM' });
  const thieuTen = ds.find((x) => !String(x.nguoiSua || '').trim());
  if (thieuTen) throw new AppError('Nhập tên người sửa cho mọi dòng trước khi in', { status: 422, errorCode: 'NO_NGUOI_SUA' });

  const daGhi = [];
  for (const x of ds) {
    const ok = await repo.setNguoiSua(x.suaId, {
      nguoiSuaId: x.nguoiSuaId || null,
      nguoiSua: String(x.nguoiSua).trim(),
    }, actorId);
    if (ok === false) {
      throw new AppError('Chưa chạy migration 080 nên chưa lưu được người sửa', { status: 409, errorCode: 'THIEU_MIGRATION_080' });
    }
    if (ok) daGhi.push(x.suaId);
  }
  return { so_dong: daGhi.length };
}

// Ghi NGƯỜI KIỂM cho các lượt KCS được in (modal In tem của sidebar "Đã hoàn thành" màn KCS, 03/11/2026).
// Tên BẮT BUỘC (cùng luật người sửa); `nguoiKiemId` tùy chọn — người chưa có tài khoản thì chỉ có tên.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NGUOI_KIEM_TOI_DA = 150;
async function luuNguoiKiemKcs(items, actorId) {
  const ds = Array.isArray(items) ? items : [];
  if (!ds.length) throw new AppError('Chưa chọn lượt KCS nào', { status: 422, errorCode: 'NO_ITEM' });
  const theoLuot = new Map();
  ds.forEach((x) => {
    const kcsId = String(x?.kcsId || '');
    if (!UUID_RE.test(kcsId)) throw new AppError('Lượt KCS không hợp lệ', { status: 422, errorCode: 'KCS_ID_SAI' });
    theoLuot.set(kcsId, { kcsId, ...chuanNguoiKiem(x?.nguoiKiem, x?.nguoiKiemId, 'Nhập tên người kiểm cho mọi dòng trước khi in') });
  });
  const dong = [...theoLuot.values()];
  const kq = await repo.luuNguoiKiemKcs(dong, actorId);
  if (kq.ton_tai !== dong.length) throw new AppError('Có lượt KCS không còn tồn tại — tải lại danh sách', { status: 404, errorCode: 'NOT_FOUND' });
  // ⚠ 19/11/2026: IN TEM 17 KHÔNG còn gửi SK6 — tem 17 của lượt KCS đã báo ERP bằng chính phiếu Sh6 lúc xác nhận
  //   (`kiemPhamErp` gửi tem 17 ở `Barcode17`). Giữ khóa `gui_erp_tem_17` rỗng cho FE cũ.
  // 09/11/2026: Sh6 mang NGƯỜI KIỂM ⇒ đổi tên ở đây sau khi Sh6 đã gửi thì gửi lại phiếu cùng IDMES (ngầm). Chưa từng gửi
  //   thành công ⇒ thôi (lần gửi / gửi lại sau tự đọc tên mới).
  for (const kcsId of kq.doi || []) kiemPhamErp.guiLaiNguoiKiemNgam(kcsId, actorId);
  return { so_dong: dong.length, da_ghi: kq.da_ghi, gui_erp_tem_17: [], gui_lai_sh6: (kq.doi || []).length };
}

// ----- QC IN-LINE (kiểm tại chuyền — phiếu đang chạy) -----
async function listInlineCandidates(search) { return repo.listInlineCandidates({ search }); }
async function listLoaiLoi() { return repo.listLoaiLoiActive(); }

async function recordQcInline(phieuId, body, actorId) {
  const phieu = await repo.getPhieuRun(phieuId);
  if (!phieu) throw new AppError('Phiếu sản xuất không tồn tại', { status: 404, errorCode: 'NOT_FOUND' });
  if (phieu.trang_thai !== 'DANG_CHAY') {
    throw new AppError('Chỉ QC in-line phiếu đang chạy', { status: 409, errorCode: 'WRONG_STAGE' });
  }
  const soLuongMau = num(body.soLuongMau);
  const soLuongLoi = num(body.soLuongLoi);
  if (soLuongMau <= 0) throw new AppError('Nhập số lượng mẫu kiểm', { status: 422, errorCode: 'INVALID_QTY' });
  if (soLuongLoi > soLuongMau) throw new AppError('SL mẫu lỗi không vượt SL mẫu kiểm', { status: 422, errorCode: 'INVALID_QTY' });
  const ketQua = body.ketQua === 'KHONG_DAT' ? 'KHONG_DAT' : 'DAT';
  const loiList = Array.isArray(body.loi) ? body.loi.filter((x) => x && x.loaiLoiId) : [];

  const lanKiem = await repo.nextInlineRound(phieuId);
  await withTransaction(async (client) => {
    const qcId = await repo.insertQcInline(client, {
      phieuId, lenhId: phieu.lenh_san_xuat_id, lanKiem, soLuongMau, soLuongLoi, ketQua,
      nguyenNhan: body.nguyenNhan, khacPhuc: body.khacPhuc, ghiChu: body.ghiChu,
    }, actorId);
    for (const l of loiList) {
      await repo.insertQcInlineLoi(client, qcId, { loaiLoiId: l.loaiLoiId, soLuong: l.soLuong, ghiChu: l.ghiChu }, actorId);
    }
  });
  sockets.emit('quality:updated', { phieuId, stage: 'QC_INLINE', ketQua });
  return { phieu_id: phieuId, lan_kiem: lanKiem, ket_qua: ketQua };
}

async function inlineHistory(date) {
  const rows = await repo.inlineHistoryByDate(date);
  return ganThongTinPhanIn(rows.map((r) => ({
    tg: r.tg, nguoi: r.nguoi || '—',
    hanh_dong: `QC in-line${r.ket_qua ? ' · ' + (r.ket_qua === 'DAT' ? 'Đạt' : 'Không đạt') : ''}`,
    doi_tuong: `${r.ma_phan || r.ma_phieu_san_xuat || ''}`, ma_phan: r.ma_phan || '',
    chi_tiet: [
      `Mẫu ${q0(r.so_luong_mau)} · Lỗi ${q0(r.so_luong_loi)}`,
      r.loi_list ? `Loại: ${r.loi_list}` : null,
      r.nguyen_nhan ? `NN: ${r.nguyen_nhan}` : null,
      r.khac_phuc ? `KP: ${r.khac_phuc}` : null,
    ].filter(Boolean).join(' · '),
  })));
}

// ----- DANH MỤC LỖI -----
async function listLoaiLoiAll(search) { return repo.listLoaiLoiAll(search || ''); }

async function createLoaiLoi(body, actorId) {
  if (!body.maLoi || !body.tenLoi) throw new AppError('Nhập mã lỗi và tên lỗi', { status: 422, errorCode: 'MISSING' });
  const id = await repo.insertLoaiLoi({ maLoi: body.maLoi.trim(), tenLoi: body.tenLoi.trim(), nhomLoi: body.nhomLoi }, actorId);
  return { id };
}

async function updateLoaiLoi(id, body, actorId) {
  if (!body.tenLoi) throw new AppError('Nhập tên lỗi', { status: 422, errorCode: 'MISSING' });
  await repo.updateLoaiLoi(id, { tenLoi: body.tenLoi.trim(), nhomLoi: body.nhomLoi }, actorId);
  return { id };
}

async function toggleLoaiLoi(id, active, actorId) {
  await repo.setLoaiLoiActive(id, !!active, actorId);
  return { id };
}

// ----- DANH MỤC TRƯỜNG HỢP GIAO ĐẶC BIỆT -----
async function listGiaoDacBiet() { return repo.listGiaoDacBietActive(); }
async function listGiaoDacBietAll(search) { return repo.listGiaoDacBietAll(search || ''); }

async function createGiaoDacBiet(body, actorId) {
  if (!body.ma || !body.ten) throw new AppError('Nhập mã và tên trường hợp', { status: 422, errorCode: 'MISSING' });
  const id = await repo.insertGiaoDacBiet({ ma: body.ma.trim().toUpperCase(), ten: body.ten.trim() }, actorId);
  return { id };
}

async function updateGiaoDacBiet(id, body, actorId) {
  if (!body.ten) throw new AppError('Nhập tên trường hợp', { status: 422, errorCode: 'MISSING' });
  await repo.updateGiaoDacBiet(id, { ten: body.ten.trim() }, actorId);
  return { id };
}

async function toggleGiaoDacBiet(id, active, actorId) {
  await repo.setGiaoDacBietActive(id, !!active, actorId);
  return { id };
}

module.exports = {
  listKcsCandidates, tonChuaKiemKcs, recordKcs, gopTem, listSuaCandidates, recordSua, listOqcCandidates, recordOqc,
  listCancelKcs, listCancelSua, listCancelOqc, cancelKcs, cancelSua, cancelOqc,
  listMoLaiKcs, listMoLaiSua, moLaiKcs, moLaiSua, moLaiOqc,
  listTemSuaCancelable, listTemSuaDeleted, huyTemSua, moTemSua,
  kcsHistory, suaHistory, oqcHistory, temHanhTrinh,
  kcsDone, suaDone, oqcDone, inlineDone, luuNguoiSua, luuNguoiKiemKcs, guiLaiErpSua,
  listInlineCandidates, listLoaiLoi, recordQcInline, inlineHistory,
  listLoaiLoiAll, createLoaiLoi, updateLoaiLoi, toggleLoaiLoi,
  listGiaoDacBiet, listGiaoDacBietAll, createGiaoDacBiet, updateGiaoDacBiet, toggleGiaoDacBiet,
  returnOqcToKcs, qcTraVeHistory, traVeDanhSach, ghiNhanTraVeLuotOqc,
};

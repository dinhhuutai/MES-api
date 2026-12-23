'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỢI Ý GIỜ RELEASE 1 — KHU MÁY (22/12/2026, người dùng: "khi nhập SL release, ngày, chuyền rồi thì cho tự động chọn giờ bắt đầu
//   với kết thúc và định mức luôn, tự động xếp vào lịch trống gần nhất (sát giờ trống nhất)"; chốt: CHỈ tự tính cho khu Máy —
//   chuyền khác không có định mức chuẩn ⇒ `ap_dung: false`, FE để người lập tự nhập).
// Dùng lại đúng dữ liệu + luật của Kế hoạch tự động (KHÔNG có bộ luật thứ hai):
//   · Định mức SP/giờ của phần in trên máy = `kehoachtudong.service.dinhMucCua` (thông số HSKT nhập tay / ERP ⇒ định mức kế hoạch
//     gần nhất cùng phim). Người lập đã gõ định mức ⇒ dùng số đó.
//   · Thời gian in = SL ÷ định mức (làm tròn lên 5 phút), chỉ chạy trong giờ CA của khu Máy (`utils/ca.cuaSoCa`), trừ `nghi_ca` phút
//     cuối mỗi ca (gương FE `xepLich.lamTrongCa`).
//   · Máy BẬN = lịch dự báo `lichBan.tinhKhoang` (gương lịch Kế hoạch tự động: phần rớt ca của lệnh đang chạy sang ca sau, kế hoạch phía
//     sau dời theo, lệnh đã Chạy hoàn tất chỉ tới tem cuối) + kế hoạch tạm + các dòng ĐANG NHẬP trong cùng modal Release 1 nhiều dòng
//     (`them` = cùng máy, `khac` = máy Máy khác).
//   · Giữa 2 phần in chừa phút dọn máy (riêng từng máy nếu có `nghi_phan_in_may`) — 0 khi in NỐI TIẾP được.
//   · SỐ MÁY CHẠY CÙNG LÚC (23/12/2026): suốt thời gian in của khối, số MÁY KHÁC đang in phải < `so_chuyen` (Cài đặt Kế hoạch tự động, số tổ
//     thợ) ⇒ máy trống mà đã đủ máy chạy thì lùi tới khi có máy xong; trả `cho_tho` để FE nói rõ vì sao lùi.
//   · Chọn giờ bắt đầu SỚM NHẤT trong các ca của NGÀY KH (không trước bây giờ) thỏa cả hai điều trên. Không có ⇒ trả `ly_do`, không gợi ý.
// Giờ trả về là GIỜ LƯU (như ô giờ của Release 1: ngày KH + HH:MM; ca đêm tuần 'TRUOC' ⇒ `gioThatSangLuu`). KT < BĐ ⇒ BE ghi qua đêm.
// ─────────────────────────────────────────────────────────────────────────────

const { congNgayIso, cuaSoCa, gioLuuSangThat, gioThatSangLuu, phutTuGio, gioTuPhut: gioTu } = require('../../utils/ca');
const planningRepo = require('../planning/planning.repository');
const repo = require('./kehoachtudong.repository');
const lich = require('./lichBan');

const LOAI = 'MAY';
const LAM_TRON = 5;
const SO_NGAY = 14; // khung ca dự báo, như lịch Kế hoạch tự động
// Làm `can` phút kể từ `tu`, chỉ trong các đoạn chạy (`doan` = [{ bd, kt }] đã trừ nghỉ cuối ca, xếp tăng) → { bd, kt } | null.
function lamTrongCa(tu, can, doan) {
  let con = can; let bd = null;
  for (const d of doan) {
    if (d.kt <= tu) continue;
    const s = Math.max(tu, d.bd);
    if (bd == null) bd = s;
    const lay = Math.min(con, d.kt - s);
    con -= lay;
    if (con <= 0) return { bd, kt: s + lay };
  }
  return null;
}

/**
 * @param {object} o { chuyenId, ngay 'YYYY-MM-DD', soLuong, dotVaiIds[], dinhMuc? (người lập gõ),
 *                     them?: [{ bd, kt (giờ lưu 'YYYY-MM-DDTHH:mm'), kich_vai, kich_phim, mau_in, phan_in_id }] — dòng cùng máy
 *                     khac?: ['M4 2026-12-23T06:00 09:00'] — dòng ở máy khác (mã máy · giờ BĐ lưu · giờ KT), dạng ngắn cho nhẹ gói gửi }
 */
async function goiYGioRelease1({ chuyenId, ngay, soLuong, dotVaiIds = [], dinhMuc = null, them = [], khac = [] }) {
  const svc = require('./kehoachtudong.service'); // muộn: service nạp planning.service (vòng require)
  const may0 = await repo.listMay();
  const may = may0.find((m) => m.id === String(chuyenId));
  if (!may) return { ap_dung: false, ly_do: 'Chỉ tự xếp giờ cho chuyền khu Máy' };
  const sl = Math.trunc(Number(soLuong) || 0);
  if (!(sl > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(ngay || ''))) return { ap_dung: true, ly_do: 'Nhập SL release và ngày KH' };

  const [luu, modeMap, pins, gio] = await Promise.all([repo.docCaiDat(), planningRepo.caModeMap(), repo.phanInCuaDot(dotVaiIds), repo.bayGio()]);
  const caiDat = svc.gopCaiDat(luu);
  const homNay = gio.slice(0, 10);
  const tuNgay = congNgayIso(homNay, -2);
  const [dsMay, lenh, tam] = await Promise.all([svc.ganTocDo(may0, caiDat), repo.listLenh(tuNgay), repo.listKeHoachTam(tuNgay)]);
  const maCua = Object.fromEntries(dsMay.map((m) => [m.id, m.ma]));
  const rows = [...lenh, ...tam].filter((r) => maCua[r.chuyen_id]);
  const dmCua = await svc.taoDinhMuc([...pins, ...rows], dsMay);

  // Định mức: người lập gõ ⇒ số đó; không ⇒ theo HSKT / lịch sử cùng phim (thấp nhất nếu dòng gom nhiều phần in — máy chạy theo phần chậm nhất).
  let dm = Number(dinhMuc) > 0 ? Math.trunc(Number(dinhMuc)) : null;
  let nguon = dm ? 'NHAP' : null; // NHAP = người lập gõ · TAY / ERP = thông số HSKT · LICH_SU = kế hoạch cũ cùng phim
  if (!dm) {
    pins.forEach((r) => {
      const x = dmCua(r)[may.ma];
      if (x && x.sp_gio && (!dm || x.sp_gio < dm)) { dm = x.sp_gio; nguon = x.nguon; }
    });
  }
  if (!dm) return { ap_dung: true, may: may.ma, ly_do: 'Phần in chưa có định mức máy (HSKT / kế hoạch cũ cùng phim) — nhập định mức để tự tính giờ' };
  const phut = Math.ceil(((sl * 60) / dm) / LAM_TRON) * LAM_TRON;

  // Ca của khu Máy quanh ngày KH; đoạn chạy = ca trừ phút nghỉ cuối ca.
  const ca = cuaSoCa(modeMap, congNgayIso(ngay, -1), congNgayIso(ngay, 3), LOAI)
    .map((c) => ({ ...c, bd: phutTuGio(c.bd), kt: phutTuGio(c.kt) }));
  const caNgay = ca.filter((c) => c.ngay === ngay);
  if (!caNgay.length) return { ap_dung: true, may: may.ma, dinh_muc: dm, nguon_dinh_muc: nguon, ly_do: 'Ngày KH không có ca của khu Máy' };
  const nghiCa = Number(caiDat.nghi_ca) || 0;
  const doan = ca.map((c) => ({ bd: c.bd, kt: Math.max(c.bd, c.kt - nghiCa) }));

  // Lịch bận dự báo của TỪNG máy.
  const bayGio = phutTuGio(gio);
  const caMay = cuaSoCa(modeMap, congNgayIso(homNay, -1), [congNgayIso(homNay, SO_NGAY), congNgayIso(ngay, 3)].sort().pop(), LOAI);
  const heSo = lich.heSoMay(dsMay, caiDat);
  const khoang = Object.fromEntries(dsMay.map((m) => [m.ma, lich.tinhKhoang(
    rows.filter((r) => maCua[r.chuyen_id] === m.ma).map((r) => svc.dongBan(r, { may: m.ma, dmCac: dmCua(r), modeMap })),
    lich.caTheoMay(caMay, m.ma, caiDat), heSo[m.ma], bayGio, lich.phutDon(caiDat, m.ma),
  )]));
  // Dòng đang nhập trong modal (giờ lưu; KT < BĐ ⇒ qua đêm).
  const themDong = (ma, bdLuu, gioKt, r) => {
    const bdThat = gioLuuSangThat(bdLuu, modeMap, LOAI);
    if (!bdThat || !khoang[ma]) return;
    const bd = phutTuGio(bdThat);
    const dai = (phutTuGio(`2000-01-01T${gioKt}`) - phutTuGio(`2000-01-01T${bdLuu.slice(11, 16)}`) + 1440) % 1440;
    if (dai > 0) khoang[ma].push({ bd, kt: bd + dai, viec: lich.dauViec([r]) });
  };
  (Array.isArray(them) ? them : []).slice(0, 200).forEach((r) => {
    if (r && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(r.bd || '')) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(r.kt || ''))) {
      themDong(may.ma, String(r.bd).slice(0, 16), String(r.kt).slice(11, 16), r);
    }
  });
  (Array.isArray(khac) ? khac : []).slice(0, 200).forEach((x) => {
    const m = /^(\S{1,10}) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}) (\d{2}:\d{2})$/.exec(String(x));
    if (m && m[1].toUpperCase() !== may.ma) themDong(m[1].toUpperCase(), m[2], m[3], {});
  });

  const ban = khoang[may.ma];
  const moi = lich.dauViec(pins);
  const nghiMay = lich.phutDon(caiDat, may.ma);
  const don = (a, b) => (lich.noiTiepDuoc(a, b) ? 0 : nghiMay);
  const soChuyen = Number(caiDat.so_chuyen) || 0;
  const mayKhac = dsMay.map((m) => m.ma).filter((ma) => ma !== may.ma);
  const bac = soChuyen && soChuyen < dsMay.length ? lich.bacTho(mayKhac.map((ma) => khoang[ma]), bayGio) : null;

  // Ứng viên giờ bắt đầu: đầu từng ca của ngày · ngay sau mỗi việc bận (+ phút dọn máy) · lúc có máy khác in xong. Lấy ứng viên sớm nhất hợp lệ.
  const dauNgay = lich.lenTron(Math.max(caNgay[0].bd, bayGio));
  const cuoiNgay = caNgay[caNgay.length - 1].kt;
  const ungVien = [...new Set([...caNgay.map((c) => c.bd), ...ban.map((b) => lich.lenTron(b.kt + don(b.viec, moi))),
    ...(bac || []).filter((b) => b.n < soChuyen).map((b) => lich.lenTron(b.t)), dauNgay])]
    .filter((t) => t >= dauNgay && t < cuoiNgay).sort((a, b) => a - b);
  let choTho = null; // lần đầu máy trống mà phải lùi vì đủ số máy chạy cùng lúc
  const daXet = new Set();
  for (const t of ungVien) {
    const k = lamTrongCa(t, phut, doan);
    if (!k || daXet.has(k.bd) || k.bd >= cuoiNgay || !caNgay.some((c) => k.bd >= c.bd && k.bd < c.kt)) continue;
    daXet.add(k.bd);
    const chong = ban.some((b) => k.bd < b.kt + don(b.viec, moi) && k.kt + don(moi, b.viec) > b.bd);
    if (chong) continue;
    const bdLuu = gioThatSangLuu(gioTu(k.bd), modeMap, LOAI);
    const ktLuu = gioThatSangLuu(gioTu(k.kt), modeMap, LOAI);
    if (!bdLuu || bdLuu.slice(0, 10) !== ngay) continue;
    const day = bac ? lich.mocDay(bac, k.bd, k.kt, soChuyen) : null;
    if (day != null) {
      choTho = choTho || { so_chuyen: soChuyen, luc: gioTu(day).slice(11, 16), may: mayKhac.filter((ma) => khoang[ma].some((x) => x.bd <= day && x.kt > day)) };
      continue;
    }
    return {
      ap_dung: true, may: may.ma, dinh_muc: dm, nguon_dinh_muc: nguon, phut,
      gio_bd: bdLuu.slice(11, 16), gio_kt: ktLuu.slice(11, 16), bd: gioTu(k.bd), kt: gioTu(k.kt),
      qua_ngay: k.kt - k.bd >= 1440, cho_tho: choTho,
    };
  }
  return { ap_dung: true, may: may.ma, dinh_muc: dm, nguon_dinh_muc: nguon, phut, cho_tho: choTho,
    ly_do: choTho ? `${may.ma} còn trống nhưng ngày này đã đủ ${soChuyen} máy chạy cùng lúc (${choTho.may.join(', ')}) — chọn ngày khác hoặc nhập giờ tay`
      : `Máy ${may.ma} kín lịch ngày này — chọn ngày khác hoặc nhập giờ tay` };
}

module.exports = { goiYGioRelease1, lamTrongCa };

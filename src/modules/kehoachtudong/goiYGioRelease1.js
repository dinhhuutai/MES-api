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
//   · Máy BẬN = lệnh sống (`repo.listLenh` — lệnh đang chạy kéo dài tới khi in hết SL còn lại theo định mức; lệnh hoàn tất chỉ tới
//     tem cuối) + kế hoạch tạm + các dòng ĐANG NHẬP phía trên trong cùng modal Release 1 nhiều dòng (`them`).
//   · Giữa 2 phần in chừa `nghi_phan_in` phút dọn máy (riêng từng máy nếu có `nghi_phan_in_may`) — 0 khi in NỐI TIẾP được: cùng phần
//     in / cùng (kích vải + kích phim) / cùng màu mực (gương FE `xepLich.noiTiepDuoc` — đổi luật thì sửa cả 2).
//   · Chọn giờ bắt đầu SỚM NHẤT trong các ca của NGÀY KH (không trước bây giờ) mà cả khối + phút dọn máy hai đầu không chồng lên việc
//     bận nào ⇒ "lịch trống gần nhất, sát giờ trống nhất". Ngày đó máy kín ⇒ trả `ly_do`, không gợi ý.
// Giờ trả về là GIỜ LƯU (như ô giờ của Release 1: ngày KH + HH:MM; ca đêm tuần 'TRUOC' ⇒ `gioThatSangLuu`). KT < BĐ ⇒ BE ghi qua đêm.
// ─────────────────────────────────────────────────────────────────────────────

const { congNgayIso, cuaSoCa, gioLuuSangThat, gioThatSangLuu, phutTuGio, gioTuPhut: gioTu } = require('../../utils/ca');
const planningRepo = require('../planning/planning.repository');
const repo = require('./kehoachtudong.repository');

const LOAI = 'MAY';
const LAM_TRON = 5;
const chuan = (s) => String(s ?? '').toUpperCase().replace(/\s+/g, '');
const tap = (ds) => new Set(ds.filter(Boolean));
// Khóa nối tiếp của 1 việc — gương `xepLich` (pin · kích vải|kích phim · màu mực).
const khoaViec = (ds) => ({
  pin: tap(ds.map((r) => r.phan_in_id && String(r.phan_in_id))),
  kich: tap(ds.map((r) => (chuan(r.kich_vai) && chuan(r.kich_phim) ? `${chuan(r.kich_vai)}|${chuan(r.kich_phim)}` : null))),
  muc: tap(ds.map((r) => chuan(r.mau_in) || null)),
});
const coChung = (a, b) => { for (const x of b) if (a.has(x)) return true; return false; };
const noiTiepDuoc = (a, b) => !!a && !!b && (coChung(a.pin, b.pin) || coChung(a.kich, b.kich) || coChung(a.muc, b.muc));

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
 *                     them?: [{ bd, kt (giờ lưu 'YYYY-MM-DDTHH:mm'), kich_vai, kich_phim, mau_in, phan_in_id }] }
 */
async function goiYGioRelease1({ chuyenId, ngay, soLuong, dotVaiIds = [], dinhMuc = null, them = [] }) {
  const svc = require('./kehoachtudong.service'); // muộn: service nạp planning.service (vòng require)
  const may0 = await repo.listMay();
  const may = may0.find((m) => m.id === String(chuyenId));
  if (!may) return { ap_dung: false, ly_do: 'Chỉ tự xếp giờ cho chuyền khu Máy' };
  const sl = Math.trunc(Number(soLuong) || 0);
  if (!(sl > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(ngay || ''))) return { ap_dung: true, ly_do: 'Nhập SL release và ngày KH' };

  const [luu, modeMap, pins, gio] = await Promise.all([repo.docCaiDat(), planningRepo.caModeMap(), repo.phanInCuaDot(dotVaiIds), repo.bayGio()]);
  const caiDat = svc.gopCaiDat(luu);
  const dsMay = may0.map((m) => ({ ...m, phut_vong: Number(caiDat.phut_vong[m.ma]) || null }));

  // Định mức: người lập gõ ⇒ số đó; không ⇒ theo HSKT / lịch sử cùng phim (thấp nhất nếu dòng gom nhiều phần in — máy chạy theo phần chậm nhất).
  let dm = Number(dinhMuc) > 0 ? Math.trunc(Number(dinhMuc)) : null;
  let nguon = dm ? 'NHAP' : null; // NHAP = người lập gõ · TAY / ERP = thông số HSKT · LICH_SU = kế hoạch cũ cùng phim
  if (!dm && pins.length) {
    const [thongSo, lichSu] = await Promise.all([repo.thongSoHskt(pins.map((r) => r.hskt_id)), repo.dinhMucLichSu(pins.map((r) => r.ma_phan))]);
    const theoPhim = new Map();
    lichSu.forEach((r) => { if (!theoPhim.has(r.phim)) theoPhim.set(r.phim, []); theoPhim.get(r.phim).push(r); });
    pins.forEach((r) => {
      const x = svc.dinhMucCua(r, dsMay, thongSo, theoPhim)[may.ma];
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

  // Việc bận trên máy.
  const bayGio = phutTuGio(gio);
  const tuNgay = congNgayIso(ngay, -2);
  const [lenh, tam] = await Promise.all([repo.listLenh(tuNgay), repo.listKeHoachTam(tuNgay)]);
  const ban = [];
  const themBan = (r, bdLuu, ktLuu, { ketThucToiThieu = null } = {}) => {
    const bdThat = gioLuuSangThat(bdLuu, modeMap, LOAI);
    if (!bdThat || !ktLuu) return;
    const bd = phutTuGio(bdThat);
    let dai = phutTuGio(ktLuu) - phutTuGio(bdLuu);
    if (dai < 0) dai += 1440; // giờ KT cũ lưu cùng ngày (trước khi BE ghi qua đêm)
    let kt = bd + dai;
    if (ketThucToiThieu != null) kt = Math.max(kt, ketThucToiThieu);
    if (kt > bd) ban.push({ bd, kt, viec: khoaViec([r]) });
  };
  lenh.filter((r) => r.chuyen_id === may.id && r.bd && r.kt).forEach((r) => {
    if (r.trang_thai === 'HOAN_TAT') {
      // Lệnh đã xong: máy rảnh từ tem cuối (không giữ trọn khung kế hoạch).
      const bdThat = phutTuGio(gioLuuSangThat(r.bd, modeMap, LOAI));
      const cuoi = r.tem_cuoi ? phutTuGio(r.tem_cuoi) : null;
      if (cuoi != null && cuoi > bdThat) { ban.push({ bd: bdThat, kt: cuoi, viec: khoaViec([r]) }); return; }
    }
    // Đang chạy / chưa chạy mà đã quá giờ KT kế hoạch ⇒ còn bận tới khi in hết phần còn lại (theo định mức của lệnh).
    const conSl = Math.max(0, (Number(r.sl) || 0) - (Number(r.da_in) || 0));
    const dmLenh = Number(r.dinh_muc) || 0;
    const toi = r.trang_thai === 'SAN_XUAT' ? bayGio + (dmLenh && conSl ? Math.ceil((conSl * 60) / dmLenh) : 0) : null;
    themBan(r, r.bd, r.kt, { ketThucToiThieu: toi });
  });
  tam.filter((r) => r.chuyen_id === may.id && r.bd && r.kt).forEach((r) => themBan(r, r.bd, r.kt));
  (Array.isArray(them) ? them : []).slice(0, 200).forEach((r) => {
    if (r && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(r.bd || '')) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(r.kt || ''))) {
      themBan(r, String(r.bd).slice(0, 16), String(r.kt).slice(0, 16));
    }
  });
  ban.sort((a, b) => a.bd - b.bd);

  const moi = khoaViec(pins);
  const nghiMay = caiDat.nghi_phan_in_may && caiDat.nghi_phan_in_may[may.ma] != null && caiDat.nghi_phan_in_may[may.ma] !== ''
    ? Number(caiDat.nghi_phan_in_may[may.ma]) : Number(caiDat.nghi_phan_in) || 0;
  const don = (a, b) => (noiTiepDuoc(a, b) ? 0 : nghiMay);

  // Ứng viên giờ bắt đầu: đầu từng ca của ngày + ngay sau mỗi việc bận (+ phút dọn máy). Lấy ứng viên sớm nhất không chồng.
  const dauNgay = Math.max(caNgay[0].bd, bayGio);
  const cuoiNgay = caNgay[caNgay.length - 1].kt;
  const ungVien = [...new Set([...caNgay.map((c) => c.bd), ...ban.map((b) => b.kt + don(b.viec, moi)), dauNgay])]
    .filter((t) => t >= dauNgay && t < cuoiNgay).sort((a, b) => a - b);
  for (const t of ungVien) {
    const k = lamTrongCa(t, phut, doan);
    if (!k || k.bd >= cuoiNgay || !caNgay.some((c) => k.bd >= c.bd && k.bd < c.kt)) continue;
    const chong = ban.some((b) => k.bd < b.kt + don(b.viec, moi) && k.kt + don(moi, b.viec) > b.bd);
    if (chong) continue;
    const bdLuu = gioThatSangLuu(gioTu(k.bd), modeMap, LOAI);
    const ktLuu = gioThatSangLuu(gioTu(k.kt), modeMap, LOAI);
    if (!bdLuu || bdLuu.slice(0, 10) !== ngay) continue;
    return {
      ap_dung: true, may: may.ma, dinh_muc: dm, nguon_dinh_muc: nguon, phut,
      gio_bd: bdLuu.slice(11, 16), gio_kt: ktLuu.slice(11, 16), bd: gioTu(k.bd), kt: gioTu(k.kt),
      qua_ngay: k.kt - k.bd >= 1440,
    };
  }
  return { ap_dung: true, may: may.ma, dinh_muc: dm, nguon_dinh_muc: nguon, phut, ly_do: `Máy ${may.ma} kín lịch ngày này — chọn ngày khác hoặc nhập giờ tay` };
}

module.exports = { goiYGioRelease1, lamTrongCa, noiTiepDuoc };

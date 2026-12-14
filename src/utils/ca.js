'use strict';

const { chuanMaChuyen, chuanMaChuyenSql } = require('./maChuyen');

// Suy CA SẢN XUẤT từ giờ:phút (giờ VN) + loại ca của tuần.
//   NGAN: Ca 1 06-14 · Ca 2 14-22 · Ca 3 22-06
//   DAI : Ca 1 06-18 · Ca 2 18-06
//   HANH_CHINH: Hành chính 07:30-16:30 · tăng ca 16:30-20:00 (Hành chính (TC))
// Tuần chưa cài → coi như NGAN.
function caFromHour(gio, phut, loaiCa) {
  const h = Number(gio);
  const m = Number.isFinite(Number(phut)) ? Number(phut) : 0;
  if (!Number.isFinite(h)) return '';
  if (loaiCa === 'HANH_CHINH') {
    const t = h * 60 + m; // số phút kể từ 00:00
    if (t >= 16 * 60 + 30 && t < 20 * 60) return 'Hành chính (TC)'; // 16:30–20:00 tăng ca
    return 'Hành chính'; // 07:30–16:30 (và ngoài giờ vẫn coi là hành chính)
  }
  if (loaiCa === 'DAI') return (h >= 6 && h < 18) ? 'Ca 1' : 'Ca 2';
  if (h >= 6 && h < 14) return 'Ca 1';
  if (h >= 14 && h < 22) return 'Ca 2';
  return 'Ca 3';
}

// ----- LOẠI CA THEO TUẦN × LOẠI CHUYỀN (mig 112, 07/10/2026) -----
// `modeMap` (`planning.repository.caModeMap`): khóa `nam-tuan` = dòng CHUNG (mọi chuyền), `nam-tuan|MAY` =
// dòng RIÊNG của loại chuyền. ⚠ Mọi chỗ suy ca PHẢI đi qua `loaiCaCua` / `khoaNhomCa`.
//   · Máy / Bàn / Robot: riêng của loại ⇒ CHUNG ⇒ NGAN.
//   · ⚠ (09/10/2026, người dùng chốt) MỌI LOẠI KHÁC (Gia công, Máy tròn, Logo, Ép…) gom nhóm `KHAC`: riêng của
//     nhóm ⇒ mặc định HÀNH CHÍNH — KHÔNG theo ca chung (lưu "tất cả chuyền" cũng không kéo nhóm này).
//   · Không biết loại chuyền (null/'') ⇒ CHUNG.
const LOAI_CHUYEN_CA = ['MAY', 'BAN', 'ROBOT'];
const NHOM_CA_KHAC = 'KHAC';
const CA_KHAC_MAC_DINH = 'HANH_CHINH';
// Mã cài riêng được ở Kế hoạch › Cài đặt (cột `cai_dat_ca_tuan.loai_chuyen`).
const NHOM_CA_RIENG = [...LOAI_CHUYEN_CA, NHOM_CA_KHAC];
// Mã loại chuyền (`loai_chuyen.ma_loai`) → khóa nhóm ca: 'MAY'/'BAN'/'ROBOT' · 'KHAC' · '' (không biết ⇒ chung).
function khoaNhomCa(loaiChuyen) {
  const lc = String(loaiChuyen || '').trim().toUpperCase();
  if (!lc) return '';
  return LOAI_CHUYEN_CA.includes(lc) ? lc : NHOM_CA_KHAC;
}
// ⚠⚠ CHUYỀN CHẠY THEO CA CỦA MÁY dù loại chuyền là Bàn (03/11/2026, người dùng chốt "1A1B thuộc bên máy"; đo prod
//   21 ngày tới 03/11: 1A1B 91 tem ca Dài / 2 tem HC, như Máy): loại ca + khóa nhớ đầu ca + phân công đầu ca tính theo MÁY.
//   CHỈ phần CA — `loai_chuyen` trong DB, chip, nhóm dây chuyền báo cáo, `Loaichuyen` gửi ERP vẫn là Bàn.
//   Mọi chỗ suy ca từ 1 chuyền cụ thể phải đi qua 2 hàm dưới; thêm chuyền = thêm vào danh sách (mã chuẩn ERP).
const CHUYEN_THEO_CA_MAY = ['1A1B'];
const loaiChuyenTinhCa = (maLoai, maChuyen) => (CHUYEN_THEO_CA_MAY.includes(chuanMaChuyen(maChuyen)) ? 'MAY' : maLoai);
const loaiChuyenTinhCaSql = (loaiSql, maSql) => `CASE WHEN ${chuanMaChuyenSql(maSql)} IN (${CHUYEN_THEO_CA_MAY.map((m) => `'${m}'`).join(', ')}) THEN 'MAY' ELSE ${loaiSql} END`;
// ⚠⚠ THỪA HƯỞNG TUẦN TRƯỚC (21/10/2026, người dùng chốt "cài đặt ca cho thừa hưởng từ tuần trước, khi nào thay đổi
//   thì mới vào cài đặt sửa lại"): tuần CHƯA cài cho nhóm ⇒ lấy tuần GẦN NHẤT TRƯỚC ĐÓ có cài cho nhóm; chưa từng cài ⇒
//   mặc định (Ngắn / Hành chính cho Khác). "Có cài cho nhóm" của 1 tuần: Máy/Bàn/Robot = riêng của loại HOẶC chung
//   (riêng thắng) · Khác = riêng Khác · không biết loại = chung. Tuần mới nhất thắng (tuần trước chỉ có CHUNG = Dài mà
//   tuần trước nữa có riêng Máy = Ngắn ⇒ Máy theo Dài). Ca thật 13–14/10: tuần 42 Máy chạy ca Dài nhưng chưa cài ⇒
//   MES mặc định Ngắn ⇒ 12 tem M3 sai ngày ca.
// Chỉ mục tuần sắp sẵn theo nhóm, nhớ theo CHÍNH object `modeMap` (map đổi = object mới ⇒ tự tính lại).
const _chiMuc = new WeakMap();
const thuTuTuan = (khoa) => { const [n, t] = String(khoa).split('-').map(Number); return n * 100 + t; };
function chiMucTuan(modeMap) {
  if (_chiMuc.has(modeMap)) return _chiMuc.get(modeMap);
  const tuan = new Set();
  for (const k of modeMap.keys()) tuan.add(String(k).split('|')[0]);
  const nhom = {};
  for (const g of ['', ...NHOM_CA_RIENG]) {
    const ds = [];
    for (const kt of tuan) {
      const khoa = g === NHOM_CA_KHAC ? `${kt}|${NHOM_CA_KHAC}`
        : (g && modeMap.get(`${kt}|${g}`) ? `${kt}|${g}` : kt);
      const v = modeMap.get(khoa);
      if (v) ds.push({ ord: thuTuTuan(kt), khoa: kt, v, cd: caDemCuaDong(modeMap, khoa) });
    }
    nhom[g] = ds.sort((a, b) => a.ord - b.ord);
  }
  _chiMuc.set(modeMap, nhom);
  return nhom;
}

// ⚠⚠ CA ĐÊM "CA TRƯỚC / CA SAU" (08/11/2026, mig 125, người dùng chốt): ca qua nửa đêm (D2 18:00→06:00 · C3
//   22:00→06:00) thuộc NGÀY nào —
//     · 'SAU' (mặc định, như trước giờ): ngày nó BẮT ĐẦU — ngày 08/11: D1 06–18 ngày 08, D2 18:00 ngày 08 → 06:00 ngày 09.
//     · 'TRUOC': ngày nó KẾT THÚC — ngày 08/11: D2 18:00 ngày 07 → 06:00 ngày 08, rồi D1 06–18 ngày 08.
//   Cài cùng dòng loại ca của tuần (`cai_dat_ca_tuan.ca_dem`, Kế hoạch › Cài đặt) ⇒ riêng theo loại chuyền + thừa hưởng
//   tuần trước y như loại ca. `modeMap.caDem` = Map cùng khóa với `modeMap` (thiếu ⇒ 'SAU'; chưa chạy mig 125 ⇒ rỗng).
const CA_DEM = ['SAU', 'TRUOC'];
function caDemCuaDong(modeMap, khoa) {
  const v = modeMap && modeMap.caDem ? modeMap.caDem.get(khoa) : null;
  return v === 'TRUOC' ? 'TRUOC' : 'SAU';
}

// Trả { loaiCa, caDem, nguon: 'TUAN' (cài đúng tuần) | 'THUA_HUONG' (lấy tuần trước) | 'MAC_DINH', tuan: 'nam-tuan' | null }.
function loaiCaChiTiet(modeMap, khoaTuan, loaiChuyen) {
  const k = khoaNhomCa(loaiChuyen);
  const macDinh = { loaiCa: k === NHOM_CA_KHAC ? CA_KHAC_MAC_DINH : 'NGAN', caDem: 'SAU', nguon: 'MAC_DINH', tuan: null };
  if (!modeMap || !modeMap.size || !khoaTuan) return macDinh;
  const ds = chiMucTuan(modeMap)[k] || [];
  const ord = thuTuTuan(khoaTuan);
  for (let i = ds.length - 1; i >= 0; i -= 1) {
    if (ds[i].ord <= ord) {
      return { loaiCa: ds[i].v, caDem: ds[i].cd, nguon: ds[i].ord === ord ? 'TUAN' : 'THUA_HUONG', tuan: ds[i].khoa };
    }
  }
  return macDinh;
}
function caDemCua(modeMap, khoaTuan, loaiChuyen) {
  return loaiCaChiTiet(modeMap, khoaTuan, loaiChuyen).caDem;
}
function loaiCaCua(modeMap, khoaTuan, loaiChuyen) {
  return loaiCaChiTiet(modeMap, khoaTuan, loaiChuyen).loaiCa;
}

// Suy ca từ các giá trị đã EXTRACT ở SQL (giờ/phút/năm/tuần theo VN) + map cấu hình tuần (+ loại chuyền).
function caFromParts(gio, phut, nam, tuan, modeMap, loaiChuyen = null) {
  return caFromHour(gio, phut, loaiCaCua(modeMap, `${nam}-${tuan}`, loaiChuyen));
}

// ----- MÃ NGÀY CA (mig 068) — chuỗi gợi ý sẵn ở màn Sản xuất, người dùng sửa được -----
// Dạng: YYMMDD + mã ca → `260805D2` (05/08/2026, ca Dài 2) · `260805C2` (ca Ngắn 2) · `260805HC`.
// Mốc giờ của từng ca lấy CHUNG từ `caFromHour` (đừng chép lại boundary ở đây — lệch là sai ca).
const CA_SO = { 'Ca 1': '1', 'Ca 2': '2', 'Ca 3': '3' };
function maCa(gio, phut, loaiCa) {
  const label = caFromHour(gio, phut, loaiCa);
  if (!label) return '';
  if (label.startsWith('Hành chính')) return 'HC'; // gộp cả ca tăng ca 16:30–20:00
  const so = CA_SO[label];
  return so ? (loaiCa === 'DAI' ? 'D' : 'C') + so : '';
}

// `ymd` = 'YYMMDD' (backend lấy sẵn từ SQL theo giờ VN — đừng tự new Date() ở JS vì server có thể
// không chạy múi giờ VN). Trả '' nếu thiếu ngày.
function maNgayCa(ymd, gio, phut, loaiCa) {
  if (!ymd) return '';
  return `${ymd}${maCa(gio, phut, loaiCa)}`;
}

// Tách phần NGÀY của mã ngày ca → 'YYYY-MM-DD' để ghi vào cột `tem.ngay_ca` (DATE, mig 066).
// Người dùng gõ sai định dạng → null (vẫn lưu nguyên chuỗi vào `ma_ngay_ca`, KHÔNG bịa ngày).
function ngayTuMaNgayCa(ma) {
  const s = String(ma || '').trim();
  const m = /^(\d{2})(\d{2})(\d{2})/.exec(s);
  if (!m) return null;
  const [, yy, mm, dd] = m;
  const thang = Number(mm); const ngay = Number(dd);
  if (thang < 1 || thang > 12 || ngay < 1 || ngay > 31) return null;
  return `20${yy}-${mm}-${dd}`;
}

// ----- KIỂM MÃ NGÀY CA NGƯỜI DÙNG NHẬP (21/10/2026, người dùng chốt) -----
// ĐÚNG 8 ký tự = YYMMDD (ngày có thật) + mã ca C1/C2/C3 · D1/D2 · HC, vd `261021HC`. Ca thật 20/10/2026: tem
// `152608077267` in với `2610520D1` (gõ thừa 1 số) ⇒ `tem.ngay_ca` NULL, ERP lỗi 2 lần, lại được NHỚ làm giá trị
// đầu ca. Gương FE: `features/production/components/RunPanel.js maNgayCaSai`.
const MA_NGAY_CA_RE = /^(\d{2})(\d{2})(\d{2})(C1|C2|C3|D1|D2|HC)$/;
const NGAY_CA_SAI = 'Nhập ngày ca không đúng — phải đủ 8 ký tự: năm tháng ngày + ca, vd 261021HC (ca: C1 · C2 · C3 · D1 · D2 · HC)';
function maNgayCaHopLe(ma) {
  const m = MA_NGAY_CA_RE.exec(String(ma == null ? '' : ma).trim());
  if (!m) return false;
  const [, yy, mm, dd] = m.map(Number);
  const d = new Date(Date.UTC(2000 + yy, mm - 1, dd));
  return d.getUTCMonth() === mm - 1 && d.getUTCDate() === dd;
}

// ----- LƯỢT CA ĐANG CHẠY (13/10/2026 — khóa "nhập đầu ca" của màn In tem) -----
// Trả `{ ma, ngay, khoa }`: `ma` = mã ca (C1/C2/C3 · D1/D2 · HC), `ngay` = YYMMDD ngày lượt ca BẮT ĐẦU, `khoa` =
// `ngay` + `ma` — 2 thời điểm cùng `khoa` ⇔ cùng một lượt ca. Ca đêm (C3 22:00→06:00 · D2 18:00→06:00) qua nửa đêm
// vẫn là lượt ca của HÔM TRƯỚC ⇒ dùng `ymdSx` (= bây giờ lùi 6 giờ, lấy từ SQL). Hành chính không có ca đêm: mỗi
// NGÀY LỊCH là một lượt (ngoài giờ vẫn tính hành chính — xem `caFromHour`).
// ⚠ 08/11/2026: `caDem` 'TRUOC' (mig 125) ⇒ ca đêm mang NGÀY KẾT THÚC: 20:00 ngày 07 + 03:00 ngày 08 đều là lượt
//   `…08D2` (ca sau: `…07D2`). Ca ngày (C1 · C2 · D1) + hành chính không đổi.
const CA_DEM_MA = ['C3', 'D2'];
function congNgayYmd(ymd, n) {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(String(ymd || ''));
  if (!m) return '';
  const t = new Date(Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
  const p2 = (x) => String(x).padStart(2, '0');
  return `${String(t.getUTCFullYear()).slice(2)}${p2(t.getUTCMonth() + 1)}${p2(t.getUTCDate())}`;
}
function caDangChay({ ymd, ymdSx, gio, phut, loaiCa, caDem = 'SAU' }) {
  const ma = maCa(gio, phut, loaiCa);
  let ngay;
  if (ma === 'HC' || !ma) ngay = ymd || '';
  else if (caDem === 'TRUOC' && CA_DEM_MA.includes(ma)) ngay = Number(gio) >= 6 ? congNgayYmd(ymd, 1) : (ymd || '');
  else ngay = ymdSx || ymd || '';
  return { ma, ngay, khoa: `${ngay}${ma}` };
}

// GIỜ BẮT ĐẦU của ca chứa (gio, phut) — 'HH:MM'. Dùng làm gợi ý "Từ giờ" khi hôm nay chưa có mốc nào
// (30/09/2026). Ca 3 / Ca Dài 2 bắt đầu TỐI HÔM TRƯỚC khi giờ hiện tại đã qua nửa đêm — vẫn trả giờ
// bắt đầu (22:00 / 18:00); luật cộng ngày cho ca đêm ở `production.repository.duLieuGhiInTem`.
const BAT_DAU = { NGAN: { 'Ca 1': '06:00', 'Ca 2': '14:00', 'Ca 3': '22:00' }, DAI: { 'Ca 1': '06:00', 'Ca 2': '18:00' } };
function gioBatDauCa(gio, phut, loaiCa) {
  const label = caFromHour(gio, phut, loaiCa);
  if (label === 'Hành chính (TC)') return '16:30';
  if (label === 'Hành chính') return '07:30';
  return (BAT_DAU[loaiCa === 'DAI' ? 'DAI' : 'NGAN'] || {})[label] || '';
}

// Tuần ISO của 1 ngày 'YYYY-MM-DD' → khóa `nam-tuan` của `cai_dat_ca_tuan` (dùng chung Báo cáo SX / dừng chuyền
// / ngày ca kế hoạch). Tính bằng Date.UTC ⇒ không phụ thuộc múi giờ máy chủ.
function khoaTuanIso(ngay) {
  const [y, m, d] = String(ngay).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const thu = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - thu);
  const dauNam = Date.UTC(t.getUTCFullYear(), 0, 1);
  const tuan = Math.ceil(((t.getTime() - dauNam) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-${tuan}`;
}

// ----- NGÀY CA CỦA KẾ HOẠCH LỆNH (07/10/2026 — `@pNgayca` của proc `MES_spr_MES21X0`, API Release 1) -----
// Cùng định dạng mã ngày ca của tem: YYMMDD + mã ca (C1/C2/C3 ca Ngắn · D1/D2 ca Dài · HC hành chính), vd ca
// Ngắn 2 ngày 20/09/2026 ⇒ `260920C2`. Ca suy từ GIỜ BẮT ĐẦU kế hoạch (`Tugio`) theo loại ca của TUẦN ISO
// (Kế hoạch › Cài đặt ca sản xuất; tuần chưa cài ⇒ Ngắn) — dùng chung `maCa`, không chép mốc giờ.
// ⚠ NGÀY SX = ca BẮT ĐẦU trong ngày: 06:00 D → 06:00 D+1 (cùng quy ước Báo cáo sản xuất + luật `Dengio` +1
//   ngày của ca đêm) ⇒ kế hoạch bắt đầu 02:00 ngày 21/09 (ca 3 / ca Dài 2 qua nửa đêm) là `260920C3`.
// Thiếu giờ bắt đầu ⇒ `YYMMDD` trần của ngày kế hoạch (không bịa ca); thiếu cả ngày ⇒ ''.
// `tuGio` / `ngayKeHoach`: chuỗi GIỜ VN 'YYYY/MM/DD HH:mm:ss' | 'YYYY-MM-DD[ T]HH:mm[:ss]' (chỉ đọc chữ số,
//   không qua Date của máy chủ). `modeMap` = `planning.repository.caModeMap` · `loaiChuyen` = mã loại chuyền
//   của lệnh (mig 112 — tuần có cài riêng cho Máy/Bàn/Robot).
// ⚠ 08/11/2026 — tuần cài ca đêm 'TRUOC' (mig 125): người lập kế hoạch ghi "ngày 08/11, 18:00 → 06:00" nghĩa là ca
//   D2 CỦA NGÀY 08/11 (18:00 ngày 07 → 06:00 ngày 08) ⇒ NGÀY trong mã = NGÀY KẾ HOẠCH, ca = ca của giờ bắt đầu (giờ
//   bắt đầu lưu đúng chữ người nhập — không dời ngày). Ca sau giữ luật cũ (ngày SX = giờ BĐ lùi 6 giờ).
function ngayCaKeHoach(tuGio, ngayKeHoach, modeMap, loaiChuyen = null) {
  const tach = (v) => /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/.exec(String(v || '').trim());
  const p2 = (n) => String(n).padStart(2, '0');
  const ymd = (y, m, d) => `${String(y).slice(2)}${p2(m)}${p2(d)}`;
  const g = tach(tuGio);
  if (g && g[4] != null) {
    const gio = Number(g[4]); const phut = Number(g[5]);
    // Lùi 6 giờ để ra NGÀY SX (giờ 00:00–05:59 thuộc ca đêm của hôm trước).
    const t = new Date(Date.UTC(+g[1], +g[2] - 1, +g[3], gio, phut) - 6 * 3600 * 1000);
    const ngaySx = `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
    const ct = loaiCaChiTiet(modeMap, khoaTuanIso(ngaySx), loaiChuyen);
    const ma = maCa(gio, phut, ct.loaiCa);
    if (ct.caDem === 'TRUOC' && CA_DEM_MA.includes(ma)) {
      const nk = tach(ngayKeHoach) || g;
      return `${ymd(nk[1], nk[2], nk[3])}${ma}`;
    }
    return `${ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())}${ma}`;
  }
  const n = tach(ngayKeHoach) || g;
  return n ? ymd(n[1], n[2], n[3]) : '';
}

// ----- CỬA SỔ CA THẬT + ĐỔI GIỜ LƯU ↔ GIỜ THẬT (13/12/2026 — trang Kế hoạch tự động vẽ ca trên trục giờ thật) -----
// Mọi mốc giờ là chuỗi GIỜ VN 'YYYY-MM-DDTHH:mm' (không múi giờ) ⇒ so sánh bằng chuỗi được; cộng trừ qua `phutTuGio` /
//   `gioTuPhut` (Date.UTC ⇒ không phụ thuộc múi giờ máy chủ).
const _p2 = (n) => String(n).padStart(2, '0');
function phutTuGio(gio) {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/.exec(String(gio || '').trim());
  return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) / 60000) : null;
}
function gioTuPhut(phut) {
  const t = new Date(Math.round(phut) * 60000);
  return `${t.getUTCFullYear()}-${_p2(t.getUTCMonth() + 1)}-${_p2(t.getUTCDate())}T${_p2(t.getUTCHours())}:${_p2(t.getUTCMinutes())}`;
}
const congNgayIso = (ngay, n) => gioTuPhut(phutTuGio(ngay) + n * 1440).slice(0, 10);

// Khung giờ của từng ca: [mã, phút bắt đầu trong ngày, số phút]. Ca đêm là ca có mã trong `CA_DEM_MA`.
const KHUNG_CA = {
  DAI: [['D1', 360, 720], ['D2', 1080, 720]],
  NGAN: [['C1', 360, 480], ['C2', 840, 480], ['C3', 1320, 480]],
  HANH_CHINH: [['HC', 450, 540]],
};
// Các ca của khoảng NGÀY CA [tuNgay, denNgay] theo Cài đặt ca sản xuất → [{ ngay, ma, bd, kt }] sắp theo giờ thật.
//   `ngay` = ngày ca (= ngày kế hoạch người dùng ghi); ca đêm 'TRUOC' bắt đầu từ tối hôm trước. Tuần đổi SAU → TRUOC có 2 ca
//   đêm trùng giờ ⇒ giữ ca của ngày sau.
function cuaSoCa(modeMap, tuNgay, denNgay, loaiChuyen = null) {
  const theoBd = new Map();
  for (let ngay = tuNgay; ngay <= denNgay; ngay = congNgayIso(ngay, 1)) {
    const ct = loaiCaChiTiet(modeMap, khoaTuanIso(ngay), loaiChuyen);
    const goc = phutTuGio(ngay);
    for (const [ma, tu, dai] of KHUNG_CA[ct.loaiCa] || KHUNG_CA.NGAN) {
      const lui = ct.caDem === 'TRUOC' && CA_DEM_MA.includes(ma) ? 1440 : 0;
      const bd = goc + tu - lui;
      theoBd.set(bd, { ngay, ma, bd: gioTuPhut(bd), kt: gioTuPhut(bd + dai) });
    }
  }
  return [...theoBd.values()].sort((a, b) => (a.bd < b.bd ? -1 : 1));
}
// GIỜ LƯU của kế hoạch (`tg_bd_kh`) KHÁC giờ thật đúng 1 trường hợp: tuần ca đêm 'TRUOC', phần TỐI của ca đêm (từ 18:00 /
//   22:00) — người lập ghi "ngày 08, 18:00" cho ca D2 của ngày 08, tức 18:00 ngày 07 thật (xem `ngayCaKeHoach`).
function laToiCaTruoc(ngayCa, gio, modeMap, loaiChuyen) {
  const ct = loaiCaChiTiet(modeMap, khoaTuanIso(ngayCa), loaiChuyen);
  const h = Number(String(gio).slice(0, 2));
  return ct.caDem === 'TRUOC' && h >= 12 && CA_DEM_MA.includes(maCa(h, Number(String(gio).slice(3, 5)), ct.loaiCa));
}
// 'YYYY-MM-DDTHH:mm' đang lưu → giờ thật.
function gioLuuSangThat(luu, modeMap, loaiChuyen = null) {
  if (phutTuGio(luu) == null) return null;
  const g = gioTuPhut(phutTuGio(luu));
  return laToiCaTruoc(g.slice(0, 10), g.slice(11), modeMap, loaiChuyen) ? gioTuPhut(phutTuGio(g) - 1440) : g;
}
// Giờ thật → giờ lưu (phần ngày = `ngay_ke_hoach`).
function gioThatSangLuu(that, modeMap, loaiChuyen = null) {
  if (phutTuGio(that) == null) return null;
  const g = gioTuPhut(phutTuGio(that));
  const homSau = congNgayIso(g.slice(0, 10), 1);
  return laToiCaTruoc(homSau, g.slice(11), modeMap, loaiChuyen) ? `${homSau}${g.slice(10)}` : g;
}

// Ô lọc CA (26/10/2026 — Danh sách tem in · Danh sách release): mã ô → 2 ký tự cuối mã ngày ca.
const HAU_TO_CA = { HC: 'HC', CA1: 'C1', CA2: 'C2', CA3: 'C3', D1: 'D1', D2: 'D2' };

module.exports = {
  HAU_TO_CA,
  caFromHour, caFromParts, maCa, maNgayCa, ngayTuMaNgayCa, gioBatDauCa, khoaTuanIso, ngayCaKeHoach, caDangChay,
  loaiCaCua, loaiCaChiTiet, caDemCua, CA_DEM, CA_DEM_MA, congNgayYmd, khoaNhomCa, loaiChuyenTinhCa, loaiChuyenTinhCaSql, LOAI_CHUYEN_CA, NHOM_CA_RIENG, NHOM_CA_KHAC, CA_KHAC_MAC_DINH,
  maNgayCaHopLe, NGAY_CA_SAI,
  phutTuGio, gioTuPhut, congNgayIso, cuaSoCa, gioLuuSangThat, gioThatSangLuu,
};

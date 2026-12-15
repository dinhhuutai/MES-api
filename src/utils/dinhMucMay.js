'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// ĐỊNH MỨC IN KHU MÁY (13/12/2026 — trang Kế hoạch tự động). Theo file "BANG TINH ĐINH MUC SẢN XUẤT":
//
//   SP / giờ = ⌊ số mâm × vải mỗi mâm × 60 ÷ phút mỗi vòng ÷ số vòng tháo ⌋
//
//   · Số mâm      = `chuyen_san_xuat.so_pass` của máy (M1 22 · M2–M5 30 · M6 48 · M7–M8 54).
//   · Phút / vòng = thời gian máy quay hết 1 vòng — `PHUT_VONG` (sửa được ở cài đặt của trang).
//   · Vòng tháo + vải / mâm + máy được chạy = theo HSKT: proc ERP `Mes_Spr_HSKT` (`vaipas` · `vaipastext` · `pasbotext`).
//   Ví dụ: M1, 1 vòng, 1 vải/mâm ⇒ 264 · M2–M5: 257 · M6: 240 · M7–M8: 216.
//
// Nơi lưu: `ho_so_ky_thuat.thong_so_json -> 'dinh_muc_may'` = { barcode, nguon: 'TAY' | 'ERP', luc, dong: [{ may, vong, vai }] }.
//   `barcode` = mã HSKT lúc ghi: đổi phương án in sinh phiên bản HSKT mới và chép nguyên JSON ⇒ barcode khác là thông số cũ.
// ─────────────────────────────────────────────────────────────────────────────

const PHUT_VONG = { M1: 5, M2: 7, M3: 7, M4: 7, M5: 7, M6: 12, M7: 15, M8: 15 };
// Máy cùng nhóm có định mức như nhau ⇒ định mức biết ở 1 máy dùng được cho cả nhóm.
const NHOM_MAY = [['M1'], ['M2', 'M3', 'M4', 'M5'], ['M6'], ['M7', 'M8']];
const nhomCuaMay = (ma) => NHOM_MAY.find((n) => n.includes(ma)) || [ma];

// `pasbotext` → danh sách máy: 'M2-5' · 'M2-M5' · 'M1' · 'M1,M6' · 'M2-5/M6'. Số không gắn chữ M (và không nằm trong dải) bỏ qua.
function tachMay(text) {
  const out = new Set();
  for (const m of String(text == null ? '' : text).toUpperCase().matchAll(/M\s*(\d+)(?:\s*-\s*M?\s*(\d+))?/g)) {
    const tu = Number(m[1]); const den = m[2] ? Number(m[2]) : tu;
    for (let i = Math.min(tu, den); i <= Math.max(tu, den) && i - tu < 20; i += 1) out.add(`M${i}`);
  }
  return [...out];
}

const soDuong = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

function tinhSpGio({ mam, phutVong, vong, vai }) {
  const [m, p, v, t] = [mam, phutVong, vong, vai].map(soDuong);
  return m && p && v && t ? Math.floor((m * t * 60) / p / v) : null;
}

// Định mức người lập gõ tay trên lệnh cũ: M1 bị gõ đảo số 264 → 246 (và 492 thay vì 528). Người dùng chốt THEO FILE ⇒ nơi nào
//   ĐỌC lại định mức đã nhập để tính lịch thì quy về số của file; lệnh đã lưu giữ nguyên.
const GO_SAI = { M1: { sai: 246, dung: 264 } };
function dinhMucTheoFile(may, dm) {
  const n = soDuong(dm); const g = GO_SAI[may];
  return n && g && n % g.sai === 0 ? (n / g.sai) * g.dung : n;
}
// Gương SQL của `dinhMucTheoFile` (`may`, `dm` = biểu thức cột).
const DINH_MUC_THEO_FILE_SQL = (may, dm) => `CASE ${Object.entries(GO_SAI)
  .map(([ma, g]) => `WHEN ${may} = '${ma}' AND mod(${dm}::numeric, ${g.sai}) = 0 THEN ${dm}::numeric / ${g.sai} * ${g.dung}`).join(' ')} ELSE ${dm}::numeric END`;

// `vaipastext` → số tấm trên 1 khuôn: dạng 'a/b' lấy số SAU dấu '/' ('5/5' → 5 · '3/3' → 3); không có '/' lấy nguyên số ('12').
function tamTrenKhuon(text) {
  const s = String(text == null ? '' : text).trim();
  return soDuong(s.includes('/') ? s.slice(s.lastIndexOf('/') + 1).trim() : s);
}

// Các dòng proc `Mes_Spr_HSKT` trả về cho 1 HSKT → [{ may: ['M2', …], vong, vai }]. Vòng tháo = `vaipas` · vải = tấm/khuôn
//   (`tamTrenKhuon`). Không phải in máy (`lainmay` 0), `vaipas` = 0 hoặc thiếu số ⇒ bỏ dòng đó (rơi về định mức lệnh cũ / nhập tay).
function dongTuErp(rows) {
  const lay = (r, ten) => { const k = Object.keys(r || {}).find((x) => x.toLowerCase() === ten); return k ? r[k] : null; };
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    may: tachMay(lay(r, 'pasbotext')), vong: soDuong(lay(r, 'vaipas')), vai: tamTrenKhuon(lay(r, 'vaipastext')),
    lainmay: lay(r, 'lainmay'),
  })).filter((d) => d.may.length && d.vong && d.vai && !(d.lainmay != null && Number(d.lainmay) === 0))
    .map(({ may, vong, vai }) => ({ may, vong, vai }));
}

// Thông số của 1 HSKT còn dùng được (đúng barcode hiện tại) hay không.
const thongSoHopLe = (ts, barcode) => !!ts && Array.isArray(ts.dong) && ts.dong.length > 0
  && (!ts.barcode || !barcode || String(ts.barcode) === String(barcode));

// → { M2: { sp_gio, vong, vai, nguon }, … } cho những máy HSKT được chạy. `may` = [{ ma, mam, phut_vong }].
function dinhMucTheoMay(dong, may, nguon) {
  const out = {};
  for (const d of dong || []) {
    for (const m of may) {
      if (!d.may.includes(m.ma) || out[m.ma]) continue;
      const sp = tinhSpGio({ mam: m.mam, phutVong: m.phut_vong, vong: d.vong, vai: d.vai });
      if (sp) out[m.ma] = { sp_gio: sp, vong: d.vong, vai: d.vai, nguon };
    }
  }
  return out;
}

// Code phần bỏ đuôi màu (`…-F02-C01` → `…-F02`): cùng phim thì cùng cách in ⇒ dùng chung định mức lịch sử.
const khoaPhim = (maPhan) => String(maPhan || '').replace(/-C\d+$/i, '');
const HAU_TO_MAU_SQL = (cot) => `regexp_replace(${cot}, '-C[0-9]+$', '', 'i')`; // gương SQL của `khoaPhim`

module.exports = { PHUT_VONG, NHOM_MAY, nhomCuaMay, tachMay, tamTrenKhuon, tinhSpGio, dinhMucTheoFile, DINH_MUC_THEO_FILE_SQL, dongTuErp, thongSoHopLe, dinhMucTheoMay, khoaPhim, HAU_TO_MAU_SQL };

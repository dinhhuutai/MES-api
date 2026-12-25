// PHIM CŨ / PHIM MỚI ở READY Kỹ thuật (16/12/2026 — người dùng chốt). Nguồn DUY NHẤT của luật — FE chỉ đọc 3 trường gắn sẵn.
//   Mốc = lúc đợt vải lên MES từ ERP (cột "Thời gian ERP lên MES" — `tg_qua_ready` của dòng READY).
//   · Film xác nhận trong 60 phút sau mốc ⇒ PHIM CŨ (phim có sẵn, lấy nhanh).
//   · Xác nhận sau đó ⇒ PHIM MỚI; hạn của phim mới = 24 GIỜ từ mốc (25/12/2026, trước là 14:00 hôm sau;
//     số phút = `film_moi_phut` ở SLA Lead time) — xác nhận sau hạn ⇒ trễ.
//   · Chưa xác nhận: trong 60 phút đầu chưa biết (null); quá 60 phút ⇒ sẽ là phim mới, quá hạn 24 giờ ⇒ trễ.
//   Không lưu DB — suy từ 2 mốc giờ đã có (giờ xác nhận Film là của đợt, trả về READY giữ Film thì giữ luôn nhãn).
const CU_PHUT = 60;
const { leadTime } = require('./slaTheoGio');

const ms = (v) => { if (!v) return null; const t = new Date(v).getTime(); return Number.isFinite(t) ? t : null; };

// Mốc `t` (ms) + 24 giờ ⇒ ms.
const hanPhimMoi = (t) => t + (leadTime('film_moi_phut') || 1440) * 60000;

// ⇒ { phim_loai: 'CU' | 'MOI' | null, phim_han: ISO | null, phim_tre: boolean }
function phimCuMoi(tgLenMes, tgFilm, now = Date.now()) {
  const moc = ms(tgLenMes);
  if (moc == null) return { phim_loai: null, phim_han: null, phim_tre: false };
  const han = hanPhimMoi(moc);
  const film = ms(tgFilm);
  const den = film != null ? film : ms(now);
  const loai = den - moc <= CU_PHUT * 60000 ? (film != null ? 'CU' : null) : 'MOI';
  return { phim_loai: loai, phim_han: new Date(han).toISOString(), phim_tre: loai === 'MOI' && den > han };
}

module.exports = { phimCuMoi, hanPhimMoi, CU_PHUT };

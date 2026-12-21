'use strict';

// GIỜ HÀNH CHÍNH 07:30 → 16:30 giờ VN (25/10/2026, người dùng chốt — Test Run): NGOÀI giờ này QA xác nhận đạt /
// In không đạt thì Release 2 LUÔN (không chờ Kế hoạch duyệt). Chỉ xét GIỜ trong ngày, không xét thứ.
// Gương FE `frontend/src/utils/gioHanhChinh.js` — sửa cả hai.
const BD_PHUT = 7 * 60 + 30;
const KT_PHUT = 16 * 60 + 30;

function phutTrongNgayVN(d = new Date()) {
  const vn = new Date(new Date(d).getTime() + 7 * 3600 * 1000);
  return vn.getUTCHours() * 60 + vn.getUTCMinutes();
}

const trongGioHanhChinh = (d = new Date()) => {
  const p = phutTrongNgayVN(d);
  return p >= BD_PHUT && p < KT_PHUT;
};

// ─────────────────────────────────────────────────────────────────────────────
// HẠN SLA THEO GIỜ HÀNH CHÁNH (Lead time V.1, 21/12/2026 người dùng chốt) — GƯƠNG hàm SQL `han_hc` (mig 144).
//   Đồng hồ chỉ chạy trong [bd, nghi_tu) và [nghi_den, kt) giờ VN của ngày làm việc; thứ trong `thu_nghi`
//   (0 = CN … 6 = T7) / ngày trong `ngay_le` ('YYYY-MM-DD') đứng yên. Mốc ngoài giờ ⇒ đếm từ đoạn làm việc kế tiếp.
//   `cfg` = gia_tri của luật GIO_HANH_CHANH (`utils/slaTheoGio.js`). Sửa luật ⇒ sửa CẢ hàm SQL ở migration mới.
// ─────────────────────────────────────────────────────────────────────────────
const LECH_VN_MS = 7 * 3600 * 1000;
const hhmmPhut = (s) => { if (!s) return null; const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };

// ⇒ ms của thời điểm hết hạn (null khi thiếu dữ liệu / cấu hình hỏng).
function hanHc(moc, phut, cfg) {
  const t0 = moc instanceof Date ? moc.getTime() : new Date(moc).getTime();
  const n = Number(phut);
  if (!moc || Number.isNaN(t0) || !Number.isFinite(n) || !cfg) return null;
  if (n <= 0) return t0;
  const bd = hhmmPhut(cfg.bd); const kt = hhmmPhut(cfg.kt);
  if (bd == null || kt == null) return null;
  const coNghi = cfg.nghi_tu && cfg.nghi_den;
  const doan = coNghi
    ? [[bd, Math.min(hhmmPhut(cfg.nghi_tu), kt)], [Math.max(hhmmPhut(cfg.nghi_den), bd), kt]]
    : [[bd, kt]];
  const thuNghi = new Set((cfg.thu_nghi || []).map(Number));
  const le = new Set(cfg.ngay_le || []);
  const vn0 = new Date(t0 + LECH_VN_MS);
  let ngay = Date.UTC(vn0.getUTCFullYear(), vn0.getUTCMonth(), vn0.getUTCDate()); // 00:00 "giờ VN" dạng UTC
  const tVn = t0 + LECH_VN_MS;
  let con = n;
  for (let i = 0; i < 400; i += 1) {
    const d = new Date(ngay);
    const iso = d.toISOString().slice(0, 10);
    if (!thuNghi.has(d.getUTCDay()) && !le.has(iso)) {
      for (const [a, b] of doan) {
        const dau = Math.max(ngay + a * 60000, tVn);
        const cuoi = ngay + b * 60000;
        if (cuoi > dau) {
          const du = (cuoi - dau) / 60000;
          if (du >= con) return dau + con * 60000 - LECH_VN_MS;
          con -= du;
        }
      }
    }
    ngay += 86400000;
  }
  return null;
}

module.exports = { trongGioHanhChinh, phutTrongNgayVN, BD_PHUT, KT_PHUT, hanHc };

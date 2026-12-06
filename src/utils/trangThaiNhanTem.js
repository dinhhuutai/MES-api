'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// TRẠNG THÁI TEM TÁCH THEO NHÃN 15 · 16 · 17 (30/11/2026, người dùng hỏi tem 152608087766: "danh sách tem để Chờ sửa mà
//   hàng đã đi… cho cột đó thành 3 hàng: 15 đã giao, 16 chờ sửa / đã sửa, 17 chờ OQC / đã giao, tem 17 hiện nguyên barcode").
// `tem.trang_thai` chỉ là công đoạn KÉM TIẾN ĐỘ NHẤT (`recomputeTemStageMany`) ⇒ 1 tem 1.224 pcs có 1.155 chờ OQC + 45 chờ sửa
//   vẫn hiện "Chờ sửa". Hàm này đọc SỔ CÁI (DATABASE.md §5) + tem con 17 rồi trả cho mỗi dòng `nhan_tt`:
//   [{ nhan: '15' | '16' | '17', ma, loai?, ds: [{ ten, so, tone }] }] — số > 0 mới có mục.
//   · 15 = hàng KCS đạt của chính tem: chưa kiểm · chờ OQC · chờ giao · đã giao (nguồn KCS, trừ phần đã tách sang tem 17).
//   · 16 = nhãn hàng lỗi: chờ phân loại · chờ nhận sửa · đang sửa (luật `utils/choSua.js`) · sửa đạt · hủy; sửa đạt kiểu
//     CŨ (chưa tách tem 17) còn chờ OQC / chờ giao / đã giao theo nguồn SỬA.
//   · 17 = từng tem con sống (giao trước của KCS — `kcs_tach_id` — hoặc sửa đạt): SL + chờ OQC · chờ giao · đã giao; `ma` =
//     NGUYÊN barcode (ERP cấp riêng, không suy từ tem 15).
//   Dòng là chính tem 17 ⇒ chỉ 1 mục 17. Tem gia công (13) / tem HỦY ⇒ không gắn (FE giữ badge cũ).
// Tính năng hiển thị ⇒ FAIL-OPEN.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../config/db');
const { huChoPhanLoaiSql } = require('./choSua');

const COT = `t.id::text AS id, t.ma_tem, t.trang_thai, t.so_luong, t.sl_chenh_lech, t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy,
  t.sl_sua_dat, t.sl_sua_huy, t.sl_sua_tach, t.sl_oqc_dat, t.sl_oqc_dat_sua, t.sl_da_giao, t.sl_da_giao_sua,
  t.tem_goc_id::text AS tem_goc_id, to_jsonb(t)->>'sl_kcs_tach' AS sl_kcs_tach, to_jsonb(t)->>'sl_nhan_sua' AS sl_nhan_sua,
  to_jsonb(t)->>'kcs_tach_id' AS kcs_tach_id, COALESCE((to_jsonb(t)->>'cong_doan_dau')::boolean, false) AS cdd,
  EXISTS (SELECT 1 FROM phan_loai_loi p WHERE p.tem_id = t.id) AS co_pll, EXISTS (SELECT 1 FROM sua s WHERE s.tem_id = t.id) AS co_sua,
  ${huChoPhanLoaiSql('t')} AS hu_cho_pll`;
const SQL = `SELECT ${COT}, false AS la_con FROM tem t WHERE t.id = ANY($1::uuid[])
  UNION ALL SELECT ${COT}, true AS la_con FROM tem t WHERE t.tem_goc_id = ANY($1::uuid[]) AND t.trang_thai <> 'HUY'`.replace(/\s+/g, ' ');

const so = (v) => Number(v) || 0;
const muc = (ds, ten, n, tone) => { if (n > 0) ds.push({ ten, so: n, tone }); };

// Mục của 1 tem 17 (chính dòng, hoặc con của tem gốc).
function nhan17(t) {
  const ds = [];
  const choOqc = so(t.sl_kcs_dat) + so(t.sl_sua_dat) - so(t.sl_oqc_dat) - so(t.sl_sua_tach);
  muc(ds, 'Chờ OQC', choOqc, 'warning');
  muc(ds, 'Chờ giao', so(t.sl_oqc_dat) - so(t.sl_da_giao), 'info');
  muc(ds, 'Đã giao', so(t.sl_da_giao), 'success');
  if (!ds.length) ds.push({ ten: 'SL', so: so(t.sl_kcs_dat), tone: 'default' });
  return { nhan: '17', ma: t.ma_tem, loai: t.kcs_tach_id ? 'giao trước' : 'sửa đạt', sl: so(t.sl_kcs_dat), ds };
}

function nhanTemGoc(t, con) {
  const out = [];
  const tach = so(t.sl_kcs_tach);
  // 15 — hàng của chính tem.
  const d15 = [];
  if (t.trang_thai === 'IN' || t.trang_thai === 'DANG_PHOI') {
    muc(d15, t.trang_thai === 'IN' ? 'Đã in' : 'Đang phơi', so(t.so_luong), 'default');
  } else {
    const conKcs = t.cdd ? 0 : so(t.so_luong) + so(t.sl_chenh_lech) - (so(t.sl_kcs_dat) + so(t.sl_kcs_sua) + so(t.sl_kcs_huy));
    muc(d15, 'Chờ KCS', conKcs, 'info');
    if (t.cdd && t.trang_thai === 'CHO_CD_SAU') muc(d15, 'Ẩn — kiểm ở công đoạn kia', so(t.so_luong), 'info');
  }
  const oqcKcs = so(t.sl_oqc_dat) - so(t.sl_oqc_dat_sua);
  const giaoKcs = so(t.sl_da_giao) - so(t.sl_da_giao_sua);
  muc(d15, 'Chờ OQC', so(t.sl_kcs_dat) - tach - oqcKcs, 'warning');
  muc(d15, 'Chờ giao', oqcKcs - giaoKcs, 'info');
  muc(d15, 'Đã giao', giaoKcs, 'success');
  if (tach > 0) muc(d15, 'Tách tem 17', tach, 'default');
  out.push({ nhan: '15', ma: t.ma_tem, ds: d15 });

  // 16 — hàng lỗi.
  const hu = so(t.sl_kcs_sua) + so(t.sl_kcs_huy);
  if (hu > 0) {
    const d16 = [];
    const xl = so(t.sl_sua_dat) + so(t.sl_sua_huy);
    if (!t.co_pll && !t.co_sua) {
      muc(d16, 'Chờ phân loại lỗi', so(t.sl_kcs_sua), 'warning');
    } else {
      // Đã nhận hiệu lực = LEAST(GREATEST(sl_nhan_sua, đã xử lý), sl_kcs_sua); chưa mig 132 ⇒ coi như nhận hết.
      const nhan = t.sl_nhan_sua == null ? so(t.sl_kcs_sua) : Math.min(Math.max(so(t.sl_nhan_sua), xl), so(t.sl_kcs_sua));
      // OQC trả về ⇒ phân loại lỗi lại (02/12/2026, `utils/choSua.js huChoPhanLoaiSql`): phần chưa phân loại chưa vào Chờ nhận.
      const choPll = Math.min(so(t.hu_cho_pll), Math.max(so(t.sl_kcs_sua) - nhan, 0));
      muc(d16, 'Chờ phân loại lỗi (OQC trả về)', choPll, 'warning');
      muc(d16, 'Chờ nhận sửa', so(t.sl_kcs_sua) - nhan - choPll, 'warning');
      muc(d16, 'Đang sửa', nhan - xl, 'warning');
    }
    muc(d16, 'Sửa đạt', so(t.sl_sua_dat), 'success');
    // Sửa đạt kiểu cũ chưa tách tem 17 ⇒ còn đi OQC / giao theo nguồn SỬA trên chính tem gốc.
    const suaTach = so(t.sl_sua_tach) - tach;
    muc(d16, '· chờ OQC', so(t.sl_sua_dat) - so(t.sl_oqc_dat_sua) - suaTach, 'warning');
    muc(d16, '· chờ giao', so(t.sl_oqc_dat_sua) - so(t.sl_da_giao_sua), 'info');
    muc(d16, '· đã giao', so(t.sl_da_giao_sua), 'success');
    muc(d16, 'Hủy', so(t.sl_kcs_huy) + so(t.sl_sua_huy), 'danger');
    out.push({ nhan: '16', ma: `16${String(t.ma_tem).slice(2)}`, ds: d16 });
  }
  for (const c of con) out.push(nhan17(c));
  return out;
}

/** Gắn `nhan_tt` cho các dòng tem (có `id`, `ma_tem`, `trang_thai`). Trả cùng mảng. */
async function ganTrangThaiNhan(rows) {
  const ds = (Array.isArray(rows) ? rows : []).filter((r) => r && r.id && r.trang_thai !== 'HUY'
    && !/^13/.test(String(r.ma_tem || '')) && /^\d{12}$/.test(String(r.ma_tem || '')));
  if (!ds.length) return rows;
  try {
    const { rows: kq } = await query(SQL, [ds.map((r) => String(r.id))]);
    const goc = new Map(kq.filter((x) => !x.la_con).map((x) => [x.id, x]));
    const conTheoGoc = new Map();
    kq.filter((x) => x.la_con).forEach((x) => { const a = conTheoGoc.get(x.tem_goc_id) || []; a.push(x); conTheoGoc.set(x.tem_goc_id, a); });
    for (const r of ds) {
      const t = goc.get(String(r.id));
      if (!t) continue;
      r.nhan_tt = t.tem_goc_id ? [nhan17(t)]
        : nhanTemGoc(t, (conTheoGoc.get(t.id) || []).sort((a, b) => String(a.ma_tem).localeCompare(String(b.ma_tem))));
    }
  } catch (e) {
    console.warn(`[danh-sach-tem] Không tách được trạng thái theo nhãn: ${e.message}`);
  }
  return rows;
}

module.exports = { ganTrangThaiNhan, nhanTemGoc, nhan17 };

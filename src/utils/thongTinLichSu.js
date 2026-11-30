'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GẮN THÔNG TIN PHẦN IN VÀO DÒNG SIDEBAR "LỊCH SỬ" (08/11/2026, người dùng: "trong các modal lịch sử cho
// thêm thông tin từ khách hàng đến kích film").
//
// Mỗi dòng lịch sử (READY · QC READY · Release 1 · KH tạm · Test Run · Release 2 / Lập lại KH · KCS · Sửa ·
// OQC · QC in-line · Giao hàng) đã mang `ma_phan` (1 code phần, hoặc danh sách "A, B" khi lệnh gom set) ⇒
// tra 1 LẦN cho cả danh sách rồi gắn: `ten_khach_hang` · `ma_don_hang` · `ma_hang` · `mau_vai` · `kich_vai` ·
// `kich_phim` (gom set ⇒ các giá trị KHÁC NHAU nối ", ").
//   · Trường dòng đã có sẵn (vd READY có `ma_hang`) thì GIỮ — chỉ điền ô trống.
//   · Từ mig 121 cùng code phần có thể có 2 phần in (khác màu mực) — đơn / mã hàng / màu vải / kích của 2 phần
//     in đó là 1 dòng đơn ERP nên giống nhau ⇒ lấy phần in đang hoạt động, mới nhất.
//   · Tính năng phụ ⇒ FAIL-OPEN: tra lỗi thì trả nguyên danh sách (sidebar vẫn hiện như cũ).
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../config/db');

const TRUONG = ['ten_khach_hang', 'ma_don_hang', 'ma_hang', 'mau_vai', 'kich_vai', 'kich_phim'];

const tachMa = (s) => String(s == null ? '' : s).split(/\s*[,;]\s*/).map((x) => x.trim()).filter(Boolean);

const SQL = `
  SELECT DISTINCT ON (pin.ma_phan) pin.ma_phan, kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang,
         pin.mau_vai, pin.kich_vai, pin.kich_phim
  FROM phan_in pin
  JOIN ma_hang mh ON mh.id = pin.ma_hang_id
  JOIN don_hang dh ON dh.id = mh.don_hang_id
  LEFT JOIN khach_hang kh ON kh.id = dh.khach_hang_id
  WHERE pin.ma_phan = ANY($1::text[])
  ORDER BY pin.ma_phan, pin.dang_hoat_dong DESC, pin.created_date DESC`.replace(/\s+/g, ' ');

// ─────────────────────────────────────────────────────────────────────────────
// BADGE CÔNG ĐOẠN Ở SIDEBAR LỊCH SỬ / ĐÃ HOÀN THÀNH (30/11/2026, người dùng: "1 phần có nhiều hơn 1 công đoạn thì thêm badge
//   ép / in kiếng / logo / in ở code phần các màn"). Gắn cho dòng:
//   · `luong_sx` (luồng phần in — FE chỉ vẽ khi phần in 2 công đoạn) + `pa_cd_ep` (PA hiển thị của công đoạn ép theo tính
//     chất in: có công tắc Logo ⇒ 5 "Logo", còn lại 4 "Ép" — gương `luongSanXuat.paCongDoanSql`) — theo `ma_phan` (1 code
//     phần; dòng gom set nhiều code phần thì bỏ qua).
//   · `giai_doan` của LỆNH: theo `tem_id` (tem → phiếu → lệnh) · `lenh_id` · mã lệnh `LSX…` ở `doi_tuong` / `ma`.
//   Trường dòng đã có sẵn thì GIỮ. FAIL-OPEN như trên.
// ─────────────────────────────────────────────────────────────────────────────
const { LUONG_CO_LOGO, MA_TCIN_SQL } = require('./tinhChatIn');

const SQL_LUONG = `
  SELECT DISTINCT ON (pin.ma_phan) pin.ma_phan, pin.luong_sx,
         CASE WHEN EXISTS (SELECT 1 FROM tinh_chat_in tc WHERE tc.ma_chuan = ${MA_TCIN_SQL('pin.tinh_chat_in')}
                AND tc.dang_hoat_dong AND tc.luong = ANY($2::text[])) THEN 5 ELSE 4 END AS pa_cd_ep
  FROM phan_in pin
  WHERE pin.ma_phan = ANY($1::text[])
  ORDER BY pin.ma_phan, pin.dang_hoat_dong DESC, pin.created_date DESC`.replace(/\s+/g, ' ');
const SQL_GD_TEM = `SELECT t.id::text AS k, ls.giai_doan FROM tem t JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
  JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id WHERE t.id = ANY($1::uuid[])`.replace(/\s+/g, ' ');
const SQL_GD_LENH = `SELECT ls.id::text AS k, ls.ma_lenh_san_xuat AS ma, ls.giai_doan FROM lenh_san_xuat ls
  WHERE ls.id = ANY($1::uuid[]) OR ls.ma_lenh_san_xuat = ANY($2::text[])`.replace(/\s+/g, ' ');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maLenhCua = (r) => [r.doi_tuong, r.ma].map((x) => String(x || '').trim()).find((x) => /^LSX\d+$/i.test(x)) || null;

async function ganCongDoan(rows) {
  const ds = (Array.isArray(rows) ? rows : []).filter(Boolean);
  if (!ds.length) return rows;
  try {
    const ma = [...new Set(ds.map((r) => tachMa(r.ma_phan)).filter((m) => m.length === 1).map((m) => m[0]))];
    const temIds = [...new Set(ds.filter((r) => !r.giai_doan && UUID.test(String(r.tem_id || ''))).map((r) => String(r.tem_id)))];
    const lenhIds = [...new Set(ds.filter((r) => !r.giai_doan && !r.tem_id && UUID.test(String(r.lenh_id || ''))).map((r) => String(r.lenh_id)))];
    const maLenh = [...new Set(ds.filter((r) => !r.giai_doan && !r.tem_id && !r.lenh_id).map(maLenhCua).filter(Boolean))];
    const [pin, gdTem, gdLenh] = await Promise.all([
      ma.length ? query(SQL_LUONG, [ma, LUONG_CO_LOGO]) : { rows: [] },
      temIds.length ? query(SQL_GD_TEM, [temIds]) : { rows: [] },
      lenhIds.length || maLenh.length ? query(SQL_GD_LENH, [lenhIds, maLenh]) : { rows: [] },
    ]);
    const theoMa = new Map(pin.rows.map((x) => [x.ma_phan, x]));
    const theoTem = new Map(gdTem.rows.map((x) => [x.k, x.giai_doan]));
    const theoLenh = new Map(gdLenh.rows.flatMap((x) => [[x.k, x.giai_doan], [x.ma, x.giai_doan]]));
    for (const r of ds) {
      const m = tachMa(r.ma_phan);
      const p = m.length === 1 ? theoMa.get(m[0]) : null;
      if (p) {
        if (r.luong_sx == null) r.luong_sx = p.luong_sx;
        if (r.pa_cd_ep == null) r.pa_cd_ep = p.pa_cd_ep;
      }
      if (!r.giai_doan) {
        const gd = r.tem_id ? theoTem.get(String(r.tem_id))
          : r.lenh_id ? theoLenh.get(String(r.lenh_id)) : theoLenh.get(maLenhCua(r));
        if (gd) r.giai_doan = gd;
      }
    }
  } catch (e) {
    console.warn(`[lich-su] Không gắn được công đoạn: ${e.message}`);
  }
  return rows;
}

/**
 * @param {Array<object>} rows  dòng lịch sử có `ma_phan`
 * @returns {Promise<Array<object>>} cùng mảng (đã gắn trường + công đoạn — `ganCongDoan`)
 */
async function ganThongTinPhanIn(rows) {
  await ganCongDoan(rows);
  const ds = Array.isArray(rows) ? rows : [];
  const ma = [...new Set(ds.flatMap((r) => tachMa(r && r.ma_phan)))];
  if (!ma.length) return ds;
  let theoMa;
  try {
    const { rows: kq } = await query(SQL, [ma]);
    theoMa = new Map(kq.map((x) => [x.ma_phan, x]));
  } catch (e) {
    console.warn(`[lich-su] Không gắn được thông tin phần in: ${e.message}`);
    return ds;
  }
  for (const r of ds) {
    if (!r) continue;
    const info = tachMa(r.ma_phan).map((m) => theoMa.get(m)).filter(Boolean);
    if (!info.length) continue;
    for (const k of TRUONG) {
      if (r[k] != null && String(r[k]).trim() !== '') continue;
      const v = [...new Set(info.map((x) => x[k]).filter((x) => x != null && String(x).trim() !== ''))];
      r[k] = v.join(', ');
    }
  }
  return ds;
}

module.exports = { ganThongTinPhanIn, ganCongDoan, TRUONG };

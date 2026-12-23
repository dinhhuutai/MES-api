// NHÀ GIA CÔNG CỦA ĐỢT VẢI (ERP `NGC` → `dot_vai_ve.nha_gia_cong`, mig 072) — khóa so sánh khi GOM số lượng.
// ⚠⚠ 27/10/2026 (người dùng chốt): NGC đi theo ĐỢT VẢI; 1 phần in có 2 đợt của 2 nhà gia công khác nhau thì KHÔNG cộng
//   số lượng lại — mọi chỗ gom đợt / gộp lệnh cùng code phần (Release 1 · Gom đợt vải · Chờ chạy / Đang chạy · gộp lệnh
//   khi chạy / in tem · "Không test run" cộng vào lệnh đang chạy) phải thêm khóa này. Gương FE `utils/nhaGiaCong.js`.
//   Trống (NULL / '') là 1 giá trị riêng — không gom với đợt có NGC.
const khoaNgc = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toUpperCase();

const khoaNgcSql = (col) => `upper(regexp_replace(btrim(COALESCE(${col}, '')), '[[:space:]]+', ' ', 'g'))`;

// Khóa NGC của CẢ LỆNH = các NGC khác nhau của đợt có SL > 0 trong lệnh, ngăn '|' (lệnh sạch ⇒ 1 giá trị).
const khoaNgcLenhSql = (lenhCol) => `COALESCE((SELECT string_agg(DISTINCT ${khoaNgcSql('dvk.nha_gia_cong')}, '|' ORDER BY ${khoaNgcSql('dvk.nha_gia_cong')})
  FROM lenh_sx_dot_vai lk JOIN dot_vai_ve dvk ON dvk.id = lk.dot_vai_ve_id
  WHERE lk.lenh_san_xuat_id = ${lenhCol} AND COALESCE(lk.so_luong, 0) > 0), '')`.replace(/\s+/g, ' ');

const tenNgc = (k) => (k ? k : '(trống)');

// LỌC "NHÀ GIA CÔNG" CỦA LỆNH (21/12/2026 — ô lọc NGC ở KCS · Sửa · OQC · Giao hàng): lệnh có đợt mà NGC khớp mẫu `thamSo`
//   (`~*`, tham số đã qua `mauTim`). Cùng cột "Nhà gia công" của dòng (= các NGC của đợt trong lệnh).
const lenhCoNgcSql = (lenhCol, thamSo) => `EXISTS (SELECT 1 FROM lenh_sx_dot_vai lngc JOIN dot_vai_ve dngc ON dngc.id = lngc.dot_vai_ve_id WHERE lngc.lenh_san_xuat_id = ${lenhCol} AND dngc.nha_gia_cong ~* ${thamSo})`;

// CHUỖI NHÀ GIA CÔNG gửi ERP (phiếu giao `@pNGC nvarchar(20)`, 23/12/2026): các NGC khác nhau ngăn dấu phẩy, bỏ trùng theo `khoaNgc`.
//   Quá `dai` ký tự ⇒ chỉ giữ các tên TRỌN VẸN vừa chỗ (cắt giữa tên là ERP hiểu sang nhà khác); 1 tên đã dài hơn `dai` ⇒ cắt cứng.
function chuoiNgc(ds, dai = 20) {
  const m = new Map();
  (ds || []).forEach((v) => { const t = String(v == null ? '' : v).trim().replace(/\s+/g, ' '); if (t && !m.has(khoaNgc(t))) m.set(khoaNgc(t), t); });
  let kq = '';
  for (const t of m.values()) {
    const moi = kq ? `${kq},${t}` : t.slice(0, dai);
    if (moi.length <= dai) kq = moi;
  }
  return kq;
}

module.exports = { chuoiNgc, khoaNgc, khoaNgcSql, khoaNgcLenhSql, tenNgc, lenhCoNgcSql };

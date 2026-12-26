'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// TRA HỌ TÊN → MÃ SỐ NHÂN VIÊN (= `nguoi_dung.ten_dang_nhap`, ERP tạo tài khoản theo mã nhân viên).
//
// Dùng cho các trường NGƯỜI gửi sang ERP mà MES chỉ lưu HỌ TÊN (12/10/2026, người dùng chốt "các câu gửi dữ
// liệu xuống ERP đều đổi thành mã số nhân viên"): chuyền trưởng (`phieu_san_xuat.chuyen_truong`) và thợ in
// (`phan_cong_san_xuat.tho_in`) — 2 ô này lưu TÊN, lại cho gõ tay. Ca trưởng có sẵn `ca_truong_id` nên lấy
// thẳng từ tài khoản, không qua đây.
//
// Luật khớp: họ tên so KHÔNG phân biệt hoa/thường, khoảng trắng thừa, dạng Unicode dựng sẵn/tổ hợp.
//   · đúng 1 tài khoản ⇒ mã của tài khoản đó;
//   · nhiều tài khoản cùng họ tên ⇒ ưu tiên tài khoản ĐANG HOẠT ĐỘNG; vẫn > 1 ⇒ KHÔNG đoán (trả null) —
//     đo prod 12/10/2026: 2 cặp trùng họ tên / 313 tài khoản;
//   · không có tài khoản (tên gõ tay) ⇒ null. Bên gọi tự lùi về cách gửi cũ.
//
// ⚠ So trong JS chứ không `upper()` trong SQL: `upper()` của Postgres phụ thuộc collation của DB với chữ có dấu.
// ⚠ KHÔNG BAO GIỜ ném lỗi (chiều đẩy ERP chạy ngầm): đọc DB hỏng ⇒ dùng bảng đang nhớ, chưa có thì bảng rỗng
//   (= không tra được ai ⇒ gửi như cũ). Nhớ 60 s — danh sách tài khoản chỉ ~300 dòng.
// ─────────────────────────────────────────────────────────────────────────────
const { query } = require('../config/db');

const NHO_MS = 60 * 1000;
let bangNho = null;
let napLuc = 0;
let dangNap = null;

const chuanTen = (s) => String(s == null ? '' : s).normalize('NFC').trim().replace(/\s+/g, ' ').toUpperCase();

// Hàm thuần: danh sách tài khoản → Map(họ tên chuẩn → mã | null khi trùng họ tên không phân biệt được).
function dungBang(rows) {
  const hoatDong = new Map();
  const daTat = new Map();
  for (const r of rows || []) {
    const ten = chuanTen(r.ho_ten);
    const ma = String(r.ten_dang_nhap == null ? '' : r.ten_dang_nhap).trim();
    if (!ten || !ma) continue;
    const m = r.dang_hoat_dong === false ? daTat : hoatDong;
    if (!m.has(ten)) m.set(ten, new Set());
    m.get(ten).add(ma);
  }
  const bang = new Map();
  for (const ten of new Set([...hoatDong.keys(), ...daTat.keys()])) {
    const ds = hoatDong.get(ten) || daTat.get(ten);
    bang.set(ten, ds.size === 1 ? [...ds][0] : null);
  }
  // Tập mọi mã số nhân viên đang có (09/11/2026): bên gọi đưa SẴN mã (vd người kiểm Sh6 chọn từ tài khoản) ⇒ giữ nguyên mã,
  //   không coi là "tên không tra được".
  bang.maCo = new Set([...hoatDong.values(), ...daTat.values()].flatMap((x) => [...x]));
  return bang;
}

async function napBang() {
  if (bangNho && Date.now() - napLuc < NHO_MS) return bangNho;
  if (!dangNap) {
    dangNap = query('SELECT ho_ten, ten_dang_nhap, dang_hoat_dong FROM nguoi_dung')
      .then(({ rows }) => { bangNho = dungBang(rows); napLuc = Date.now(); return bangNho; })
      .catch((e) => {
        console.error(`[erp] ✗ Không đọc được danh sách tài khoản để tra mã số nhân viên: ${e.message}`);
        return bangNho || new Map();
      })
      .finally(() => { dangNap = null; });
  }
  return dangNap;
}

// "TÊN - MSNV" (02/12/2026, người dùng: ô phân công Sản xuất ghi "<tên> - <msnv>"): tách phần mã sau dấu gạch CUỐI.
//   Không có dạng đó ⇒ { ten: nguyên chuỗi, ma: null }.
function tachMsnv(s) {
  const tho = String(s == null ? '' : s).trim();
  const m = tho.match(/^(.*\S)\s+-\s+(\d{3,})$/); // MSNV toàn số (vd 011800635)
  return m ? { ten: m[1].trim(), ma: m[2] } : { ten: tho, ma: null };
}

// Trả hàm tra đồng bộ `(họ tên) → mã số nhân viên | null` trên bảng vừa nạp.
// Chuỗi "Tên - MSNV" mà MSNV là mã có thật ⇒ lấy THẲNG mã đó (đúng người kể cả khi trùng họ tên); không có thật ⇒ tra theo phần tên.
async function boTraMaNhanVien() {
  const bang = await napBang();
  return (ten) => {
    const { ten: chiTen, ma: maGhi } = tachMsnv(ten);
    if (maGhi && bang.maCo && bang.maCo.has(maGhi)) return maGhi;
    const ma = bang.get(chuanTen(chiTen));
    if (ma) return ma;
    return bang.maCo && bang.maCo.has(chiTen) ? chiTen : null;
  };
}

// KIỂM MÃ SỐ NHÂN VIÊN TRƯỚC KHI LƯU PHÂN CÔNG (26/12/2026, tem 152608096984: chuyền trưởng "CHAU PHAN - 012201029." ⇒ ERP nhận mã
//   dư dấu chấm). `chuoi` = 1 hoặc nhiều người ngăn dấu phẩy. Mỗi người: chỉ TÊN (không số, không " - ") ⇒ cho qua (chưa có tài
//   khoản); "Tên - mã" hoặc chỉ mã ⇒ mã phải TOÀN CHỮ SỐ và có trong `maCo` (rỗng / không đọc được ⇒ chỉ kiểm chữ số).
//   Trả câu lỗi đầu tiên | null. Gương FE (chỉ phần chữ số) `utils/maNhanVien.js`.
function loiMaNhanVien(chuoi, maCo = null) {
  for (const nguoi of String(chuoi == null ? '' : chuoi).split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = nguoi.match(/^(?:.*\S)?\s+-(?:\s+(.*))?$/) || nguoi.match(/^-\s*(.*)$/);
    if (!m && !/\d/.test(nguoi)) continue;
    const ma = (m ? m[1] || '' : nguoi).trim();
    if (!ma) return `"${nguoi}" thiếu mã số nhân viên sau dấu gạch`;
    if (!/^\d+$/.test(ma)) return `"${nguoi}": mã số nhân viên chỉ được gồm chữ số, đang có ký tự lạ "${ma.replace(/\d/g, '').trim() || ' '}"`;
    if (maCo && maCo.size && !maCo.has(ma)) return `"${nguoi}": mã số ${ma} (${ma.length} số) không có trong danh sách nhân viên — kiểm lại có gõ dư / thiếu số không`;
  }
  return null;
}
// Mã không thấy trong bảng đang nhớ ⇒ đọc lại 1 lần (tài khoản vừa tạo) rồi mới kết luận.
async function kiemMaNhanVien(chuoi) {
  const loi = loiMaNhanVien(chuoi, (await napBang()).maCo);
  if (!loi || loiMaNhanVien(chuoi)) return loi;
  napLuc = 0;
  return loiMaNhanVien(chuoi, (await napBang()).maCo);
}

module.exports = { loiMaNhanVien, kiemMaNhanVien, boTraMaNhanVien, dungBang, chuanTen, tachMsnv, _xoaNho: () => { bangNho = null; napLuc = 0; } };

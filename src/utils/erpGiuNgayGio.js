'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// "GỬI LẠI ERP" GIỮ ĐÚNG NGÀY GIỜ CỦA LẦN GỬI CŨ (30/11/2026, người dùng: "các lịch sử gửi lại ERP, khi bấm gửi lại tôi muốn
//   giữ đúng cái thời gian ngày giờ gửi của lần cũ luôn").
// Trước đây gửi lại DỰNG LẠI thân từ dữ liệu hiện tại và chỉ giữ NGÀY chứng từ ⇒ `Tugio` / `Dengio` / `Ngayca`… có thể khác lần
//   đầu (đo prod: 31 / 427 lượt gửi lại Sh6 trong 20 ngày lệch giờ). Nay trong lượt "Gửi lại" (nút ở Cài đặt API › Lịch sử +
//   hàng đợi tự gửi lại — `caidatapi/guiLai.js` với `opts.giuNgayGio`), MỌI trường ngày / giờ của thân gửi (khóa có chữ "ngay"
//   / "gio": Ngayct · Ngayca · Tugio · Dengio · …) lấy lại GIÁ TRỊ ĐÃ GỬI lần cũ — chỉ khi thân mới CÓ khóa đó và lần cũ có giá
//   trị. Số lượng / người / mã vẫn dựng lại như cũ (các bản vá thân vẫn áp).
// · Ngữ cảnh qua AsyncLocalStorage, CHỈ áp cho ĐÚNG mã API đang gửi lại (lượt gửi lại có thể kéo theo kênh khác — không đụng).
// · Định dạng theo thân MỚI (giá trị mới đuôi `Z` ⇒ đổi giá trị cũ sang dạng `Z`; 'YYYY/MM/DD HH:mm:ss' ⇒ dạng VN) — dòng cũ
//   trước 02/10/2026 lưu dạng khác vẫn gửi đúng (`utils/erpNgayGio.js`).
// · Sửa tem / Sửa & gửi KHÔNG đi qua đây (người dùng cố ý đổi ngày giờ).
// · NGƯỜI GỬI cũng giữ (15/12/2026, người dùng: "gửi lại ERP thì vẫn giữ đúng dữ liệu của người gửi cũ, vẫn MSNV người cũ"):
//   các trường người `KHOA_NGUOI` (nhanvien · user · NguoiHuy · Catruong · Chuyentruong · dsthoin) lấy lại giá trị đã gửi —
//   nút bấm tay trước đây gửi MSNV của NGƯỜI BẤM. Cùng điều kiện: thân mới có khóa đó + lần cũ có giá trị.
// ─────────────────────────────────────────────────────────────────────────────

const { AsyncLocalStorage } = require('async_hooks');
const { ngayGioErp } = require('./erpNgayGio');

const als = new AsyncLocalStorage();
const LA_NGAY_GIO = /ngay|gio/i;
const KHOA_NGUOI = new Set(['nhanvien', 'user', 'nguoihuy', 'catruong', 'chuyentruong', 'dsthoin']);
const giuKhoa = (k) => LA_NGAY_GIO.test(k) || KHOA_NGUOI.has(String(k).toLowerCase());
const MAU_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const MAU_VN = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/;

/** Chạy `fn` trong ngữ cảnh giữ ngày giờ + người gửi của thân cũ `guiCu` cho mã API `ma`. */
function chay(ma, guiCu, fn) {
  const cu = {};
  Object.entries(guiCu || {}).forEach(([k, v]) => {
    if (giuKhoa(k) && v != null && String(v).trim() !== '') cu[k] = v;
  });
  if (!Object.keys(cu).length) return fn();
  return als.run({ ma: String(ma || '').replace(/_LOI$/, ''), cu, doi: [] }, fn);
}

// Đổi giá trị cũ về đúng định dạng của giá trị mới.
function theoDang(k, cu, moi) {
  if (!LA_NGAY_GIO.test(k)) return cu; // trường người: giữ nguyên chuỗi đã gửi
  if (typeof moi === 'string' && MAU_Z.test(moi)) return ngayGioErp(cu, 'Z');
  if (typeof moi === 'string' && MAU_VN.test(moi)) return ngayGioErp(cu, 'VN');
  return cu;
}

/** Áp ngày giờ + người gửi cũ vào `body` (sửa tại chỗ) nếu đang trong lượt gửi lại của đúng `ma`. Trả danh sách khóa đã đổi. */
function apVao(ma, body) {
  const s = als.getStore();
  if (!s || !body || typeof body !== 'object' || s.ma !== String(ma || '').replace(/_LOI$/, '')) return [];
  const doi = [];
  Object.keys(body).forEach((k) => {
    if (!giuKhoa(k) || !Object.prototype.hasOwnProperty.call(s.cu, k)) return;
    const v = theoDang(k, s.cu[k], body[k]);
    if (v != null && v !== body[k]) { doi.push(k); body[k] = v; }
  });
  if (doi.length) console.log(`[gui-lai] Giữ ngày giờ / người gửi lần gửi cũ (${ma}): ${doi.join(', ')}`);
  return doi;
}

module.exports = { chay, apVao };

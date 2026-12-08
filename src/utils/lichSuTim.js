'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// SIDEBAR LỊCH SỬ: THEO NGÀY HOẶC TÌM MỌI NGÀY THEO MÃ (01/11/2026, người dùng báo: "tìm code phần phải chọn đúng
// ngày mới ra, clear ngày thì không thấy gì — không có ngày thì phải tìm theo code phần").
//   · có `date`                ⇒ như cũ: mọi lượt của ngày đó (ô tìm lọc ở FE).
//   · không `date`, có `q` ≥ 3 ⇒ tìm MỌI NGÀY: lượt có code phần / mã TDTHĐH (hoặc mã riêng của dòng: mã tem, mã
//                                lệnh, mã phiếu…) khớp `q`, tối đa `TOI_DA_TIM` lượt mới nhất.
//   · không cả hai             ⇒ hôm nay (hành vi cũ của mọi controller).
// Cùng 1 tham số SQL ($p) mang NGÀY hoặc MẪU TÌM (`mauTim`) ⇒ câu cũ chỉ đổi đúng điều kiện ngày.
// ⚠ Các mảnh dưới đây được nhúng vào câu `.replace(/\s+/g,' ')` — KHÔNG đặt comment `--` bên trong.
// ─────────────────────────────────────────────────────────────────────────────
const { mauTim } = require('./timKiem');
const { ngayHomNayVN } = require('./khoangNgay');
const { timTem } = require('./temPrefix');

const TOI_DA_TIM = 500;
const TU_KHOA_TOI_THIEU = 3;
const VN = "AT TIME ZONE 'Asia/Ho_Chi_Minh'";

// KHOẢNG NGÀY (`?den`, 08/12/2026 — Đã hoàn thành OQC chọn nhiều ngày): có `date` + `den` ⇒ mọi lượt từ `date` tới `den`
//   (đảo nếu ngược; tối đa `TOI_DA_NGAY` ngày). 1 tham số SQL mang "từ|đến" (`giaTri`) ⇒ câu cũ không đổi số tham số.
//   Chỉ có tác dụng ở câu dùng `ngayHoacTim` + `giaTri`; màn không gửi `den` thì y như cũ.
const TOI_DA_NGAY = 62;
const NGAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Đọc `?date` + `?den` + `?q` của request ⇒ { date, den, tim } (ngày hoặc tìm, không cả hai).
function thamSoLichSu(qs = {}) {
  let date = String(qs.date || '').trim();
  let den = String(qs.den || '').trim();
  if (date) {
    if (!NGAY_RE.test(den) || !NGAY_RE.test(date) || den === date) return { date, tim: null };
    if (den < date) [date, den] = [den, date];
    const soNgay = (Date.parse(`${den}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86400000 + 1;
    if (soNgay > TOI_DA_NGAY) {
      const AppError = require('./AppError');
      throw new AppError(`Chọn tối đa ${TOI_DA_NGAY} ngày`, { status: 422, errorCode: 'KHOANG_NGAY_QUA_DAI' });
    }
    return { date, den, tim: null };
  }
  const q = String(qs.q || '').trim();
  // `timTem` (20/11/2026): mã tem ERP 12 số ⇒ bỏ 2 số đầu ⇒ gõ nhãn 16 / tem 15 / tem 17 đều khớp phần đuôi.
  if (q.length >= TU_KHOA_TOI_THIEU) return { date: null, tim: mauTim(timTem(q)) };
  return { date: ngayHomNayVN(), tim: null };
}

// Nhận cả chuỗi ngày cũ (service gọi kiểu cũ) lẫn object { date, tim }.
const chuan = (ls) => (ls && typeof ls === 'object' ? ls : { date: ls || ngayHomNayVN(), tim: null });
const giaTri = (ls) => (ls.date ? (ls.den ? `${ls.date}|${ls.den}` : ls.date) : ls.tim);
const gioiHan = (ls) => (ls.date ? '' : ` LIMIT ${TOI_DA_TIM}`);

// Phần in khớp mẫu (code phần hoặc mã TDTHĐH — danh sách mã ngăn dấu phẩy nên khớp CHỨA là đủ).
const phanInKhop = (pinIdCol, p) =>
  `${pinIdCol} IN (SELECT pk.id FROM phan_in pk WHERE pk.ma_phan ~* ${p} OR pk.barcode ~* ${p})`;
// Lệnh có ÍT NHẤT 1 phần in khớp (lệnh gom set khớp khi bất kỳ phần in nào khớp).
const lenhKhop = (lenhCol, p) =>
  `${lenhCol} IN (SELECT lk.lenh_san_xuat_id FROM lenh_sx_dot_vai lk JOIN dot_vai_ve dk ON dk.id = lk.dot_vai_ve_id WHERE ${phanInKhop('dk.phan_in_id', p)})`;
// Tem khớp: chính mã tem, hoặc phần in của lệnh (qua phiếu), hoặc đợt vải gắn thẳng tem (tem gia công 13).
// ⚠ 20/11/2026 (người dùng: "tem 15 giao trước + tem 17 của nó tìm khó — nhập tem nào cũng phải ra"): khớp CẢ tem gốc ↔ tem
//   con — lượt KCS / Sửa ghi trên TEM 15 nhưng sidebar hiện mã TEM 17 đã tách; OQC / giao ghi trên tem 17. Gõ tem 17 ⇒ ra lượt
//   của tem gốc của nó; gõ tem 15 ⇒ ra cả lượt của các tem 17 con.
const temKhop = (t, p) =>
  `(${t}.ma_tem ~* ${p} OR ${t}.id IN (SELECT tcn.tem_goc_id FROM tem tcn WHERE tcn.tem_goc_id IS NOT NULL AND tcn.ma_tem ~* ${p}) OR ${t}.tem_goc_id IN (SELECT tgc.id FROM tem tgc WHERE tgc.ma_tem ~* ${p}) OR ${t}.phieu_san_xuat_id IN (SELECT pp.id FROM phieu_san_xuat pp WHERE ${lenhKhop('pp.lenh_san_xuat_id', p)}) OR ${t}.dot_vai_ve_id IN (SELECT dt.id FROM dot_vai_ve dt WHERE ${phanInKhop('dt.phan_in_id', p)}))`;

// Điều kiện thay cho "(cột thời gian giờ VN)::date = $p::date".
const ngayHoacTim = (ls, cotTg, p, khop) => {
  if (!ls.date) return `(${khop})`;
  if (ls.den) return `(${cotTg} ${VN})::date BETWEEN split_part(${p}, '|', 1)::date AND split_part(${p}, '|', 2)::date`;
  return `(${cotTg} ${VN})::date = ${p}::date`;
};

// Danh sách code phần của 1 lệnh — để dòng lịch sử mang code phần (ô tìm FE quét được).
const maPhanLenhSql = (lenhCol) =>
  `(SELECT string_agg(DISTINCT pm.ma_phan, ', ') FROM lenh_sx_dot_vai lm JOIN dot_vai_ve dm ON dm.id = lm.dot_vai_ve_id JOIN phan_in pm ON pm.id = dm.phan_in_id WHERE lm.lenh_san_xuat_id = ${lenhCol})`;
// Code phần của 1 tem (qua phiếu → lệnh; tem gia công qua đợt vải).
const maPhanTemSql = (t) =>
  `COALESCE((SELECT ${maPhanLenhSql('pt.lenh_san_xuat_id')} FROM phieu_san_xuat pt WHERE pt.id = ${t}.phieu_san_xuat_id), (SELECT pd.ma_phan FROM dot_vai_ve dd JOIN phan_in pd ON pd.id = dd.phan_in_id WHERE dd.id = ${t}.dot_vai_ve_id))`;

module.exports = {
  TOI_DA_TIM, TU_KHOA_TOI_THIEU, thamSoLichSu, chuan, giaTri, gioiHan,
  phanInKhop, lenhKhop, temKhop, ngayHoacTim, maPhanLenhSql, maPhanTemSql,
};

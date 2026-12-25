'use strict';

// ─── MỐC TRIỂN KHAI OQC 100% (22/12/2026, người dùng chốt) ─────────────────────────────────────────────────────────────
// OQC làm hằng ngày từ 01/12/2026; trước đó bảng `oqc` chỉ có lượt SCRIPT dọn tồn (02/10, 25/10, 14/11, 30/11). Dữ liệu FINISH /
//   DONE chỉ tính phần in đã đi OQC thật ⇒ phần in có tem qua OQC TRƯỚC mốc (mọi lượt, kể cả lượt đã hủy) bị ẨN khỏi mọi màn
//   Finish / DONE: Danh sách đã / chưa finish (+ Excel, mục tiêu, sĩ số, Sửa trễ hạn) · Báo cáo tổng finish · Danh sách đã /
//   chưa DONE · Báo cáo tổng DONE. KHÔNG áp cho các màn khác (Theo dõi PO, điều phối, tiến độ giao…) và các thao tác ghi.
// Tập phần in cố định (mốc đã qua) ⇒ đọc 1 lần, giữ trong bộ nhớ `GIU_MS` (~0,35 s / lần đọc, ~17 nghìn lượt OQC).
// Phần in của tem = `PIN_CUA_TEM` (như mọi số của danh sách finish).

const { query } = require('../config/db');

const MOC_OQC_100 = '2026-12-01';
const GIU_MS = 6 * 60 * 60 * 1000;

// Câu con: mã phần in có OQC trước mốc. Nạp lười `PIN_CUA_TEM` (danhSachFinish ⇒ luongSanXuat … tránh vòng require).
const pinTruocOqcSql = () => {
  const { PIN_CUA_TEM } = require('../modules/quality/danhSachFinish');
  // Bọc lọc NULL: câu này còn dùng trong `NOT IN (…)` (sĩ số) — 1 NULL là NOT IN luôn sai.
  return `SELECT zq.phan_in_id FROM (SELECT DISTINCT ${PIN_CUA_TEM} AS phan_in_id FROM oqc zo JOIN tem t ON t.id = zo.tem_id
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
   WHERE zo.created_date < (('${MOC_OQC_100}'::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')) zq
   WHERE zq.phan_in_id IS NOT NULL`.replace(/\s+/g, ' ');
};

// ─── PHẦN IN THÁNG CŨ CHƯA FINISH (25/12/2026, người dùng chốt "ẩn ở mọi màn Finish/DONE") ─────────────────────────────
// Phần in CHƯA finish mà ngày chạy / hoàn tất gần nhất (cột "Ngày chạy / hoàn tất" của Danh sách chưa finish) TRƯỚC mốc
//   `MOC_OQC_100` ⇒ ẩn cùng chỗ với luật trên. Vẫn hiện khi còn việc của tháng này: có đợt vải về từ mốc, hoặc có lệnh tạo từ mốc.
//   Đã finish (kể cả hàng chạy tháng cũ finish trong tháng 12) KHÔNG bị ẩn. Không ghi gì vào DB; trạng thái đổi được ⇒ giữ 10 phút.
const GIU_CU_MS = 10 * 60 * 1000;
const MOC_SQL = `(('${MOC_OQC_100}'::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
const UNG_THANG_CU = `SELECT dv.phan_in_id FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
    JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ls.id JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id
   WHERE ps.trang_thai <> 'HUY' GROUP BY dv.phan_in_id HAVING max(ps.tg_bd) < ${MOC_SQL}
     AND NOT EXISTS (SELECT 1 FROM dot_vai_ve d2 WHERE d2.phan_in_id = dv.phan_in_id AND d2.trang_thai NOT IN ('DA_GOP','DA_HUY')
       AND d2.created_date >= ${MOC_SQL})
     AND NOT EXISTS (SELECT 1 FROM dot_vai_ve d3 JOIN lenh_sx_dot_vai l3 ON l3.dot_vai_ve_id = d3.id
       JOIN lenh_san_xuat s3 ON s3.id = l3.lenh_san_xuat_id AND s3.trang_thai <> 'HUY'
       WHERE d3.phan_in_id = dv.phan_in_id AND s3.created_date >= ${MOC_SQL})`.replace(/\s+/g, ' ');
const ngayChay = (f) => ((f.dk && f.dk.CHAY) || !f.ngay_chay ? f.ngay_hoan_tat : f.ngay_chay);
let _cu = null; // { set, at }
let _dangCu = null;
async function pinThangCu() {
  if (_cu && Date.now() - _cu.at < GIU_CU_MS) return _cu.set;
  if (!_dangCu) {
    _dangCu = (async () => {
      const [{ rows }, oqc] = await Promise.all([query(UNG_THANG_CU), pinTruocOqc()]);
      const ids = rows.map((r) => String(r.phan_in_id)).filter((id) => !oqc.has(id));
      const fs = ids.length ? await require('../modules/quality/finishPhanIn').docFinish({ cheDo: 'IDS', ids }) : [];
      const set = new Set(fs.filter((f) => !f.finish && ngayChay(f) && ngayChay(f) < MOC_OQC_100).map((f) => String(f.phan_in_id)));
      _cu = { set, at: Date.now() };
      return set;
    })().finally(() => { _dangCu = null; });
  }
  return _dangCu;
}

let _tap = null; // { set, at }
let _dang = null;
async function pinTruocOqc() {
  if (_tap && Date.now() - _tap.at < GIU_MS) return _tap.set;
  if (!_dang) {
    _dang = query(pinTruocOqcSql())
      .then(({ rows }) => {
        const set = new Set(rows.map((r) => String(r.phan_in_id)));
        _tap = { set, at: Date.now() };
        return set;
      })
      .finally(() => { _dang = null; });
  }
  return _dang;
}

// Bỏ dòng / mã phần in có OQC trước mốc + phần in tháng cũ chưa finish. `key` = tên trường mã phần in của dòng.
async function boTruocOqc(rows, key = 'phan_in_id') {
  if (!rows || !rows.length) return rows || [];
  const [cu, thangCu] = await Promise.all([pinTruocOqc(), pinThangCu()]);
  return rows.filter((r) => { const id = String(r && typeof r === 'object' ? r[key] : r); return !cu.has(id) && !thangCu.has(id); });
}

module.exports = { MOC_OQC_100, pinTruocOqc, pinTruocOqcSql, pinThangCu, boTruocOqc };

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

// Bỏ dòng / mã phần in có OQC trước mốc. `key` = tên trường mã phần in của dòng.
async function boTruocOqc(rows, key = 'phan_in_id') {
  if (!rows || !rows.length) return rows || [];
  const cu = await pinTruocOqc();
  return rows.filter((r) => !cu.has(String(r && typeof r === 'object' ? r[key] : r)));
}

module.exports = { MOC_OQC_100, pinTruocOqc, pinTruocOqcSql, boTruocOqc };

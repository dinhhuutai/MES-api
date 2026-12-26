'use strict';

// ─── MỐC TRIỂN KHAI OQC 100% (22/12/2026, người dùng chốt) ─────────────────────────────────────────────────────────────
// OQC làm hằng ngày từ 01/12/2026; trước đó bảng `oqc` chỉ có lượt SCRIPT dọn tồn (02/10, 25/10, 14/11, 30/11). Dữ liệu FINISH /
//   DONE chỉ tính phần in đã đi OQC thật ⇒ phần in có tem qua OQC TRƯỚC mốc (mọi lượt, kể cả lượt đã hủy) bị ẨN khỏi mọi màn
//   Finish / DONE: Danh sách đã / chưa finish (+ Excel, mục tiêu, sĩ số) · Báo cáo tổng finish · Danh sách đã /
//   chưa DONE · Báo cáo tổng DONE. KHÔNG áp cho các màn khác (Theo dõi PO, điều phối, tiến độ giao, nút Sửa trễ hạn…) và các thao tác ghi.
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
// ─── PHẦN IN CŨ CHƯA QUÉT VÀO KHO (26/12/2026, người dùng chốt "bỏ hết 676") ──────────────────────────────────────────
// Giao nhận tích tem (quét vào kho) thật hằng ngày từ `MOC_QUET_KHO`; trước đó phần lớn là script tích hàng loạt. Phần in CHƯA finish
//   mà ngày chạy / hoàn tất gần nhất TRƯỚC mốc và KHÔNG có tem nào tích giao từ mốc ⇒ ẩn cùng chỗ (kể cả còn lệnh chưa chạy xong).
//   Tự hiện lại khi: tích 1 tem · có đợt vải / lệnh tạo từ `MOC_VIEC_MOI` (ngày chốt luật) · chạy lại (ngày chạy ≥ mốc).
const MOC_QUET_KHO = '2026-12-14';
const MOC_VIEC_MOI = '2026-12-26';
const GIU_CU_MS = 10 * 60 * 1000;
const mocSql = (moc) => `(('${moc}'::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
// Ứng viên: mọi phiếu chạy trước `mocChay`, không có đợt vải / lệnh sống nào tạo từ `mocMoi`.
const ungCuSql = (mocChay, mocMoi) => `SELECT dv.phan_in_id FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
    JOIN lenh_sx_dot_vai l ON l.lenh_san_xuat_id = ls.id JOIN dot_vai_ve dv ON dv.id = l.dot_vai_ve_id
   WHERE ps.trang_thai <> 'HUY' GROUP BY dv.phan_in_id HAVING max(ps.tg_bd) < ${mocSql(mocChay)}
     AND NOT EXISTS (SELECT 1 FROM dot_vai_ve d2 WHERE d2.phan_in_id = dv.phan_in_id AND d2.trang_thai NOT IN ('DA_GOP','DA_HUY')
       AND d2.created_date >= ${mocSql(mocMoi)})
     AND NOT EXISTS (SELECT 1 FROM dot_vai_ve d3 JOIN lenh_sx_dot_vai l3 ON l3.dot_vai_ve_id = d3.id
       JOIN lenh_san_xuat s3 ON s3.id = l3.lenh_san_xuat_id AND s3.trang_thai <> 'HUY'
       WHERE d3.phan_in_id = dv.phan_in_id AND s3.created_date >= ${mocSql(mocMoi)})`.replace(/\s+/g, ' ');
const ngayChay = (f) => ((f.dk && f.dk.CHAY) || !f.ngay_chay ? f.ngay_hoan_tat : f.ngay_chay);
const quetTuMoc = (f) => !!f.tg_tich && new Date(f.tg_tich) >= new Date(`${MOC_QUET_KHO}T00:00:00+07:00`);
let _cu = null; // { set, at }
let _dangCu = null;
async function pinThangCu() {
  if (_cu && Date.now() - _cu.at < GIU_CU_MS) return _cu.set;
  if (!_dangCu) {
    _dangCu = (async () => {
      const doc = async (...moc) => new Set((await query(ungCuSql(...moc))).rows.map((r) => String(r.phan_in_id)));
      const [thangCu, chuaQuet, oqc] = await Promise.all([doc(MOC_OQC_100, MOC_OQC_100), doc(MOC_QUET_KHO, MOC_VIEC_MOI), pinTruocOqc()]);
      const ids = [...new Set([...thangCu, ...chuaQuet])].filter((id) => !oqc.has(id));
      const fs = ids.length ? await require('../modules/quality/finishPhanIn').docFinish({ cheDo: 'IDS', ids }) : [];
      const set = new Set(fs.filter((f) => {
        const id = String(f.phan_in_id); const ngay = ngayChay(f);
        if (f.finish || !ngay) return false;
        return (thangCu.has(id) && ngay < MOC_OQC_100) || (chuaQuet.has(id) && ngay < MOC_QUET_KHO && !quetTuMoc(f));
      }).map((f) => String(f.phan_in_id)));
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

// Bỏ dòng / mã phần in có OQC trước mốc + phần in cũ chưa finish. `key` = tên trường mã phần in của dòng.
//   Dòng đã chấm `finish = true` luôn qua luật "cũ chưa finish" (tập giữ 10 phút — vừa quét đủ thì hiện ngay ở Đã finish).
async function boTruocOqc(rows, key = 'phan_in_id') {
  if (!rows || !rows.length) return rows || [];
  const [cu, thangCu] = await Promise.all([pinTruocOqc(), pinThangCu()]);
  return rows.filter((r) => { const id = String(r && typeof r === 'object' ? r[key] : r); return !cu.has(id) && ((r && r.finish === true) || !thangCu.has(id)); });
}

module.exports = { MOC_OQC_100, MOC_QUET_KHO, pinTruocOqc, pinTruocOqcSql, pinThangCu, boTruocOqc };

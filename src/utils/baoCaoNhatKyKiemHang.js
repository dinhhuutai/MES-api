'use strict';

// ─── BÁO CÁO KIỂM HÀNG — NHẬT KÝ KIỂM HÀNG THEO TEM (01/12/2026) ───────────────────────────────────────────
// Người dùng: "thêm 1 báo cáo kiểm hàng theo file SX_NhatKyKiemHang.xls (tờ ERP) rồi làm ra các số tổng như bên in: theo
//   khu, khách hàng, ca, chuyền…" (báo cáo cũ cùng tên đổi thành "Báo cáo CLSP"). Hàm THUẦN — dữ liệu thô (đã cộng theo
//   tem) đọc ở `modules/production/baoCaoNhatKyKiemHang.js`. 1 dòng = 1 TEM 15 (tem gốc, chưa HỦY, không gia công, CÓ ĐI KCS — bỏ tem
//   công đoạn không kiểm `cong_doan_dau`: in kiếng, BTP trước).
//
// LUẬT (người dùng chốt 01/12/2026 — ô "Nặng / Nhẹ" BỎ TRỐNG, chỉ Tổng sửa · "Vải hư" = vải hủy lúc in tem · "KCS nhận" =
//   SL in tem trong kỳ). Kỳ = ngày SX [tuNgay 06:00 → denNgay+1 06:00) giờ VN; tem thuộc ngày theo `utils/ngaySxTem.js`.
//   SỐ LƯỢNG HÀNG KIỂM:
//     · KCS nhận = SL in của tem có ngày SX trong kỳ (= "SL in thực tế" của Báo cáo sản xuất cùng ngày).
//     · Đã kiểm = đạt + hư (+ hủy ghi thẳng ở KCS — dữ liệu cũ) của các LƯỢT KCS THẬT trong kỳ · Kiểm đạt = đạt ·
//       Không đạt = hư + hủy tại KCS · SL dư / thiếu = phần dương / âm của chênh lệch lượt · Mẫu = mẫu lượt.
//     · Vải hư = vải hủy của tem nhập lúc in (tem in trong kỳ).
//     · Tồn cuối chưa kiểm = sổ cái `con_kcs` HIỆN TẠI của tem (như màn KCS) + Σ lượt kiểm SAU kỳ (lùi về hết kỳ) · Tồn đầu =
//       Tồn cuối − Nhận + Σ lượt trong kỳ ⇒ Tồn cuối = Tồn đầu + Nhận − Đã kiểm + Dư − Thiếu − Mẫu.
//   SỐ LƯỢNG HÀNG PHÂN LOẠI LỖI:
//     · Nhận = Không đạt của kỳ. Tồn (đầu / cuối) = hư tới mốc − phần ĐÃ PHÂN LOẠI tới mốc (chưa phân loại); phiếu
//       phân loại do script dọn tồn tạo (không vết audit) cũng là đã phân loại — cột `ht_pl`, không vào Tổng sửa / Hủy.
//     · Tổng sửa / Hủy = phần phân loại trong kỳ = chênh tổng sửa / hủy của phiếu Phân loại lỗi giữa 2 mốc (vết `audit_log`
//       tem · PHAN_LOAI_LOI mỗi lần lưu; HUY_PHAN_LOAI_LOI ⇒ về 0) + hủy ghi thẳng ở KCS. %Sửa / %Hủy = ÷ Đã kiểm (như tờ ERP).
//   ⚠ LƯỢT "HỆ THỐNG TỰ CHẠY ĐẾN GIAO" (`ghi_chu` mở đầu `[HỆ THỐNG` — script dọn tồn, không kiểm thật; 10.047/15.567 lượt
//     prod 01/12) KHÔNG tính vào Đã kiểm / Nhận phân loại nhưng VẪN trừ tồn ⇒ dòng đó ghi chú "Hệ thống tự chốt N pcs" (cột
//     `he_thong`), công thức tồn của dòng lệch đúng bằng số đó.

const { nhomCuaLoai, NHOM } = require('./baoCaoSanXuat');
const { dsThoCuaDong } = require('./thoIn');

const NHAN_NHOM = Object.fromEntries([...NHOM, { key: 'KHAC', label: 'Khác' }].map((x) => [x.key, x.label]));
const so = (v) => Math.round(Number(v) || 0);
const tyLe = (tu, mau) => (mau > 0 ? tu / mau : null);

// Các cột số (cộng được) — thứ tự = thứ tự cột tờ ERP (bỏ Nặng / Nhẹ — để trống).
const COT_SO = [
  'ton_dau', 'nhan', 'da_kiem', 'dat', 'khong_dat', 'du', 'thieu', 'mau', 'vai_hu', 'ton_cuoi',
  'pl_ton_dau', 'pl_nhan', 'pl_sua', 'pl_huy', 'pl_ton_cuoi', 'he_thong', 'he_thong_hu', 'ht_pl',
];
const chotTyLe = (x) => ({ ...x, ty_le_sua: tyLe(x.pl_sua, x.da_kiem), ty_le_huy: tyLe(x.pl_huy, x.da_kiem) });

function tongCua(rows) {
  const t = Object.fromEntries(COT_SO.map((k) => [k, 0]));
  (rows || []).forEach((r) => { COT_SO.forEach((k) => { t[k] += so(r[k]); }); });
  return chotTyLe({ ...t, so_tem: (rows || []).length, so_tem_tra_ve: (rows || []).filter((r) => so(r.so_lan_tra_ve) > 0).length });
}

function dongCuaTem(r) {
  const ht = so(r.ht_ra);
  const htHu = so(r.ht_hu);
  const ds = dsThoCuaDong(r);
  const nhom = nhomCuaLoai(r.ma_loai_chuyen);
  const x = {
    id: String(r.tem_id), ma_tem: r.ma_tem, ngay_sx: r.ngay_sx || null, ngay_kiem: r.ngay_kiem || null,
    khach: r.khach || null, ngc: r.ngc || null, po: r.po || null, ma_hang: r.ma_hang || null, ma_phan: r.ma_phan || null,
    mau_vai: r.mau_vai || null, kich_vai: r.kich_vai || null, kich_phim: r.kich_phim || null, tinh_chat_in: r.tinh_chat_in || null,
    ma_lenh_san_xuat: r.ma_lenh_san_xuat || null, ma_chuyen: r.ma_chuyen || null, ten_chuyen: r.ten_chuyen || null,
    nhom, ten_nhom: NHAN_NHOM[nhom] || nhom, to: r.ma_to || null, ca: r.ca || null,
    tho: ds[0], tho_ds: ds.join(', '),
    // Cột tờ ERP "Nhật ký kiểm hàng" đủ 43 cột (Excel Báo cáo CLSP, 16/12/2026) — chỉ để hiện, không cộng.
    phan_in_id: r.phan_in_id ? String(r.phan_in_id) : null, ma_ngay_ca: r.ma_ngay_ca || null, ngay_in: r.ngay_in || null, gio_in: r.gio_in || null, do_in: r.do_in ?? null,
    ca_truong: r.ca_truong || null, chuyen_truong: r.chuyen_truong || null, nv_kiem: r.nv_kiem || null, ds_loi: r.ds_loi || null,
    sldh: r.sldh != null ? so(r.sldh) : null, sl_da_in: r.sl_da_in != null ? so(r.sl_da_in) : null,
    ton_dau: so(r.ton_dau), nhan: so(r.nhan), da_kiem: so(r.da_kiem), dat: so(r.dat), khong_dat: so(r.khong_dat),
    du: so(r.du), thieu: so(r.thieu), mau: so(r.mau), vai_hu: so(r.vai_hu), ton_cuoi: so(r.ton_cuoi),
    pl_ton_dau: so(r.pl_ton_dau), pl_nhan: so(r.khong_dat), pl_sua: so(r.pl_sua), pl_huy: so(r.pl_huy),
    pl_ton_cuoi: so(r.pl_ton_cuoi), he_thong: ht, he_thong_hu: htHu, ht_pl: so(r.ht_pl),
    // OQC trả về (03/12/2026): số lần + lỗi/lý do lần gần nhất (cờ thật + ghi nhận) — dấu ở dòng, KHÔNG cộng vào tổng số.
    so_lan_tra_ve: so(r.so_lan_tra_ve), loi_tra_ve: r.loi_tra_ve || null,
  };
  const ghi = [];
  if (x.so_lan_tra_ve) ghi.push(`OQC trả về ${x.so_lan_tra_ve} lần${x.loi_tra_ve ? ` (${x.loi_tra_ve})` : ''}`);
  if (ht) ghi.push(`Hệ thống tự chốt ${ht} pcs (không kiểm thật)`);
  if (htHu) ghi.push(`hư hệ thống ${htHu} pcs`);
  if (x.ht_pl) ghi.push(`hệ thống tự phân loại lỗi ${x.ht_pl} pcs`);
  x.ghi_chu = ghi.join(' · ') || null;
  return chotTyLe(x);
}

const soTuNhien = (a, b) => String(a || '').localeCompare(String(b || ''), 'vi', { numeric: true, sensitivity: 'base' });

/**
 * @param {object} p
 * @param {string} p.tuNgay  YYYY-MM-DD
 * @param {string} p.denNgay YYYY-MM-DD
 * @param {Array}  p.rows    1 dòng / tem (đã lọc tem có số ≠ 0) — xem câu đọc.
 */
function dungNhatKyKiemHang({ tuNgay, denNgay, rows = [] }) {
  const chiTiet = rows.map(dongCuaTem)
    .sort((a, b) => soTuNhien(a.khach, b.khach) || soTuNhien(a.po, b.po) || soTuNhien(a.ma_hang, b.ma_hang)
      || soTuNhien(a.ma_tem, b.ma_tem));
  return { tu_ngay: tuNgay, den_ngay: denNgay, tong: tongCua(chiTiet), chi_tiet: chiTiet };
}

module.exports = { dungNhatKyKiemHang, tongCua, COT_SO };

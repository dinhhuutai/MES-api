'use strict';

const { query, withTransaction } = require('../../config/db');
// Số cuối `barcode_hskt` = phương án in (mig 064) — dùng chung với trang Hồ sơ kỹ thuật.
const { applyPainToBarcode, isValidPain, laPainTheoErp, PAIN_THEO_ERP, PAIN_LOGO } = require('../../utils/hskt');
const { tachDsMa, soMaVuaCot, NGAN_CACH } = require('../../utils/maPhanIn');
const { coCotGia, TEN_COT: TEN_COT_GIA } = require('../../utils/giaPhanIn');
// Khóa đồng bộ ERP của phần in admin đã sửa tay (mig 116) — xem đầu file utils/khoaErp.js.
const { coCotKhoaErp, khongKhoaSql, dangKhoa } = require('../../utils/khoaErp');
const { chuanMauMuc, MAU_IN_KHOA_SQL } = require('../../utils/mauMuc');
const { luongTheoTinhChat, coCotCdDot } = require('../../utils/luongSanXuat');
const { MA_TCIN_SQL } = require('../../utils/tinhChatIn');

// LUỒNG SẢN XUẤT (mig 126): phần in CHƯA có luồng (vừa tạo từ ERP) ⇒ gán theo *Tính chất in*. Phần in đã có luồng GIỮ
//   NGUYÊN (đổi tay ở Quản trị phần in; đổi phân loại tính chất in thì `tinhchatin.service` tự áp cho phần in chưa có lệnh).
//   Trả luồng hiện tại của phần in.
async function ganLuongSx(pinId, tinhChatIn) {
  // Chỉ GHI khi phần in chưa có luồng — ERP gửi lại cùng dòng mỗi 5 phút, ghi đè mỗi lượt là phình dòng vô ích.
  const { rows: co } = await query('SELECT luong_sx FROM phan_in WHERE id = $1', [pinId]);
  if (!co[0]) return null;
  if (co[0].luong_sx) return co[0].luong_sx;
  const luong = await luongTheoTinhChat(tinhChatIn);
  const { rows } = await query(
    `UPDATE phan_in SET luong_sx = COALESCE(luong_sx, $2), la_in_kieng = ${require('../../utils/luongSanXuat').laKiengSql('COALESCE(luong_sx, $2)')},
            luong_sx_tg = CURRENT_TIMESTAMP
      WHERE id = $1 RETURNING luong_sx`.replace(/\s+/g, ' '),
    [pinId, luong]
  );
  return rows[0] ? rows[0].luong_sx : luong;
}

// ----- Log đồng bộ -----
async function createSyncLog({ nguon, fromDate, tuDong }, actorId) {
  const { rows } = await query(
    `INSERT INTO erp_sync_log (nguon, from_date, tu_dong, trang_thai, created_by)
     VALUES ($1,$2,$3,'DANG_CHAY',$4) RETURNING id`,
    [nguon, fromDate || null, !!tuDong, actorId || null]
  );
  return rows[0].id;
}

async function finishSyncLog(id, { tong, soMoi, soCapNhat, soLoi, trangThai, thongDiep }) {
  await query(
    `UPDATE erp_sync_log SET tg_kt=CURRENT_TIMESTAMP, tong_ban_ghi=$2, so_moi=$3, so_cap_nhat=$4,
       so_loi=$5, trang_thai=$6, thong_diep=$7 WHERE id=$1`,
    [id, tong ?? 0, soMoi ?? 0, soCapNhat ?? 0, soLoi ?? 0, trangThai, thongDiep || null]
  );
}

// Lưu NGUYÊN VĂN chuỗi ERP trả về (TEXT) cho lần đồng bộ này.
async function saveSyncRaw(logId, rawText) {
  await query('UPDATE erp_sync_log SET du_lieu_tho = $2 WHERE id = $1',
    [logId, typeof rawText === 'string' ? rawText : (rawText == null ? null : String(rawText))]);
}

// Đọc lại chuỗi thô của 1 lần đồng bộ. Cast ::text để luôn trả chuỗi (dù cột là JSONB hay TEXT).
async function getSyncRaw(logId) {
  const { rows } = await query('SELECT du_lieu_tho::text AS du_lieu_tho FROM erp_sync_log WHERE id = $1', [logId]);
  return rows[0] ? (rows[0].du_lieu_tho || null) : null;
}

// Lịch sử đồng bộ — lọc theo NGÀY BẮT ĐẦU (giờ VN) + phân trang.
async function listSyncHistory({ date, offset = 0, limit = 20 } = {}) {
  const params = [];
  let where = '';
  if (date) {
    params.push(date);
    where = `WHERE (l.tg_bd AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $${params.length}::date`;
  }
  const dataSql = `
    SELECT l.id, l.nguon, l.from_date, l.tg_bd, l.tg_kt, l.tong_ban_ghi, l.so_moi, l.so_cap_nhat,
           l.so_loi, l.trang_thai, l.tu_dong, l.thong_diep, nd.ho_ten AS nguoi,
           (l.du_lieu_tho IS NOT NULL) AS co_tho,
           COALESCE(length(l.du_lieu_tho::text), 0) AS so_ky_tu
    FROM erp_sync_log l LEFT JOIN nguoi_dung nd ON nd.id = l.created_by
    ${where}
    ORDER BY l.tg_bd DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  const countSql = `SELECT count(*)::int AS total FROM erp_sync_log l ${where}`;
  const [data, count] = await Promise.all([
    query(dataSql, [...params, limit, offset]),
    query(countSql, params),
  ]);
  return { rows: data.rows, total: count.rows[0].total };
}

// ----- Lưu dữ liệu THÔ (task 1) -----
// items: [{ maDotVai, codePart, boQua, payload(object) }]. Upsert theo ma_dot_vai (1 đợt = 1 dòng raw).
async function insertRawBatch(syncLogId, items) {
  if (!items.length) return;
  const cols = 4; // ma_dot_vai, code_part, bo_qua, payload  (+ erp_sync_log_id chung)
  const values = [];
  const params = [syncLogId];
  items.forEach((it, i) => {
    const b = i * cols + 2; // $1 = syncLogId
    values.push(`($${b}, $${b + 1}, $${b + 2}, $${b + 3}::jsonb, $1)`);
    params.push(it.maDotVai, it.codePart || null, !!it.boQua, JSON.stringify(it.payload));
  });
  await query(
    `INSERT INTO erp_phieu_nhan_vai_raw (ma_dot_vai, code_part, bo_qua, payload, erp_sync_log_id)
     VALUES ${values.join(',')}
     ON CONFLICT (ma_dot_vai) DO UPDATE SET
       code_part = EXCLUDED.code_part, bo_qua = EXCLUDED.bo_qua, payload = EXCLUDED.payload,
       erp_sync_log_id = EXCLUDED.erp_sync_log_id, updated_date = CURRENT_TIMESTAMP`,
    params
  );
}

// ----- Upsert cây dữ liệu (idempotent theo mã) -----
async function upsertKhachHang(client, { ma, ten }) {
  const { rows } = await client.query(
    `INSERT INTO khach_hang (ma_khach_hang, ten_khach_hang) VALUES ($1,$2)
     ON CONFLICT (ma_khach_hang) DO UPDATE SET ten_khach_hang = EXCLUDED.ten_khach_hang
     RETURNING id`,
    [ma, ten || ma]
  );
  return rows[0].id;
}

// ⚠ 2 cột tùy chọn dò RIÊNG vì là 2 migration độc lập (074 `ddh_id` · 090 `bo_phan_bh`) — gộp 1 cờ
//   thì môi trường có cái này thiếu cái kia sẽ chết một nhánh (đúng bẫy đã mắc với mig 077/079).
// ⚠ `COALESCE(EXCLUDED.x, don_hang.x)`: ERP gửi rỗng thì GIỮ giá trị đang có, không xóa mất.
async function upsertDonHang(client, { maDon, khachHangId, ddhId, boPhanBh }) {
  const co = await co074(client);
  const coBp = await coCotBoPhanBh(client);
  const cot = [co ? 'ddh_id' : null, coBp ? 'bo_phan_bh' : null].filter(Boolean);
  const params = [khachHangId, maDon];
  if (co) params.push(ddhId || null);
  if (coBp) params.push(boPhanBh || null);
  const giaTri = cot.map((_, i) => `$${3 + i}`);
  const setCot = cot.map((c) => `${c} = COALESCE(EXCLUDED.${c}, don_hang.${c})`);
  const { rows } = await client.query(
    `INSERT INTO don_hang (khach_hang_id, ma_don_hang${cot.length ? `, ${cot.join(', ')}` : ''})
     VALUES ($1,$2${giaTri.length ? `,${giaTri.join(',')}` : ''})
     ON CONFLICT (ma_don_hang) DO UPDATE SET khach_hang_id = EXCLUDED.khach_hang_id${setCot.length ? `, ${setCot.join(', ')}` : ''}
     RETURNING id`.replace(/\s+/g, ' '),
    params
  );
  return rows[0].id;
}

async function upsertMaHang(client, { donHangId, maHang, tenMaHang }) {
  const { rows } = await client.query(
    `INSERT INTO ma_hang (don_hang_id, ma_hang, ten_ma_hang) VALUES ($1,$2,$3)
     ON CONFLICT (don_hang_id, ma_hang) DO UPDATE SET ten_ma_hang = COALESCE(EXCLUDED.ten_ma_hang, ma_hang.ten_ma_hang)
     RETURNING id`,
    [donHangId, maHang, tenMaHang || null]
  );
  return rows[0].id;
}

// Kiểm tra cột barcode (mig 055) có tồn tại chưa — cache 1 lần. KHÔNG dùng try/catch trong transaction
// vì 1 statement lỗi làm ABORT cả transaction (Postgres) → fallback trong cùng client sẽ hỏng theo.
let _hasBarcodeCol = null;
async function hasBarcodeCol(client) {
  if (_hasBarcodeCol != null) return _hasBarcodeCol;
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='phan_in' AND column_name='barcode' LIMIT 1`);
  _hasBarcodeCol = rows.length > 0;
  return _hasBarcodeCol;
}

// Cột `dot_vai_ve.nha_gia_cong` (mig 072) có chưa — cache khi ĐÃ có ⇒ chạy migration xong nhận ngay,
// khỏi restart BE. Cùng khuôn với `hasBarcodeCol`: KHÔNG try/catch trong transaction.
let _hasNgcCol = null;
async function hasNgcCol(client) {
  if (_hasNgcCol) return true;
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='dot_vai_ve' AND column_name='nha_gia_cong' LIMIT 1`);
  _hasNgcCol = rows.length > 0;
  return _hasNgcCol;
}

// Cột mig 074: `don_hang.ddh_id` (ERP DDHID) + `dot_vai_ve.du_an` (Duan).
// ⚠ `ddh_sub_id` ĐÃ RỜI khỏi `dot_vai_ve` (mig 088) — nay nằm ở `phan_in`, xem `coCotSubPhanIn`.
// Dò TRƯỚC khi dựng SQL, cache khi ĐÃ có ⇒ chạy migration xong nhận ngay, khỏi restart BE.
let _co074 = null;
async function co074(client) {
  if (_co074) return true;
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='dot_vai_ve' AND column_name='du_an' LIMIT 1`);
  _co074 = rows.length > 0;
  return _co074;
}

// Cột mig 088: `phan_in.ddh_sub_id` (ERP DDHSUBID — ứng 1:1 với PHẦN IN, xem migration để biết
// bằng chứng). Dò riêng vì 074 và 088 là 2 migration độc lập: môi trường có thể có 074 mà chưa 088.
// ⚠ Gộp chung một cờ là một trong hai nhánh sẽ chết — đúng bẫy đã mắc với mig 077/079.
// Cột mig 090: `don_hang.bo_phan_bh` (ERP `bophanbh` — bộ phận bán hàng, 1:1 với đơn hàng).
// Dò riêng, cache khi ĐÃ có ⇒ chạy migration xong nhận ngay, khỏi restart BE.
let _coBpBh = null;
async function coCotBoPhanBh(client) {
  if (_coBpBh) return true;
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='don_hang' AND column_name='bo_phan_bh' LIMIT 1`);
  _coBpBh = rows.length > 0;
  return _coBpBh;
}

let _coSubPin = null;
async function coCotSubPhanIn(client) {
  if (_coSubPin) return true;
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='phan_in' AND column_name='ddh_sub_id' LIMIT 1`);
  _coSubPin = rows.length > 0;
  return _coSubPin;
}

// Độ dài thật của cột `phan_in.barcode` — mig 055 tạo VARCHAR(60), mig 089 nới lên 255 để chứa DANH
// SÁCH mã. Đọc từ `information_schema` (cache khi đã đọc được) thay vì giả định: môi trường chưa chạy
// mig 089 vẫn phải sync được, chỉ là giữ được ít mã hơn.
// ⚠ KHÔNG try/catch quanh INSERT để dò — hàm chạy TRONG transaction, lỗi `22001` abort cả transaction.
let _daiBarcode = null;
async function doDaiCotBarcode(client) {
  if (_daiBarcode) return _daiBarcode;
  const { rows } = await client.query(
    `SELECT character_maximum_length AS dai FROM information_schema.columns
      WHERE table_name='phan_in' AND column_name='barcode' LIMIT 1`);
  _daiBarcode = (rows[0] && rows[0].dai) || 60;
  return _daiBarcode;
}

// `tinhChatIn` = ERP `Tinhchatin`, `barcode` = ERP `BarcodePTHDH` (CÓ THỂ LÀ DANH SÁCH — xem
// `utils/maPhanIn.js`). COALESCE khi update: ERP không gửi (null) thì GIỮ giá trị cũ, tránh re-sync
// bằng payload cũ (chưa có trường này) xóa mất giá trị đã lưu.
//
// ⚠⚠ `barcode` **GỘP DỒN, KHÔNG GHI ĐÈ** (chốt 20/08/2026): ERP gửi nhiều mã cho cùng 1 phần in theo
//   HAI cách — nhiều mã trong 1 dòng, **và** mã ĐƠN khác nhau qua từng lần sync (đo prod: 45 code phần
//   kiểu này, vd `SL-2607-010-A08-F05-C01` nhận 3 mã vào 06/08 · 12/08 · 18/08). Ghi đè thì phiếu giấy
//   in mã CŨ quét không ra. Hợp danh sách cũ + mới, khử trùng, GIỮ THỨ TỰ (mã cũ trước).
// ⚠ Gộp NGAY TRONG SQL để giữ nguyên tử (không SELECT-rồi-UPDATE), và để không tốn thêm 1 round-trip
//   mạng cho MỖI dòng ERP (25 ms/query — CLAUDE.md §11.5).
// ⚠ `LIMIT $n` = số mã nhét vừa cột: tràn cột ném `22001` và làm HỎNG cả lượt sync của dòng đó, nên
//   thà cắt bớt + cảnh báo. Với mig 089 (255 ⇒ 21 mã) thì thực tế không bao giờ chạm (tối đa đang là 3).
// ⚠⚠ KHÓA ERP (mig 116, `utils/khoaErp.js`): phần in admin đã sửa tay ⇒ `ON CONFLICT … DO UPDATE … WHERE NOT khoa_erp`
//   ⇒ KHÔNG ghi đè gì. Khi đó Postgres không trả dòng nào ở `RETURNING` ⇒ tra lại id theo mã (`idTheoMa`).
// Dò cột `phan_in.mau_in_khoa` (mig 121). Chỉ nhớ khi ĐÃ có ⇒ chạy mig xong nhận ngay, không cần khởi động lại backend.
let _coCotMauInKhoa = false;
async function coCotMauInKhoa(client) {
  if (_coCotMauInKhoa) return true;
  const { rows } = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'phan_in' AND column_name = 'mau_in_khoa'");
  _coCotMauInKhoa = rows.length > 0;
  return _coCotMauInKhoa;
}

// ─── VẾT THAY ĐỔI DO ĐỒNG BỘ ERP (16/11/2026 — trang Lịch sử phần in: "kể cả tự động thay đổi cũng hiện") ──────
// Đồng bộ ghi đè thông tin phần in / đợt vải đã có mỗi 5 phút ⇒ mỗi lần GIÁ TRỊ THẬT SỰ ĐỔI ghi 1 dòng `audit_log`
//   `ERP_DONG_BO_DOI` (người NULL = hệ thống), `gia_tri_cu`/`gia_tri_moi` chỉ các trường đã đổi. So bằng `to_jsonb` 2 phía
//   (ngày = 'YYYY-MM-DD', số = số) ⇒ ERP gửi lại y nguyên thì không ghi gì. Bọc SAVEPOINT: ghi vết lỗi KHÔNG được làm hỏng
//   lượt đồng bộ (hàm chạy trong transaction của dòng ERP).
const COT_VET_PHAN_IN = ['mau_vai', 'kich_vai', 'kich_phim', 'so_luong_don_hang', 'tinh_chat_in', 'mau_in', 'barcode', 'ddh_sub_id'];
const COT_VET_DOT_VAI = ['loai_dot_vai_id', 'ngay_vai_ve', 'han_giao_hang', 'barcode', 'inset', 'nha_gia_cong', 'du_an'];
const giaTriVet = (v) => (v === undefined || v === null || v === '' ? null : typeof v === 'string' ? v.trim() : v);
function khacNhauVet(cu, moi, cot) {
  const a = {}; const b = {};
  for (const k of cot) {
    if (!cu || !moi || !(k in moi)) continue;
    const x = giaTriVet(cu[k]); const y = giaTriVet(moi[k]);
    if (JSON.stringify(x) !== JSON.stringify(y)) { a[k] = x; b[k] = y; }
  }
  return Object.keys(b).length ? { cu: a, moi: b } : null;
}
async function ghiVetDoiErp(client, tenBang, id, cu, moi, cot, them = {}) {
  const d = khacNhauVet(cu, moi, cot);
  if (!d || !id) return;
  try {
    await client.query('SAVEPOINT vet_doi_erp');
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, thoi_gian)
       VALUES ($1, $2, 'ERP_DONG_BO_DOI', $3::jsonb, $4::jsonb, CURRENT_TIMESTAMP)`,
      [tenBang, String(id), JSON.stringify(d.cu), JSON.stringify({ ...d.moi, ...them })]);
    await client.query('RELEASE SAVEPOINT vet_doi_erp');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT vet_doi_erp').catch(() => {});
    console.warn(`[erp] ⚠ Không ghi được vết thay đổi ${tenBang} ${id}: ${e.message}`);
  }
}

// CHỌN PHẦN IN CHO 1 DÒNG ERP THEO MÀU MỰC (mig 121) — trả màu mực dùng để upsert ⇒ `ON CONFLICT (ma_phan, mau_in_khoa)` trúng
// đúng dòng (hoặc tạo dòng mới). Luật (⚠ đợt đã có KHÔNG bao giờ bị chuyển sang phần in khác):
//   1. Đợt đã có trong MES ⇒ ở lại phần in của nó. ERP đổi màu (sửa dòng đơn) ⇒ đổi màu phần in đó, trừ khi màu mới đã thuộc
//      phần in khác cùng code phần hoặc phần in đang khóa ERP ⇒ giữ màu cũ.
//   2. Đợt MỚI, ERP không gửi màu ⇒ vào phần in cũ nhất của code phần (chưa có thì tạo, chưa có màu).
//   3. Đợt MỚI có màu: khớp màu ⇒ vào phần in đó; có phần in CHƯA CÓ MÀU (dữ liệu trước khi ERP gửi `mauin`) ⇒ phần in đó NHẬN
//      màu này, không tách; còn lại ⇒ tạo PHẦN IN MỚI — đây là ca "cùng code phần, khác màu mực".
// Khóa các dòng cùng code phần (FOR UPDATE) để 2 lượt đồng bộ không cùng nhận màu cho 1 dòng.
async function chotMauMuc(client, { maPhan, mauIn, maDotVai }) {
  const { rows: ds } = await client.query(
    `SELECT p.id, p.mau_in, COALESCE((to_jsonb(p)->>'khoa_erp')::boolean, false) AS khoa
       FROM phan_in p WHERE p.ma_phan = $1 ORDER BY p.created_date, p.id FOR UPDATE`, [maPhan]);
  const khoa = chuanMauMuc(mauIn);
  const doiMau = async (id) => {
    await client.query('UPDATE phan_in SET mau_in = $2, updated_date = CURRENT_TIMESTAMP WHERE id = $1', [id, mauIn]);
    const cu = ds.find((x) => x.id === id);
    await ghiVetDoiErp(client, 'phan_in', id, { mau_in: cu ? cu.mau_in : null }, { mau_in: mauIn }, ['mau_in'], { ma_dot_vai: maDotVai || null });
  };
  const { rows: dot } = maDotVai
    ? await client.query('SELECT phan_in_id FROM dot_vai_ve WHERE ma_dot_vai = $1', [maDotVai]) : { rows: [] };
  const cuaDot = dot[0] && ds.find((x) => x.id === dot[0].phan_in_id);
  if (cuaDot) {
    if (khoa && chuanMauMuc(cuaDot.mau_in) !== khoa && !cuaDot.khoa && !ds.some((x) => chuanMauMuc(x.mau_in) === khoa)) {
      await doiMau(cuaDot.id);
      return mauIn;
    }
    return cuaDot.mau_in;
  }
  if (!khoa) return ds[0] ? ds[0].mau_in : null;
  if (ds.some((x) => chuanMauMuc(x.mau_in) === khoa)) return mauIn;
  const chuaCoMau = ds.find((x) => !chuanMauMuc(x.mau_in));
  if (chuaCoMau) await doiMau(chuaCoMau.id);
  return mauIn;
}

// `mauIn` = ERP `mauin` (29/10/2026) → `phan_in.mau_in` — COALESCE như tính chất in: lượt ERP không gửi thì GIỮ giá trị cũ.
// ⚠⚠ MÀU MỰC (mig 121, 03/11/2026): CÙNG code phần KHÁC màu mực = 2 PHẦN IN RIÊNG — xem `chotMauMuc`. Chưa chạy mig ⇒ `mau_in_khoa`
//   chưa có ⇒ chạy y như cũ (1 code phần 1 phần in).
async function upsertPhanIn(client, { maHangId, maPhan, mauVai, kichVai, kichPhim, mauIn: mauInErp, soLuongDonHang, tinhChatIn, barcode, ddhSubId, maDotVai }) {
  const coKhoaMau = await coCotMauInKhoa(client);
  const mauIn = coKhoaMau ? await chotMauMuc(client, { maPhan, mauIn: mauInErp, maDotVai }) : mauInErp;
  const dichConflict = coKhoaMau ? '(ma_phan, mau_in_khoa)' : '(ma_phan)';
  const base = [maHangId, maPhan, mauVai || null, kichVai || null, kichPhim || null, soLuongDonHang ?? null, tinhChatIn || null, mauIn || null];
  const chanKhoa = (await coCotKhoaErp(client)) ? 'WHERE NOT phan_in.khoa_erp' : '';
  const idTheoMa = async () => (await client.query(
    coKhoaMau
      ? `SELECT id FROM phan_in WHERE ma_phan = $1 AND mau_in_khoa = ${MAU_IN_KHOA_SQL('$2::text')}`
      : 'SELECT id FROM phan_in WHERE ma_phan = $1',
    coKhoaMau ? [maPhan, mauIn || null] : [maPhan]
  )).rows[0].id;
  // Ảnh chụp TRƯỚC khi ghi đè (vết `ERP_DONG_BO_DOI`) — đúng dòng mà ON CONFLICT sẽ trúng.
  const { rows: [truoc] } = await client.query(
    coKhoaMau
      ? `SELECT p.id, to_jsonb(p) AS j FROM phan_in p WHERE p.ma_phan = $1 AND p.mau_in_khoa = ${MAU_IN_KHOA_SQL('$2::text')}`
      : 'SELECT p.id, to_jsonb(p) AS j FROM phan_in p WHERE p.ma_phan = $1',
    coKhoaMau ? [maPhan, mauIn || null] : [maPhan]);
  const vet = async (r) => {
    if (truoc && r && r.moi && String(truoc.id) === String(r.id)) {
      await ghiVetDoiErp(client, 'phan_in', r.id, truoc.j, r.moi, COT_VET_PHAN_IN, { ma_dot_vai: maDotVai || null });
    }
  };
  if (await hasBarcodeCol(client)) {
    // `ddh_sub_id` (mig 088) — thêm vào cùng nhánh có `barcode` vì 2 trường đi liền nhau: subID chính
    // là 3 số cuối của `BarcodePTHDH`. Thiếu migration ⇒ bỏ hẳn cột khỏi câu SQL, sync chạy như cũ.
    const coSub = await coCotSubPhanIn(client);
    const soMaToiDa = soMaVuaCot(await doDaiCotBarcode(client));
    const dsMoi = tachDsMa(barcode);
    const bcVao = dsMoi.length ? dsMoi.slice(0, soMaToiDa).join(NGAN_CACH) : null;
    const ds = [...base, bcVao, ...(coSub ? [ddhSubId || null] : [])];
    const pLimit = `$${ds.length + 1}`;
    ds.push(soMaToiDa);
    const gopSql = `CASE WHEN EXCLUDED.barcode IS NULL THEN phan_in.barcode
           WHEN phan_in.barcode IS NULL OR btrim(phan_in.barcode) = '' THEN EXCLUDED.barcode
           ELSE array_to_string(ARRAY(
                  SELECT btrim(mv.v)
                    FROM unnest(string_to_array(phan_in.barcode || '${NGAN_CACH}' || EXCLUDED.barcode, '${NGAN_CACH}'))
                         WITH ORDINALITY mv(v, o)
                   WHERE btrim(mv.v) <> ''
                   GROUP BY btrim(mv.v) ORDER BY min(mv.o) LIMIT ${pLimit}), '${NGAN_CACH}') END`;
    const { rows } = await client.query(
      `INSERT INTO phan_in (ma_hang_id, ma_phan, mau_vai, kich_vai, kich_phim, so_luong_don_hang, tinh_chat_in, mau_in, barcode${coSub ? ', ddh_sub_id' : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9${coSub ? ',$10' : ''})
       ON CONFLICT ${dichConflict} DO UPDATE SET
         mau_vai = EXCLUDED.mau_vai, kich_vai = EXCLUDED.kich_vai, kich_phim = EXCLUDED.kich_phim,
         so_luong_don_hang = EXCLUDED.so_luong_don_hang,
         tinh_chat_in = COALESCE(EXCLUDED.tinh_chat_in, phan_in.tinh_chat_in),
         mau_in = COALESCE(EXCLUDED.mau_in, phan_in.mau_in),
         barcode = ${gopSql},
         ${coSub ? 'ddh_sub_id = COALESCE(EXCLUDED.ddh_sub_id, phan_in.ddh_sub_id),' : ''}
         updated_date = CURRENT_TIMESTAMP
       ${chanKhoa}
       RETURNING id, barcode, to_jsonb(phan_in.*) AS moi`,
      ds
    );
    if (!rows[0]) return idTheoMa(); // phần in đang khóa ERP — giữ nguyên mọi trường
    await vet(rows[0]);
    // Mã ERP vừa gửi mà KHÔNG nằm trong giá trị đã lưu ⇒ đã bị cắt vì chạm trần cột. Nói rõ ra: mã bị
    // bỏ thì phiếu in mã đó quét không ra, mà đó là kiểu hỏng âm thầm rất khó lần.
    const daLuu = tachDsMa(rows[0].barcode);
    const bo = dsMoi.filter((m) => !daLuu.includes(m));
    if (bo.length) {
      console.warn(`[erp] ⚠ mã vạch phần in bị cắt (cột chứa tối đa ${soMaToiDa} mã) — ${maPhan}: bỏ ${bo.join(', ')}`
        + '. Chạy database/migrations/089_phan_in_barcode_danh_sach.sql để nới cột.');
    }
    return rows[0].id;
  }
  const { rows } = await client.query(
    `INSERT INTO phan_in (ma_hang_id, ma_phan, mau_vai, kich_vai, kich_phim, so_luong_don_hang, tinh_chat_in, mau_in)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT ${dichConflict} DO UPDATE SET
       mau_vai = EXCLUDED.mau_vai, kich_vai = EXCLUDED.kich_vai, kich_phim = EXCLUDED.kich_phim,
       so_luong_don_hang = EXCLUDED.so_luong_don_hang,
       tinh_chat_in = COALESCE(EXCLUDED.tinh_chat_in, phan_in.tinh_chat_in),
       mau_in = COALESCE(EXCLUDED.mau_in, phan_in.mau_in),
       updated_date = CURRENT_TIMESTAMP
     ${chanKhoa}
     RETURNING id, to_jsonb(phan_in.*) AS moi`,
    base
  );
  if (rows[0]) await vet(rows[0]);
  return rows[0] ? rows[0].id : idTheoMa();
}

// Ghi thời gian chờ khô (ERP tgphoi) vào phần in — BEST-EFFORT, tách khỏi transaction chính:
// nếu cột chưa có (migration 038 chưa chạy ở môi trường nào đó) thì bỏ qua, KHÔNG làm hỏng cả lần sync.
async function setPhanInDryMin(phanInId, phut) {
  if (phut == null) return;
  try {
    const kk = khongKhoaSql('$1', await coCotKhoaErp()); // phần in đang khóa ERP (mig 116) ⇒ giữ nguyên
    await query(`UPDATE phan_in SET thoi_gian_cho_kho_phut = $2, updated_date = CURRENT_TIMESTAMP WHERE id = $1 AND ${kk}`,
      [phanInId, phut]);
  } catch (e) { /* migration 038 chưa chạy — bỏ qua */ }
}

// Thông tin PHỤ của phần in đi kèm dòng ERP — thời gian chờ khô (`tgphoi`) + 4 GIÁ (mig 113: `GiaIn` · `Giaep` ·
// `giainkieng` · `Dongia`, đọc bằng `utils/giaPhanIn.docGiaErp`) — ghi CHUNG 1 câu (mỗi dòng ERP đã tốn 1
// round-trip cho chờ khô, thêm giá không tốn thêm). BEST-EFFORT, ngoài transaction chính: lỗi chỉ cảnh báo.
// Giá null (ERP không gửi / không phải số) ⇒ GIỮ giá đang lưu; thiếu cột (chưa chạy mig 113) ⇒ bỏ phần giá.
async function capNhatPhanInPhu(phanInId, { choKhoPhut = null, gia = null } = {}) {
  const set = []; const val = [phanInId];
  if (choKhoPhut != null) { val.push(choKhoPhut); set.push(`thoi_gian_cho_kho_phut = $${val.length}`); }
  if (gia && await coCotGia()) {
    for (const c of TEN_COT_GIA) {
      if (gia[c] != null) { val.push(gia[c]); set.push(`${c} = $${val.length}`); }
    }
  }
  if (!set.length) return;
  try {
    const kk = khongKhoaSql('$1', await coCotKhoaErp()); // phần in đang khóa ERP (mig 116) ⇒ giữ nguyên
    await query(`UPDATE phan_in SET ${set.join(', ')}, updated_date = CURRENT_TIMESTAMP WHERE id = $1 AND ${kk}`, val);
  } catch (e) { console.warn(`[erp] ⚠ Ghi chờ khô / đơn giá phần in lỗi: ${e.message}`); }
}

// Tra id loại đợt vải CHUẨN theo ma_loai (SO_LUONG/BO_SUNG/MAU — đã seed). KHÔNG tạo mới loại rác từ mã ERP.
// Best-effort → null nếu không đọc được (đợt vải để loại trống, không phá sync).
async function getLoaiDotVaiId(maLoai) {
  try {
    const { rows } = await query('SELECT id FROM loai_dot_vai WHERE ma_loai = $1 LIMIT 1', [maLoai]);
    return rows[0] ? rows[0].id : null;
  } catch (e) { return null; }
}

// Trả về { id, inserted }. `soLuong` = ERP `received_qty` (≡ `SLnhanvai`, 2 trường luôn bằng nhau).
// ⚠⚠⚠ QUY TẮC SL ĐỢT VẢI — **LẤY NGUYÊN SỐ ERP GỬI, KHÔNG LŨY KẾ, KHÔNG TRỪ GÌ HẾT**
// (người dùng chốt 07/08/2026): `received_qty` là SL nhận của CHÍNH đợt đó.
// **ĐỪNG khôi phục luật delta** — lịch sử đã 3 lần đi sai đường ở chỗ này:
//   (1) bản gốc luôn trừ Σ đợt trước rồi clamp ≥ 0 ⇒ mọi đợt sau đợt 1 ra **0** ("từ đợt 2 toàn 0");
//   (2) mig 070 phải mở ngoại lệ cho loại `6I` (MẪU SỐ LƯỢNG) vì đợt mẫu SL nhỏ bị clamp 0;
//   (3) bản 07/08 đoán "received_qty < Σ ⇒ số riêng, ngược lại lũy kế" — vẫn sai với ca gửi số riêng
//       mà LỚN HƠN Σ đã nhận (vd 198 → 204: thực tế nhận 204, luật đoán ra 6).
// Nay bỏ HẲN mọi suy đoán ⇒ cờ `nguyenSoLuong`/`LOAIKD_NGUYEN_SL` không còn cần (mọi loại đều nguyên số).
// Đợt đã tồn tại (re-sync idempotent theo ma_dot_vai) → GIỮ NGUYÊN `so_luong_vai_ve`, chỉ cập nhật
//  ngày/hạn/loại/barcode/inset/NGC (ERP trả lại cùng dòng mỗi 5 phút; ghi đè SL sẽ xóa mất số đã sửa tay).
// `tgChuyenReady`: Date = đợt vào READY ngay (mig 056); null = CHỜ chuyển (pending). Re-sync GIỮ NGUYÊN mốc cũ.
// ⚠ `ddhSubId` ĐÃ RỬI khỏi hàm này (mig 088): DDHSUBID thuộc PHẦN IN, ghi ở `upsertPhanIn`.
async function upsertDotVai(client, { maDotVai, phanInId, loaiDotVaiId, ngayVaiVe, hanGiao, soLuong, tgChuyenReady, barcode, inset, nhaGiaCong, duAn }) {
  // Cột `nha_gia_cong` (mig 072) — dò TRƯỚC khi dựng câu SQL. ⚠ KHÔNG try/catch quanh INSERT:
  // hàm chạy trong transaction, lỗi 42703 làm ABORT cả transaction (cùng bẫy đã ghi ở `createTem`).
  const coNGC = await hasNgcCol(client);
  const co74 = await co074(client);
  const existing = await client.query('SELECT d.id, d.phan_in_id, to_jsonb(d) AS j FROM dot_vai_ve d WHERE d.ma_dot_vai = $1', [maDotVai]);
  if (existing.rows.length) {
    // Phần in đang khóa ERP (mig 116) ⇒ KHÔNG cập nhật đợt đã có (đợt MỚI vẫn tạo ở nhánh dưới).
    if (await dangKhoa(existing.rows[0].phan_in_id, client)) return { id: existing.rows[0].id, inserted: false };
    const { rows: [sau] } = await client.query(
      `UPDATE dot_vai_ve SET loai_dot_vai_id = COALESCE($2, loai_dot_vai_id),
         ngay_vai_ve = $3, han_giao_hang = $4, barcode = COALESCE($5, barcode),
         inset = COALESCE($6, inset)${coNGC ? ', nha_gia_cong = COALESCE($7, nha_gia_cong)' : ''}${co74 ? `, du_an = COALESCE($${coNGC ? 8 : 7}, du_an)` : ''},
         updated_date = CURRENT_TIMESTAMP
       WHERE ma_dot_vai = $1
       RETURNING to_jsonb(dot_vai_ve.*) AS moi`,
      [maDotVai, loaiDotVaiId || null, ngayVaiVe || null, hanGiao || null, barcode || null, inset ?? null,
        ...(coNGC ? [nhaGiaCong || null] : []), ...(co74 ? [duAn || null] : [])]
    );
    if (sau) await ghiVetDoiErp(client, 'dot_vai_ve', existing.rows[0].id, existing.rows[0].j, sau.moi, COT_VET_DOT_VAI);
    return { id: existing.rows[0].id, inserted: false };
  }
  // LẤY NGUYÊN số ERP gửi (xem ghi chú ở đầu hàm). Chỉ chặn số âm do dữ liệu ERP lỗi.
  let sl = soLuong == null ? null : Number(soLuong);
  if (sl != null && sl < 0) sl = 0;
  const { rows } = await client.query(
    `INSERT INTO dot_vai_ve (phan_in_id, loai_dot_vai_id, ma_dot_vai, ngay_vai_ve, han_giao_hang, so_luong_vai_ve, trang_thai, tg_chuyen_ready, barcode, inset${coNGC ? ', nha_gia_cong' : ''}${co74 ? ', du_an' : ''})
     VALUES ($1,$2,$3,$4,$5,$6,'NHAN_VAI',$7,$8,$9${coNGC ? ',$10' : ''}${co74 ? (coNGC ? ',$11' : ',$10') : ''}) RETURNING id`,
    [phanInId, loaiDotVaiId || null, maDotVai, ngayVaiVe || null, hanGiao || null, sl, tgChuyenReady || null, barcode || null, inset ?? null,
      ...(coNGC ? [nhaGiaCong || null] : []), ...(co74 ? [duAn || null] : [])]
  );
  await datCaHaiTheoTinhChat(client, rows[0].id);
  return { id: rows[0].id, inserted: true };
}

// ⚠⚠ "CHỈ 1 TỜ TDTHĐH" (mig 139, 25/11/2026, người dùng chốt): tính chất in nhiều công đoạn bật `tinh_chat_in.mot_tdthdh` ⇒ ERP
//   chỉ gửi phần in lên MES 1 LẦN (kiếng ủi thường 2 lần: 4I In kiếng + đợt Ép) ⇒ đợt MỚI của phần in đó mang CẢ 2 công đoạn
//   (`cong_doan_dot = 'CA_HAI'`, như In + Logo — Release 1 ra 2 dòng). CHỈ đợt mới (nhánh INSERT); đợt đã có giữ nguyên — đánh
//   dấu tay ở Quản trị phần in. Phần in 1 công đoạn: đánh dấu vô hại (`luongSanXuat.dotGdSql` bỏ qua). Chưa mig 139 ⇒ bỏ qua.
//   Vết: audit `dot_vai_ve` · `DAT_CONG_DOAN_DOT` (`nguon` = 'ERP_MOT_TDTHDH').
async function datCaHaiTheoTinhChat(client, dotVaiId) {
  if (!(await coCotCdDot(client))) return false;
  const { rows } = await client.query(
    `UPDATE dot_vai_ve dv SET cong_doan_dot = 'CA_HAI'
      WHERE dv.id = $1 AND dv.cong_doan_dot IS NULL
        AND EXISTS (SELECT 1 FROM phan_in pin JOIN tinh_chat_in tc ON tc.ma_chuan = ${MA_TCIN_SQL('pin.tinh_chat_in')}
                     AND tc.dang_hoat_dong AND tc.mot_tdthdh WHERE pin.id = dv.phan_in_id)
      RETURNING dv.id, dv.ma_dot_vai, dv.phan_in_id,
                (SELECT pin.tinh_chat_in FROM phan_in pin WHERE pin.id = dv.phan_in_id) AS tinh_chat_in`.replace(/\s+/g, ' '),
    [dotVaiId]);
  if (!rows[0]) return false;
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, thoi_gian)
     VALUES ('dot_vai_ve', $1, 'DAT_CONG_DOAN_DOT', jsonb_build_object('cong_doan_dot', NULL::text), $2::jsonb, clock_timestamp())`,
    [String(rows[0].id), JSON.stringify({ cong_doan_dot: 'CA_HAI', ma_dot_vai: rows[0].ma_dot_vai, phan_in_id: rows[0].phan_in_id,
      tinh_chat_in: rows[0].tinh_chat_in, nguon: 'ERP_MOT_TDTHDH' })]);
  return true;
}

// ─── CẬP NHẬT LẠI THEO CODE PHẦN + NGÀY (Hệ thống › Đồng bộ ERP, 21/09/2026) ────────────────────
// Ảnh chụp hiện trạng các phần in theo mã — cho màn XEM TRƯỚC (chỉ đọc) và làm snapshot CŨ cho audit.
// ⚠ Không lọc `dang_hoat_dong`: code phần đã xóa mềm vẫn phải thấy để người dùng biết vì sao.
async function anhChupPhanInTheoMa(maPhans = []) {
  if (!maPhans.length) return [];
  const coSub = await coCotSubPhanIn({ query: (sql, p) => query(sql, p) });
  const sql = `
    SELECT pin.id, pin.ma_phan, pin.dang_hoat_dong, pin.ma_hang_id,
           mh.ma_hang, dh.ma_don_hang, kh.ma_khach_hang, kh.ten_khach_hang,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.mau_in, pin.so_luong_don_hang, pin.tinh_chat_in,
           pin.barcode, ${coSub ? 'pin.ddh_sub_id' : 'NULL::text AS ddh_sub_id'},
           (SELECT h.phuong_an_in FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id
             WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong AND h.dang_hoat_dong
             ORDER BY h.phien_ban DESC LIMIT 1) AS phuong_an_in,
           (SELECT count(*) FROM dot_vai_ve d WHERE d.phan_in_id = pin.id AND d.trang_thai NOT IN ('DA_GOP','DA_HUY'))::int AS so_dot_vai,
           (SELECT count(DISTINCT l.id) FROM dot_vai_ve d JOIN lenh_sx_dot_vai ld ON ld.dot_vai_ve_id = d.id
              JOIN lenh_san_xuat l ON l.id = ld.lenh_san_xuat_id AND l.trang_thai <> 'HUY'
             WHERE d.phan_in_id = pin.id)::int AS so_lenh,
           (SELECT count(*) FROM dot_vai_ve d JOIN lenh_sx_dot_vai ld ON ld.dot_vai_ve_id = d.id
              JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ld.lenh_san_xuat_id
              JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
             WHERE d.phan_in_id = pin.id)::int AS so_tem
      FROM phan_in pin
      JOIN ma_hang mh ON mh.id = pin.ma_hang_id
      JOIN don_hang dh ON dh.id = mh.don_hang_id
      JOIN khach_hang kh ON kh.id = dh.khach_hang_id
     WHERE upper(pin.ma_phan) = ANY($1::text[])`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [maPhans.map((m) => String(m).toUpperCase())]);
  return rows;
}

// Mã đợt vải (khóa `ERP-<md5>`) nào ĐÃ có trong MES — để xem trước nói rõ dòng ERP nào sẽ tạo đợt mới.
async function dotVaiDaCo(maDotVais = []) {
  if (!maDotVais.length) return new Set();
  const { rows } = await query('SELECT ma_dot_vai FROM dot_vai_ve WHERE ma_dot_vai = ANY($1::text[])', [maDotVais]);
  return new Set(rows.map((r) => r.ma_dot_vai));
}

// GHI ĐÈ đơn hàng / mã hàng + quy cách của 1 phần in theo DÒNG ERP người dùng chọn.
// ⚠⚠ CHỈ gọi từ chế độ "Cập nhật lại theo code phần" — job 5 phút TUYỆT ĐỐI KHÔNG đổi `ma_hang_id`
//   (19 code phần có >1 đơn: job mà đổi thì phần in lật đơn qua lại mỗi 5 phút, đúng kiểu vòng lặp
//   Pain 04/08/2026). `barcode` KHÔNG đụng ở đây — nó GỘP DỒN qua `upsertPhanIn` như thường lệ.
// ⚠ Ghi audit `ERP_CAP_NHAT_CODE_PHAN` kèm snapshot CŨ đủ để hoàn tác bằng tay.
async function ganLaiPhanIn(client, { phanInId, maHangId, mauVai, kichVai, kichPhim, mauIn, soLuongDonHang, tinhChatIn, ddhSubId }, cu, moiHienThi, actorId) {
  const coSub = await coCotSubPhanIn(client);
  const p = [phanInId, maHangId, mauVai || null, kichVai || null, kichPhim || null, soLuongDonHang ?? null,
    tinhChatIn || null, actorId || null, mauIn || null];
  if (coSub) p.push(ddhSubId || null);
  // Phần in đang khóa ERP (mig 116) ⇒ không gán lại (trả null như "không có phần in" — bên gọi đã chặn trước).
  const chanKhoa = (await coCotKhoaErp(client)) ? 'AND NOT khoa_erp' : '';
  const { rows } = await client.query(
    `UPDATE phan_in SET ma_hang_id = $2, mau_vai = $3, kich_vai = $4, kich_phim = $5,
            so_luong_don_hang = $6, tinh_chat_in = COALESCE($7, tinh_chat_in), mau_in = COALESCE($9, mau_in),
            ${coSub ? 'ddh_sub_id = COALESCE($10, ddh_sub_id),' : ''}
            updated_by = $8, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1 ${chanKhoa} RETURNING id`.replace(/\s+/g, ' '),
    p
  );
  if (!rows[0]) return null;
  await client.query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ('phan_in', $1, 'ERP_CAP_NHAT_CODE_PHAN', $2::jsonb, $3::jsonb, $4, CURRENT_TIMESTAMP, $4)`,
    [String(rows[0].id), JSON.stringify(cu || null), JSON.stringify(moiHienThi || null), actorId || null]
  );
  return rows[0].id;
}

// Tra id phần in theo ma_phan (để API chính thức biết code phần đã có từ -new chưa).
async function findPhanInIdByMaPhan(maPhan) {
  const { rows } = await query('SELECT id FROM phan_in WHERE ma_phan = $1 LIMIT 1', [maPhan]);
  return rows[0] ? rows[0].id : null;
}

// Chuyển phần in đã có (từ -new) sang READY: cập nhật barcode/tinh_chat_in + set mốc cho các đợt CHỜ chuyển.
// Trả về id các đợt vừa được chuyển (để theo dõi dòng chảy). Đợt đã ở READY (mốc ≠ null) không đụng.
async function promotePhanInToReady(pinId, { barcode, tinhChatIn }) {
  const kk = khongKhoaSql('$1', await coCotKhoaErp()); // phần in đang khóa ERP (mig 116) ⇒ giữ tính chất in
  await query(
    `UPDATE phan_in SET tinh_chat_in = COALESCE($2, tinh_chat_in), updated_date = CURRENT_TIMESTAMP WHERE id = $1 AND ${kk}`,
    [pinId, tinhChatIn || null]
  );
  // barcode (IDDotReady) thuộc ĐỢT VẢI: gán cho các đợt đang CHỜ chuyển của phần in nếu chưa có + chuyển vào READY.
  const { rows } = await query(
    `UPDATE dot_vai_ve SET tg_chuyen_ready = now(), barcode = COALESCE(barcode, $2), updated_date = CURRENT_TIMESTAMP
      WHERE phan_in_id = $1 AND tg_chuyen_ready IS NULL AND trang_thai NOT IN ('DA_GOP','DA_HUY')
      RETURNING id`,
    [pinId, barcode || null]
  );
  return rows.map((r) => r.id);
}

// ─────────────────────────────────────────────────────────────────────────────
// HSKT + KTCankiemtra (thay trigger mig 054, mig 059/060). Tất cả BEST-EFFORT gọi
// ngoài transaction chính của processRow — lỗi phụ không chặn đồng bộ đợt vải.
// ─────────────────────────────────────────────────────────────────────────────

// id các checkpoint trạm READY (KHUON/FILM/MUC/QC_XAC_NHAN) của workflow hiện hành.
async function readyCheckpointIds() {
  const { rows } = await query(
    `SELECT cp.ma_checkpoint, cp.id FROM workflow_version wv JOIN tram t ON t.workflow_version_id=wv.id AND t.ma_tram='READY' JOIN checkpoint cp ON cp.tram_id=t.id AND cp.dang_hoat_dong=true WHERE wv.la_hien_hanh=true AND cp.ma_checkpoint = ANY($1)`,
    // 16/11/2026: + mục HSKT (mig 134 — công đoạn Ép/Logo theo tính chất in) để KTCankiemtra=0 không kẹt ở mục HSKT.
    // 17/11/2026: READY dùng chung 1 bộ (`utils/readyCongDoan.js`) — bỏ bộ `_EP`.
    [['KHUON', 'FILM', 'MUC', 'QC_XAC_NHAN', 'HSKT']]
  );
  const m = {};
  rows.forEach((r) => { m[r.ma_checkpoint] = r.id; });
  return m;
}

// KTCankiemtra=0 → GIẢ LẬP kỹ thuật đã xác nhận: đặt DAT cho KHUON/FILM/MUC + QC_XAC_NHAN
// → phần in tech_done + qc_done → vào thẳng Release 1 (không cần thao tác READY).
//
// ⚠⚠ PHẢI ĐÁNH DẤU RÕ LÀ HỆ THỐNG TỰ LÀM (sửa 19/08/2026 — người dùng phát hiện qua phần in
//   `VO-2606-003-A06-F06-C02`). Bản cũ chỉ `SET tg_xac_nhan=now()` nên khi đợt vải THỨ HAI có
//   `KTCankiemtra=0` về, nó **đè mốc lên dòng người thật đã xác nhận ở đợt trước mà GIỮ NGUYÊN TÊN
//   HỌ** ⇒ hệ thống nói "Khoa xác nhận khuôn/film/mực lúc 02:17 sáng" trong khi anh ta không hề bấm.
//   Nay: xóa người xác nhận + ghi `ghi_chu` nêu rõ lý do + ghi `lich_su_trang_thai`.
//
// ⚠ MỐC `tg_xac_nhan` VẪN LÀ `now()` (người dùng chốt): đợt này không qua kỹ thuật nên mốc xác nhận
//   đúng là THỜI ĐIỂM TỰ ĐỘNG XẢY RA. Mốc + người của lần làm THẬT trước đó không mất — chúng nằm ở
//   `lich_su_trang_thai` (bảng này giữ TỪNG lần, không bị ghi đè).
//
// ⚠⚠ READY ghi ở MỨC PHẦN IN (`ket_qua_checkpoint` không có `dot_vai_ve_id`) vì khuôn/film/mực dùng
//   chung cho mọi đợt vải ⇒ **không thể** có 2 mốc cho 2 đợt trên cùng bộ 4 dòng. Chỗ tách theo từng
//   lần chính là `lich_su_trang_thai` bên dưới.
//
// `dotVaiIds` = đợt vải vừa kích hoạt lần tự động này — chỉ để ghi mã đợt vào ghi chú cho dễ truy vết.
const GHI_CHU_TU_DONG = 'Hệ thống tự xác nhận — không qua kỹ thuật (ERP KTCankiemtra=0)';

// Phần in còn đợt vải KHÁC (ngoài `boQua`) đang chờ ở READY (chưa release) mà CHƯA Ready? ⚠ Từ 22/09/2026
// `simulateReadyDone` KHÔNG còn dùng hàm này (thay bằng `coDotKhac`) — giữ lại cho tham chiếu.
async function coDotKhacDangCho(pinId, boQua = []) {
  const { qcDotSql } = require('../../utils/tech');
  const { rows } = await query(
    `SELECT EXISTS (SELECT 1 FROM dot_vai_ve zd WHERE zd.phan_in_id = $1 AND zd.trang_thai NOT IN ('DA_GOP','DA_HUY')
       AND zd.tg_chuyen_ready IS NOT NULL AND NOT (zd.id = ANY($2::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai zl JOIN lenh_san_xuat zls ON zls.id = zl.lenh_san_xuat_id
                        WHERE zl.dot_vai_ve_id = zd.id AND zls.trang_thai <> 'HUY')
       AND NOT ${qcDotSql('zd', '$1::uuid')}) AS e`.replace(/\s+/g, ' '),
    [pinId, boQua]);
  return !!rows[0].e;
}

// Phần in có đợt vải KHÁC (ngoài `boQua`) còn hiệu lực không — BẤT KỂ đợt đó đang chờ, đã Ready hay đã
// release (22/09/2026). Có ⇒ `simulateReadyDone` chỉ được ghi dòng THEO ĐỢT, không đụng dòng tổng.
async function coDotKhac(pinId, boQua = []) {
  const { rows } = await query(
    `SELECT EXISTS (SELECT 1 FROM dot_vai_ve zd WHERE zd.phan_in_id = $1 AND zd.trang_thai NOT IN ('DA_GOP','DA_HUY')
       AND NOT (zd.id = ANY($2::uuid[]))) AS e`.replace(/\s+/g, ' '),
    [pinId, boQua]);
  return !!rows[0].e;
}

async function simulateReadyDone(pinId, dotVaiIds = []) {
  const cp = await readyCheckpointIds();
  const ids = ['KHUON', 'FILM', 'MUC', 'QC_XAC_NHAN', 'HSKT'].map((m) => cp[m]).filter(Boolean);
  if (!ids.length) return;

  // Mã đợt vải cho ghi chú — best-effort, thiếu cũng không sao (ghi chú vẫn nêu đủ lý do).
  let ghiChu = GHI_CHU_TU_DONG;
  const dsDot = (dotVaiIds || []).filter(Boolean);
  if (dsDot.length) {
    try {
      const { rows } = await query(
        'SELECT string_agg(COALESCE(barcode, ma_dot_vai), \', \') AS ds FROM dot_vai_ve WHERE id = ANY($1::uuid[])',
        [dsDot]
      );
      if (rows[0] && rows[0].ds) ghiChu = `${GHI_CHU_TU_DONG} · đợt vải ${rows[0].ds}`;
    } catch (e) { /* ghi chú là phần phụ — không chặn việc xác nhận */ }
  }

  // ⚠ Tra id trạng thái `DAT` theo MÃ, không hardcode UUID (mỗi môi trường một id).
  //   Thiếu dòng này thì bỏ qua phần lịch sử, KHÔNG chặn việc đặt DAT — vào được Release 1 mới là chính.
  let ttDat = null;
  try {
    const { rows } = await query("SELECT id FROM trang_thai WHERE ma_trang_thai = 'DAT' LIMIT 1");
    ttDat = rows[0] ? rows[0].id : null;
  } catch (e) { ttDat = null; }

  // ⚠⚠⚠ THEO ĐỢT VẢI (sửa 21/09/2026 — lỗi người dùng báo): phần in A có đợt 1 (`KTCankiemtra=1`)
  //   đang chờ kỹ thuật, hôm sau đợt 2 (`=0`) về ⇒ bản cũ ghi 4 dòng TỔNG với mốc now() ⇒ theo luật
  //   mốc `qcDotSql`, đợt 1 (lên READY trước mốc) bị coi là "đã Ready" ⇒ BIẾN MẤT khỏi màn Kỹ thuật dù
  //   chưa ai đụng tới. Nay: còn đợt KHÁC đang chờ chưa Ready ⇒ chỉ ghi dòng THEO ĐỢT (`ready_xac_nhan_dot`)
  //   cho đúng các đợt vừa về; dòng tổng giữ nguyên. Không còn đợt nào khác ⇒ đi đường cũ.
  // ⚠⚠⚠ MỞ RỘNG 22/09/2026 (người dùng báo `GL-2608-020-A03-F01-C02`): bản 21/09 chỉ đi đường theo đợt khi
  //   đợt khác còn ĐANG CHỜ. Đợt 1 đã được NGƯỜI THẬT làm xong READY (Khuôn/Film/Mực + QC 14/09) đang
  //   chờ release ⇒ không "đang chờ" ⇒ rơi vào đường cũ ⇒ 4 dòng TỔNG bị ghi đè thành "Hệ thống tự xác
  //   nhận" (mất tên người, mốc nhảy sang 21/09) ⇒ màn READY/hành trình/sidebar chỉ còn thấy lần tự động.
  //   Nay: phần in có BẤT KỲ đợt vải nào khác còn hiệu lực ⇒ chỉ ghi dòng THEO ĐỢT cho đúng đợt vừa về;
  //   đường ghi dòng tổng chỉ còn cho phần in mà đợt vừa về là đợt DUY NHẤT (hoàn toàn tự động).
  //   Đo prod 22/09: 48 phần in đã bị đè kiểu này — nắn bằng `database/scripts/khoi_phuc_ready_bi_tu_dong_de.sql`.
  if (dsDot.length && await coDotKhac(pinId, dsDot)) {
    await withTransaction(async (client) => {
      for (const cpId of ids) {
        for (const dvId of dsDot) {
          await client.query(
            `INSERT INTO ready_xac_nhan_dot (phan_in_id, dot_vai_ve_id, checkpoint_id, trang_thai, nguoi_xac_nhan_id, tg_xac_nhan)
             VALUES ($1,$2,$3,'DAT',NULL,now())
             ON CONFLICT (dot_vai_ve_id, checkpoint_id) DO UPDATE SET trang_thai='DAT', nguoi_xac_nhan_id=NULL,
               tg_xac_nhan=now(), updated_date=CURRENT_TIMESTAMP`.replace(/\s+/g, ' '),
            [pinId, dvId, cpId]);
        }
      }
      await client.query(
        `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, thoi_gian)
         VALUES ('phan_in', $1, 'TU_XAC_NHAN_READY_THEO_DOT', $2::jsonb, CURRENT_TIMESTAMP)`.replace(/\s+/g, ' '),
        [String(pinId), JSON.stringify({ dot_vai_ids: dsDot, ghi_chu: ghiChu })]);
    });
    return;
  }

  await withTransaction(async (client) => {
    // ⚠⚠ MỐC KHÔNG ĐƯỢC SỚM HƠN lúc đợt lên READY (fix 22/09/2026): luật `qcDotSql` so
    //   `tg_xac_nhan >= tg_chuyen_ready`; `now()` của transaction này từng SỚM hơn vài chục ms
    //   (đo prod: 7 đợt, lệch tối đa 0,42 giây) ⇒ đợt vừa được tự xác nhận vẫn bị coi là "chưa Ready".
    const { rows: mr } = await client.query(
      // ⚠ Trả CHUỖI (`::text`), KHÔNG để node-pg đổi sang `Date` của JS — Date chỉ giữ tới mili-giây,
      //   mất phần micro-giây ⇒ mốc lại SỚM hơn `tg_chuyen_ready` vài µs (bắt được lúc kiểm thực).
      'SELECT GREATEST(now(), (SELECT max(tg_chuyen_ready) FROM dot_vai_ve WHERE id = ANY($1::uuid[])))::text AS moc',
      [dsDot]);
    const moc = mr[0].moc;
    for (const id of ids) {
      const { rows } = await client.query(
        `WITH upd AS (UPDATE ket_qua_checkpoint SET trang_thai='DAT', tg_xac_nhan=$4::timestamptz, updated_date=$4::timestamptz, nguoi_xac_nhan_id=NULL, ghi_chu=$3 WHERE phan_in_id=$1 AND checkpoint_id=$2 RETURNING id) INSERT INTO ket_qua_checkpoint (checkpoint_id, phan_in_id, trang_thai, tg_xac_nhan, ghi_chu) SELECT $2,$1,'DAT',$4::timestamptz,$3 WHERE NOT EXISTS (SELECT 1 FROM upd) RETURNING id`,
        [pinId, id, ghiChu, moc]
      );
      // `RETURNING` của CTE `upd` không ra ngoài — nhánh UPDATE trả rỗng, nên tra lại id để ghi lịch sử.
      let kqId = rows[0] && rows[0].id;
      if (!kqId) {
        const r2 = await client.query(
          'SELECT id FROM ket_qua_checkpoint WHERE phan_in_id=$1 AND checkpoint_id=$2 LIMIT 1', [pinId, id]
        );
        kqId = r2.rows[0] && r2.rows[0].id;
      }
      // ⚠ MỖI LẦN TỰ ĐỘNG = 1 DÒNG LỊCH SỬ RIÊNG ⇒ đợt sau không xóa dấu vết đợt trước.
      //   `nguoi_thuc_hien_id` để NULL = hệ thống làm, không gán cho ai.
      if (kqId && ttDat) {
        await client.query(
          'INSERT INTO lich_su_trang_thai (ket_qua_checkpoint_id, trang_thai_moi_id, ly_do, tg_thuc_hien) VALUES ($1,$2,$3,$4::timestamptz)',
          [kqId, ttDat, 'Tự động xác nhận — đợt vải không cần kỹ thuật kiểm tra', moc]
        );
      }
    }
  });
}

// Phần in đã từng release (có lệnh ≠ HUY)?
// `boQuaDotVaiIds` = đợt vải VỪA nhận ở lần sync này — loại ra để không tự coi "đã release" bằng chính
// lệnh của mình (luật KTCankiemtra=1 hỏi: các ĐỢT TRƯỚC đã release chưa?).
async function isPhanInReleased(pinId, boQuaDotVaiIds = []) {
  const ids = (boQuaDotVaiIds || []).filter(Boolean);
  const { rows } = await query(
    `SELECT EXISTS(SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id WHERE dv.phan_in_id=$1 AND ls.trang_thai<>'HUY' AND ($2::uuid[] IS NULL OR NOT (dv.id = ANY($2::uuid[])))) AS e`,
    [pinId, ids.length ? ids : null]
  );
  return !!rows[0].e;
}

// KTCankiemtra=1 + đợt vải MỚI → có phải MỞ LẠI READY không?
// ĐÚNG khi phần in đã "xong READY một lần rồi" mà nay có vải về thêm, tức là:
//   (a) đợt TRƯỚC đã release (có lệnh ≠ HUY) — điều kiện CŨ, giữ nguyên; HOẶC
//   (b) phần in đã QC xác nhận READY (`QC_XAC_NHAN` = DAT) và CÓ đợt vải khác ngoài đợt vừa nhận.
// Nhánh (b) là chỗ BỊ SÓT: đợt 1 làm READY xong nhưng Kế hoạch CHƯA bấm Release 1 thì phần in không có
// lệnh nào ⇒ điều kiện cũ trả false ⇒ đợt 2 về "thừa hưởng" luôn READY của đợt 1 và KHÔNG hiện lại ở màn
// READY (`listCandidates` lọc `qc_done = false`). Ca thật 07/08/2026: SL-2607-010-A04-F05-C01 (đợt 2 lên
// 09:33, lệnh LSX0450 mãi 10:50 mới tạo) và GL-2606-005-A01-F01-C01.
// ⚠ Bắt buộc có "đợt vải KHÁC" ở nhánh (b): phần in mà kỹ thuật làm READY TRƯỚC khi vải về (chưa có đợt
// nào) thì đợt đầu tiên về KHÔNG được xóa công đã làm — đó không phải "vải về thêm".
// (a) luôn kéo theo "có đợt khác" nên không cần kiểm lại.
async function canLamLaiReady(pinId, boQuaDotVaiIds = []) {
  const ids = (boQuaDotVaiIds || []).filter(Boolean);
  const { rows } = await query(
    `SELECT (EXISTS(SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id JOIN dot_vai_ve dv ON dv.id=lsd.dot_vai_ve_id WHERE dv.phan_in_id=$1 AND ls.trang_thai<>'HUY' AND ($2::uuid[] IS NULL OR NOT (dv.id = ANY($2::uuid[])))) OR (EXISTS(SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint cp ON cp.id=k.checkpoint_id AND cp.ma_checkpoint='QC_XAC_NHAN' JOIN tram t ON t.id=cp.tram_id AND t.ma_tram='READY' JOIN workflow_version wv ON wv.id=t.workflow_version_id AND wv.la_hien_hanh WHERE k.phan_in_id=$1 AND k.trang_thai='DAT') AND EXISTS(SELECT 1 FROM dot_vai_ve dk WHERE dk.phan_in_id=$1 AND dk.trang_thai NOT IN ('DA_GOP','DA_HUY') AND ($2::uuid[] IS NULL OR NOT (dk.id = ANY($2::uuid[])))))) AS e`,
    [pinId, ids.length ? ids : null]
  );
  return !!rows[0].e;
}

// ⚠⚠⚠ ĐỢT VẢI MỚI (KTCankiemtra=1) — CHỈ GẮN CỜ, KHÔNG HỦY XÁC NHẬN READY (chốt 16/09/2026).
//
// Trước đây job ERP gọi `reopenReadyForPhanIn` (hủy sạch Khuôn/Film/Mực/QC của CẢ PHẦN IN) để đợt mới
// hiện lại ở màn READY. Cái giá: **đợt vải CŨ đã Ready đang chờ release cũng mất trạng thái** ⇒ ở màn
// Release 1 nó tụt xuống badge "Chờ Ready" và bấm xác nhận thì rơi vào Kế hoạch tạm thay vì release
// thật — đúng lỗi người dùng báo ("đợt 1 đang ở Release 1, đợt 2 về là hỏng cả hai").
//
// Nay "đã Ready" xét theo TỪNG ĐỢT VẢI qua MỐC (`utils/tech.js qcDotSql`): đợt về SAU mốc QC tự động
// được coi là CHƯA Ready ⇒ phần in hiện lại ở READY **mà không phải đụng vào dòng xác nhận nào**.
// ⇒ Job chỉ còn gắn cờ `can_lam_lai_ready` (luật đi tắt Test Run vẫn cần cờ này).
// ⚠ `reopenReadyForPhanIn` bên dưới GIỮ NGUYÊN — nó vẫn là đường đúng cho các ca NGƯỜI BẤM trả về
//   (Release 1 → Kỹ thuật · Xác nhận chạy → Kỹ thuật · Quản trị phần in): ở đó người dùng CỐ Ý muốn
//   hủy công đã làm. Đừng gộp 2 việc này lại.
async function flagLamLaiReady(pinId) {
  const { rowCount } = await query(
    `UPDATE dot_vai_ve dv SET can_lam_lai_ready=true, updated_date=now()
      WHERE dv.phan_in_id=$1 AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
        AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id=l.lenh_san_xuat_id
                        WHERE l.dot_vai_ve_id=dv.id AND ls.trang_thai<>'HUY')`.replace(/\s+/g, ' '),
    [pinId]
  );
  return rowCount;
}

// KTCankiemtra=1 cho phần in ĐÃ release (đợt mới) → MỞ LẠI READY (port SQL trigger mig 054):
// hủy xác nhận READY (Khuôn/Film/Mực/QC) + gắn cờ can_lam_lai_ready cho đợt chưa release.
// ⚠ TỪ 16/09/2026 JOB ERP KHÔNG CÒN GỌI HÀM NÀY (xem `flagLamLaiReady` ngay trên) — nó chỉ còn phục vụ
//   các đường NGƯỜI BẤM trả về Kỹ thuật. Đừng nối lại vào `erpsync.service`.
// ⚠⚠⚠ TRẢ VỀ READY NHƯNG **GIỮ NGUYÊN XÁC NHẬN KỸ THUẬT** — chỉ hủy QC (người dùng chốt 16/09/2026).
//
// Vì sao: hủy sạch Khuôn/Film/Mực làm MẤT dấu "ai xác nhận, lúc nào" khỏi 2 sidebar *Lịch sử* và
// *Đã hoàn thành* của màn READY (2 nguồn đó chỉ liệt kê dòng `trang_thai='DAT'`) ⇒ không còn đối
// chiếu được công của tổ kỹ thuật. Giữ lại thì lịch sử nguyên vẹn, và phần in VẪN quay về màn READY
// (kỹ thuật) vì `qc_done` đã false — kỹ thuật thấy badge + lý do trả về để biết phải làm lại gì.
//
// ⚠⚠ ĐÁNH ĐỔI ĐÃ BÁO VÀ NGƯỜI DÙNG CHẤP NHẬN: 3 mục KT còn `DAT` ⇒ `tech_done` vẫn TRUE ⇒ QC có thể
//   bấm duyệt lại NGAY mà kỹ thuật không phải thao tác gì. Hệ thống KHÔNG còn ép làm lại — việc đó
//   nay dựa vào badge "bị trả về" + lý do. Đây chính là điều ghi chú cũ ở `returnTestRunToReady` gọi
//   là "lỗi"; nay là LỰA CHỌN có chủ đích, đừng tự ý đảo lại.
//
// ⚠ GIỮ `reopenReadyForPhanIn` bên dưới cho đường CỐ Ý xóa sạch công đã làm:
//   *Quản trị phần in → đặt lại giai đoạn READY_KT* (ở đó đã có sẵn đích READY_QA = chỉ hủy QC).
// `gd` (14/11/2026 — READY theo công đoạn): công đoạn bị trả về ⇒ chỉ hủy QC của BỘ mà công đoạn đó đọc
//   (`readyCongDoan.maQcGdSql`). Mặc định 'IN' = như cũ.
// `clientNgoai` (23/11/2026): chạy trong transaction của caller (trả về theo công đoạn — `utils/giuReadyCongDoan.js`).
async function chiHuyQcReady(pinId, gd = 'IN', clientNgoai = null) {
  const { maQcGdSql, chuanGd } = require('../../utils/readyCongDoan');
  const chay = clientNgoai ? (fn) => fn(clientNgoai) : withTransaction;
  await chay(async (client) => {
    await client.query(
      `UPDATE ket_qua_checkpoint SET trang_thai='HUY', nguoi_xac_nhan_id=NULL, tg_xac_nhan=NULL, updated_date=now() WHERE phan_in_id=$1 AND trang_thai='DAT' AND checkpoint_id IN (SELECT cp.id FROM checkpoint cp JOIN tram t ON t.id=cp.tram_id JOIN workflow_version wv ON wv.id=t.workflow_version_id AND wv.la_hien_hanh WHERE t.ma_tram='READY' AND cp.ma_checkpoint=(SELECT ${maQcGdSql('zp', `'${chuanGd(gd)}'`)} FROM phan_in zp WHERE zp.id=$1))`.replace(/\s+/g, ' '),
      [pinId]
    );
    await client.query(
      `UPDATE dot_vai_ve dv SET can_lam_lai_ready=true, updated_date=now() WHERE dv.phan_in_id=$1 AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id=l.lenh_san_xuat_id WHERE l.dot_vai_ve_id=dv.id AND ls.trang_thai<>'HUY')`,
      [pinId]
    );
  });
}

async function reopenReadyForPhanIn(pinId) {
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE ket_qua_checkpoint SET trang_thai='HUY', nguoi_xac_nhan_id=NULL, tg_xac_nhan=NULL, updated_date=now() WHERE phan_in_id=$1 AND trang_thai='DAT' AND checkpoint_id IN (SELECT cp.id FROM checkpoint cp JOIN tram t ON t.id=cp.tram_id JOIN workflow_version wv ON wv.id=t.workflow_version_id AND wv.la_hien_hanh WHERE t.ma_tram='READY')`,
      [pinId]
    );
    await client.query(
      `UPDATE dot_vai_ve dv SET can_lam_lai_ready=true, updated_date=now() WHERE dv.phan_in_id=$1 AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id=l.lenh_san_xuat_id WHERE l.dot_vai_ve_id=dv.id AND ls.trang_thai<>'HUY')`,
      [pinId]
    );
  });
}

// Lưu vết KTCankiemtra vào đợt vải (boolean: 1=cần KT → true).
async function setDotVaiKtCanKiemTra(dotVaiIds, val) {
  if (!dotVaiIds || !dotVaiIds.length || val == null) return;
  const kk = khongKhoaSql('dot_vai_ve.phan_in_id', await coCotKhoaErp()); // phần in khóa ERP (mig 116) ⇒ giữ cờ
  await query(`UPDATE dot_vai_ve SET kt_can_kiem_tra=$2, updated_date=now() WHERE id = ANY($1::uuid[]) AND ${kk}`,
    [dotVaiIds, Number(val) === 1]);
}

// Upsert HSKT cho 1 phần in theo barcode_hskt (mô hình nhiều–nhiều + phiên bản, mig 059).
// - Chưa có HSKT active theo barcode → tạo mới (phiên bản 1) + ghi lịch sử TAO.
// - Đã có, Pain khác → tạo PHIÊN BẢN MỚI (deactivate bản cũ + relink phần in) + lịch sử.
// - Link phần in vào HSKT active (junction hskt_phan_in).
// ERP có dòng gửi `Pain` nhưng THIẾU `BarcodeHKT` (thực tế 29/07: 15/130 dòng) — trước đây bỏ qua hẳn
// ⇒ phần in đó KHÔNG có HSKT ⇒ mọi màn hiện "Phương án in = —". Nay vẫn tạo HSKT (barcode NULL, ma_hskt
// = code phần) để giữ phương án in; không quét được bằng mã vạch (không có) và KHÔNG gom set (cần barcode).
// Khi ERP gửi barcode thật về sau, bản không-barcode bị vô hiệu hóa để không tồn tại 2 HSKT active.
// ─── PHẦN IN LUỒNG LOGO ⇒ PHƯƠNG ÁN IN = LOGO (4) ─────────────────────────────
// Hàng nhóm Logo (*Tính chất in* luồng LOGO ⇒ `phan_in.luong_sx = 'LOGO'`) ERP hay gửi Pain Bàn ⇒ ở Release 1 rơi vào chip Bàn.
//   PA tự động của hồ sơ có phần in luồng Logo = Logo, trừ khi ERP gửi Ép (4) ⇒ giữ Ép (18/11/2026: 4 Ép · 5 Logo — ERP gửi 5 = Logo). `pa_in_sua_tay` vẫn thắng (caller xét).
//   Áp ở: tạo / cập nhật HSKT từ ERP (`upsertHsktForPin`, `upsertHsktNoBarcode`) + post-pass `applyPainTheoSanLuong`
//   + quét tự lành `hsktLogoSaiPain` mỗi lượt đồng bộ (phần in đổi luồng sang Logo ở Quản trị phần in / Tính chất in).
const HSKT_CO_LOGO_SQL = (hsktExpr) => `EXISTS (SELECT 1 FROM hskt_phan_in hpl JOIN phan_in pl ON pl.id = hpl.phan_in_id AND pl.dang_hoat_dong WHERE hpl.hskt_id = ${hsktExpr} AND hpl.dang_hoat_dong AND pl.luong_sx = 'LOGO')`;
const painTuDongLogo = (pain) => (laPainTheoErp(pain) ? Number(pain) : PAIN_LOGO);
async function laPhanInLogo(client, pinId) {
  if (!pinId) return false;
  const { rows } = await client.query("SELECT 1 FROM phan_in WHERE id = $1 AND luong_sx = 'LOGO'", [pinId]);
  return rows.length > 0;
}
async function hsktCoLogo(client, hsktId, pinId) {
  if (await laPhanInLogo(client, pinId)) return true;
  if (!hsktId) return false;
  const { rows } = await client.query(`SELECT ${HSKT_CO_LOGO_SQL('$1')} AS co`, [hsktId]);
  return !!(rows[0] && rows[0].co);
}

async function upsertHsktNoBarcode(client, { pinId, maPhan, pain: painErp, inset, actorId }) {
  // Phần in luồng Logo ⇒ PA Logo (trừ ERP gửi Ép) — `painTuDongLogo`.
  const pain = (await laPhanInLogo(client, pinId)) ? painTuDongLogo(painErp) : painErp;
  const { rows: cur } = await client.query(
    `SELECT h.id, h.phuong_an_in, h.pa_in_sua_tay FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id
      WHERE hp.phan_in_id = $1 AND hp.dang_hoat_dong AND h.dang_hoat_dong AND h.barcode_hskt IS NULL LIMIT 1`,
    [pinId]
  );
  if (cur.length) {
    // MES THẮNG: đã sửa tay thì ERP không ghi đè phương án in (chỉ còn cập nhật inset).
    const painGhi = cur[0].pa_in_sua_tay === true ? null : (pain ?? null);
    await client.query(
      `UPDATE ho_so_ky_thuat SET phuong_an_in = COALESCE($2, phuong_an_in), inset = COALESCE($3, inset),
         updated_date = now() WHERE id = $1`,
      [cur[0].id, painGhi, inset ?? null]
    );
    return cur[0].id;
  }
  const ins = await client.query(
    `INSERT INTO ho_so_ky_thuat (barcode_hskt, ma_hskt, phuong_an_in, inset, phien_ban, dang_hoat_dong, created_by)
     VALUES (NULL,$1,$2,$3,1,true,$4) RETURNING id`,
    [maPhan || null, pain ?? null, inset ?? null, actorId]
  );
  const id = ins.rows[0].id;
  await client.query(
    `INSERT INTO hskt_phan_in (hskt_id, phan_in_id, created_by) VALUES ($1,$2,$3)
     ON CONFLICT (hskt_id, phan_in_id) DO UPDATE SET dang_hoat_dong=true`,
    [id, pinId, actorId]
  );
  await client.query(
    `INSERT INTO lich_su_hskt (hskt_id, phan_in_id, hanh_dong, chi_tiet, phien_ban, nguoi_id) VALUES ($1,$2,'TAO',$3,1,$4)`,
    [id, pinId, 'Tạo HSKT từ ERP (ERP thiếu BarcodeHKT — chỉ lưu phương án in)', actorId]
  );
  return id;
}

// ─── LUẬT SẢN LƯỢNG → PHƯƠNG ÁN IN (chốt 2026-08-03) ─────────────────────────
// Tổng SL VẢI VỀ của CẢ HSKT (mọi đợt vải của mọi phần in trong HSKT — đúng nghĩa "set" khi gom set):
//   ≥ 2000 → in MÁY (Pain 2) · < 2000 → in BÀN (Pain 1).
// ⚠ Luật này ĐÈ `Pain` mà ERP gửi (ERP chỉ còn là giá trị khởi tạo), nhưng VẪN TÔN TRỌNG
// `pa_in_sua_tay` — kỹ thuật đã sửa tay ở trang Hồ sơ kỹ thuật thì không ai ghi đè.
// KHÔNG đụng `barcode_hskt`: barcode do ERP cấp, MES chỉ đổi số cuối khi NGƯỜI DÙNG sửa tay (mig 064).
const NGUONG_VAI_IN_MAY = 2000;
const PAIN_MAY = 2;
const PAIN_BAN = 1;

// ─── ĐỢT VẢI BỔ SUNG ⇒ LUÔN IN BÀN (người dùng chốt 16/09/2026) ──────────────
// Hàng bổ sung là chạy tiếp thứ ĐÃ IN RỒI, số lượng thường nhỏ và gấp ⇒ luôn in bàn, KHÔNG xét
// ngưỡng sản lượng. Luật này THẮNG luật ≥2000 → Máy.
// ⚠⚠ Điều kiện là **CÓ ÍT NHẤT 1 đợt bổ sung** trong hồ sơ (người dùng chọn phương án này sau khi
//   xem số đo prod 16/09: 814/2797 hồ sơ có đợt bổ sung, trong đó **54 hồ sơ đang in Máy sẽ chuyển
//   sang Bàn** ngay khi deploy). Phương án "mọi đợt đều bổ sung" chỉ đổi 4 hồ sơ — đã cân nhắc và BỎ.
// ⚠ So theo MÃ `loai_dot_vai.ma_loai`, KHÔNG so tên hiển thị (cùng luật với `LOAI_BO_TEST_RUN`
//   của `planning.service` — đổi tên hiển thị không được làm hỏng luật).
// ⚠ Chỉ là MẶC ĐỊNH — VẪN TÔN TRỌNG `pa_in_sua_tay` (chốt lại 28/09/2026, gỡ "khóa chặt" 26/09):
//   kỹ thuật đã sửa tay thì không ai ghi đè, y hệt luật sản lượng.
//   Đó là lối thoát DUY NHẤT của cả hệ cho phương án in — bỏ nó đi thì người dùng đổi xong thấy job
//   ERP kéo về sau 5 phút mà không hiểu vì sao (đúng sự cố vòng lặp Pain 04-05/08/2026).
const LOAI_LUON_IN_BAN = ['BO_SUNG'];
const LUON_IN_BAN_SQL = LOAI_LUON_IN_BAN.map((m) => `'${m}'`).join(',');

// Tạo PHIÊN BẢN MỚI khi đổi phương án in (dùng chung cho nhánh ERP `Pain` và luật sản lượng).
// Đổi phương án in → tạo PHIÊN BẢN MỚI. **ĐỔI LUÔN SỐ CUỐI `barcode_hskt`** theo phương án in
// (quy tắc mig 064: 11 số đầu = định danh, số cuối = 1 Bàn / 2 Máy / 3 Robot) — giống hệt khi sửa tay ở
// trang Hồ sơ kỹ thuật, để mã vạch luôn khớp phương án in đang hiệu lực. `barcode_hskt_goc` GIỮ NGUYÊN
// (mã ERP cấp) và mọi đường tra cứu so **11 SỐ ĐẦU** nên đổi đuôi KHÔNG làm mất dấu hồ sơ.
// Barcode sai định dạng (không phải 12 số) → giữ nguyên, không bịa mã.
async function taoPhienBanPain(client, { hsktId, phienBan, curPain, pain, pinId, chiTiet, actorId }) {
  const { rows: old } = await client.query(
    'SELECT barcode_hskt, ma_hskt FROM ho_so_ky_thuat WHERE id=$1', [hsktId]);
  const bcCu = old.length ? old[0].barcode_hskt : null;
  const bcMoi = applyPainToBarcode(bcCu, pain) || bcCu;
  // `ma_hskt` được set = barcode lúc tạo ⇒ chỉ đổi theo khi nó đang ĐÚNG BẰNG barcode cũ.
  const maMoi = old.length && old[0].ma_hskt && old[0].ma_hskt === bcCu ? bcMoi : (old.length ? old[0].ma_hskt : null);
  await client.query('UPDATE ho_so_ky_thuat SET dang_hoat_dong=false, updated_date=now() WHERE id=$1', [hsktId]);
  const ins = await client.query(
    `INSERT INTO ho_so_ky_thuat (barcode_hskt, barcode_hskt_goc, pa_in_sua_tay, ma_hskt, phuong_an_in, inset, phien_ban, ma_don_ready, so_luong_vai_pass, so_lan_in, so_pass_bo, thong_so_json, ghi_chu, dang_hoat_dong, created_by) SELECT $5, COALESCE(barcode_hskt_goc, barcode_hskt), false, $6, $2, inset, $3, ma_don_ready, so_luong_vai_pass, so_lan_in, so_pass_bo, thong_so_json, ghi_chu, true, $4 FROM ho_so_ky_thuat WHERE id=$1 RETURNING id`,
    [hsktId, pain, phienBan + 1, actorId, bcMoi, maMoi]
  );
  const newId = ins.rows[0].id;
  await client.query(
    `INSERT INTO hskt_phan_in (hskt_id, phan_in_id, created_by) SELECT $2, phan_in_id, $3 FROM hskt_phan_in WHERE hskt_id=$1 AND dang_hoat_dong ON CONFLICT (hskt_id, phan_in_id) DO NOTHING`,
    [hsktId, newId, actorId]
  );
  await client.query('UPDATE hskt_phan_in SET dang_hoat_dong=false WHERE hskt_id=$1', [hsktId]);
  await client.query(
    `INSERT INTO lich_su_hskt (hskt_id, phan_in_id, hanh_dong, chi_tiet, phien_ban, nguoi_id) VALUES ($1,$2,'DOI_PHUONG_AN_IN',$3,$4,$5)`,
    [newId, pinId || null,
     (chiTiet || `Đổi phương án in ${curPain ?? '—'}→${pain}`)
       + (bcMoi && bcCu && bcMoi !== bcCu ? ` · mã vạch ${bcCu} → ${bcMoi}` : ''),
     phienBan + 1, actorId]
  );
  return newId;
}

// Áp luật sản lượng cho 1 HSKT. Gọi SAU KHI đã upsert xong đợt vải của cả lần sync (post-pass) để
// tổng SL là số CUỐI CÙNG — nếu gọi giữa vòng lặp thì tổng còn thiếu, sinh phiên bản rác.
// Trả `{ doi: bool, tong, pain }` (best-effort, lỗi thì ném để caller log).
async function applyPainTheoSanLuong(hsktId, actorId = null) {
  return withTransaction(async (client) => {
    const { rows: cur } = await client.query(
      `SELECT id, phuong_an_in, phien_ban, pa_in_sua_tay FROM ho_so_ky_thuat
        WHERE id = $1 AND dang_hoat_dong = true`, [hsktId]);
    if (!cur.length) return { doi: false, tong: null, pain: null };
    const h = cur[0];
    const { rows: [sl] } = await client.query(
      `SELECT COALESCE(SUM(dv.so_luong_vai_ve),0)::int AS tong,
              count(*) FILTER (WHERE ldv.ma_loai IN (${LUON_IN_BAN_SQL}))::int AS n_luon_ban,
              ${HSKT_CO_LOGO_SQL('$1::uuid')} AS co_logo
         FROM hskt_phan_in hp
         JOIN phan_in pin ON pin.id = hp.phan_in_id AND pin.dang_hoat_dong
         JOIN dot_vai_ve dv ON dv.phan_in_id = pin.id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY')
         LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
        WHERE hp.hskt_id = $1 AND hp.dang_hoat_dong`.replace(/\s+/g, ' '), [hsktId]);
    const tong = Number(sl.tong) || 0;
    // ⚠⚠ ĐỢT BỔ SUNG THẮNG NGƯỠNG SẢN LƯỢNG — xem `LOAI_LUON_IN_BAN` ở đầu khối.
    const coLuonBan = Number(sl.n_luon_ban) > 0;
    // ⚠⚠ Phần in luồng LOGO ⇒ Logo, thắng cả sản lượng lẫn bổ sung — `painTuDongLogo` (đầu khối HSKT).
    const coLogo = sl.co_logo === true;
    const pain = coLogo ? PAIN_LOGO : coLuonBan ? PAIN_BAN : (tong >= NGUONG_VAI_IN_MAY ? PAIN_MAY : PAIN_BAN);
    // ⚠⚠ Logo / Ép (Pain 4 / 5) là LOẠI hàng do ERP quyết, không phải Bàn ↔ Máy theo sản lượng ⇒ không đè (kể cả có đợt
    //   bổ sung) — `utils/hskt.js PAIN_THEO_ERP`. Trước đây ERP gửi Pain 5, 1 giây sau luật bổ sung kéo về Bàn.
    if (laPainTheoErp(h.phuong_an_in)) return { doi: false, tong, pain: Number(h.phuong_an_in), bo_qua: 'logo_ep' };
    // ⚠ Bổ sung ⇒ Bàn chỉ là MẶC ĐỊNH (28/09/2026, gỡ khóa chặt 26/09): người đã sửa tay thì giữ.
    if (h.pa_in_sua_tay === true) return { doi: false, tong, pain, bo_qua: 'sua_tay' };
    if (Number(h.phuong_an_in) === pain) return { doi: false, tong, pain };
    const { rows: [pin0] } = await client.query(
      'SELECT phan_in_id FROM hskt_phan_in WHERE hskt_id=$1 AND dang_hoat_dong LIMIT 1', [hsktId]);
    // Ghi RÕ LÝ DO vào lịch sử HSKT: 2 luật cho ra cùng giá trị 1 (Bàn) nhưng vì lý do khác hẳn nhau —
    // không ghi rõ thì sau này không ai truy được vì sao hồ sơ 3000 m lại ra in Bàn.
    const lyDo = coLogo
      ? 'phần in thuộc nhóm Logo (Tính chất in) ⇒ phương án in Logo'
      : coLuonBan
      ? `có đợt vải BỔ SUNG ⇒ luôn in Bàn (tổng ${tong} pcs, bỏ qua ngưỡng ${NGUONG_VAI_IN_MAY})`
      : `tự động theo sản lượng: ${tong} pcs vải ${tong >= NGUONG_VAI_IN_MAY ? '≥' : '<'} `
        + `${NGUONG_VAI_IN_MAY} ⇒ ${pain === PAIN_MAY ? 'in Máy' : 'in Bàn'}`;
    const newId = await taoPhienBanPain(client, {
      hsktId, phienBan: h.phien_ban || 1, curPain: h.phuong_an_in, pain,
      pinId: pin0 ? pin0.phan_in_id : null, actorId,
      chiTiet: `Đổi phương án in ${h.phuong_an_in ?? '—'}→${pain} (${lyDo})`,
    });
    return { doi: true, tong, pain, hskt_id: newId, luon_ban: coLuonBan };
  });
}

// ─── ĐỢT VẢI MỚI VỀ ⇒ PHẦN IN ĐANG ẨN VÌ HẾT ĐỢT VẢI HIỆN LẠI (26/09/2026) ─────────────────
// Phần in bị ẩn khi đợt vải cuối bị hủy (tab Hủy đợt vải · GN "Hủy đợt vải — không in" · script ẩn
// phần in hết đợt) **VÀ cả phần in bị "Hủy phần in"** (người dùng chốt 29/09/2026: phần in hiện
// ⟺ có ≥1 đợt vải sống). ERP đẩy ĐỢT MỚI về ⇒ có vải để in ⇒ bật lại phần in.
// ⚠ An toàn vì chỉ gọi khi `laDotMoi` (đợt `ma_dot_vai` MỚI): ERP gửi lại đợt cũ thì `upsertDotVai`
//   không đụng `trang_thai` ⇒ đợt đã hủy không sống lại, phần in đã hủy không tự bật.
// ⚠ Chỉ bật phần in — lệnh/tem/đợt cũ bị "Hủy phần in" GIỮ `HUY` (muốn khôi phục cả chúng thì dùng tab
//   "Mở phần in" TRƯỚC khi đợt mới về).
async function moLaiPhanInCoDotMoi(pinId, dotVaiIds, actorId = null) {
  const { rows } = await query(
    'UPDATE phan_in pin SET dang_hoat_dong = true, updated_by = $2, updated_date = CURRENT_TIMESTAMP WHERE pin.id = $1 AND pin.dang_hoat_dong = false RETURNING pin.id, pin.ma_phan',
    [pinId, actorId]);
  if (!rows.length) return false;
  await query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by) VALUES ('phan_in', $1, 'MO_PHAN_IN_DOT_MOI', $2::jsonb, $3, CURRENT_TIMESTAMP, $3)`,
    [String(pinId), JSON.stringify({ ma_phan: rows[0].ma_phan, dot_vai_ids: dotVaiIds || [], ly_do: 'Có đợt vải mới từ ERP' }), actorId]);
  return true;
}

// HSKT đang hoạt động CÓ đợt vải BỔ SUNG còn hiệu lực (luật "luôn in Bàn").
async function hsktCoBoSung(hsktId) {
  const { rows } = await query(
    `SELECT 1 FROM hskt_phan_in hp JOIN phan_in pin ON pin.id = hp.phan_in_id AND pin.dang_hoat_dong JOIN dot_vai_ve dv ON dv.phan_in_id = pin.id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY') JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id AND ldv.ma_loai IN (${LUON_IN_BAN_SQL}) WHERE hp.hskt_id = $1 AND hp.dang_hoat_dong LIMIT 1`,
    [hsktId]);
  return rows.length > 0;
}

// Mọi HSKT active có đợt bổ sung mà phương án in ≠ Bàn — job ERP quét MỖI LƯỢT để tự lành cả hồ sơ
// cũ (luật bổ sung ra đời sau, hồ sơ không được sync lại thì không bao giờ được tính lại).
// Bỏ hồ sơ Logo / Ép (`PAIN_THEO_ERP`) — luật bổ sung không áp cho chúng.
async function hsktBoSungSaiPain() {
  const { rows } = await query(
    `SELECT DISTINCT h.id FROM ho_so_ky_thuat h JOIN hskt_phan_in hp ON hp.hskt_id = h.id AND hp.dang_hoat_dong JOIN phan_in pin ON pin.id = hp.phan_in_id AND pin.dang_hoat_dong JOIN dot_vai_ve dv ON dv.phan_in_id = pin.id AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY') JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id AND ldv.ma_loai IN (${LUON_IN_BAN_SQL}) WHERE h.dang_hoat_dong AND NOT COALESCE(h.pa_in_sua_tay,false) AND COALESCE(h.phuong_an_in,0) <> ${PAIN_BAN} AND COALESCE(h.phuong_an_in,0) NOT IN (${PAIN_THEO_ERP.join(',')})`);
  return rows.map((r) => r.id);
}

// Mọi HSKT active có phần in luồng LOGO mà PA chưa phải Logo / Ép, chưa sửa tay — job ERP quét MỖI LƯỢT rồi đưa vào post-pass
//   `applyPainTheoSanLuong` (tự lành hồ sơ cũ + phần in đổi luồng sang Logo sau khi đã có hồ sơ).
async function hsktLogoSaiPain() {
  const { rows } = await query(
    `SELECT DISTINCT h.id FROM ho_so_ky_thuat h JOIN hskt_phan_in hp ON hp.hskt_id = h.id AND hp.dang_hoat_dong JOIN phan_in pin ON pin.id = hp.phan_in_id AND pin.dang_hoat_dong AND pin.luong_sx = 'LOGO' WHERE h.dang_hoat_dong AND NOT COALESCE(h.pa_in_sua_tay,false) AND COALESCE(h.phuong_an_in,0) NOT IN (${PAIN_THEO_ERP.join(',')})`);
  return rows.map((r) => r.id);
}

// `daDoiPain` (Set, tùy chọn — 1 Set / lượt đồng bộ): hồ sơ đã đổi phương án in theo Pain Logo / Ép của ERP trong lượt này
//   ⇒ dòng sau của cùng hồ sơ không đổi nữa (chốt chống đổi qua lại nếu ERP gửi lẫn Pain trong 1 lượt).
async function upsertHsktForPin({ pinId, barcodeHskt, pain, inset, maDonReady, maPhan, actorId = null, daDoiPain = null }) {
  if (!barcodeHskt) {
    if (pain == null) return null; // không có gì để lưu
    return withTransaction((client) => upsertHsktNoBarcode(client, { pinId, maPhan, pain, inset, actorId }));
  }
  return withTransaction(async (client) => {
    // ⚠⚠ TRA BỎ SỐ CUỐI — SO **11 SỐ ĐẦU** (chốt 2026-08-04): số cuối barcode = phương án in, mà MES
    // đổi phương án in (sửa tay hoặc luật sản lượng) là đổi luôn số cuối, còn ERP **giữ nguyên** mã cũ.
    // So đủ 12 số thì không tìm thấy ⇒ TẠO HSKT TRÙNG LẶP (2 bản active/phần in). So 11 số đầu là cách
    // chắc nhất, không phụ thuộc `barcode_hskt_goc` có được set hay không.
    // An toàn vì 11 số đầu DUY NHẤT (đối chiếu prod: 252/252 HSKT active, 0 va chạm — xem DATABASE.md §3).
    // Vẫn giữ 2 vế khớp chính xác cho barcode KHÔNG đúng dạng 12 số.
    const { rows: act } = await client.query(
      `SELECT id, phuong_an_in, phien_ban, pa_in_sua_tay FROM ho_so_ky_thuat
        WHERE dang_hoat_dong=true
          AND (barcode_hskt=$1 OR barcode_hskt_goc=$1
               OR (barcode_hskt ~ '^[0-9]{12}$' AND $1 ~ '^[0-9]{12}$'
                   AND left(barcode_hskt,11) = left($1,11)))
        ORDER BY phien_ban DESC LIMIT 1`.replace(/\s+/g, ' '),
      [barcodeHskt]
    );
    let hsktId; let phienBan; let curPain;
    // Phần in luồng Logo (hoặc hồ sơ đã có phần in Logo) ⇒ PA Logo, trừ ERP gửi Ép — `painTuDongLogo`.
    //   ⚠ Phải áp TRƯỚC nhánh "ra khỏi 4 / 5 theo ERP" bên dưới: không thì ERP gửi Bàn kéo hồ sơ khỏi Logo, post-pass đưa lại
    //   Logo ⇒ +2 phiên bản mỗi 5 phút (đúng kiểu sự cố vòng lặp Pain 04/08).
    if (await hsktCoLogo(client, act.length ? act[0].id : null, pinId)) pain = painTuDongLogo(pain);
    if (!act.length) {
      const ins = await client.query(
        `INSERT INTO ho_so_ky_thuat (barcode_hskt, barcode_hskt_goc, ma_hskt, phuong_an_in, inset, phien_ban, ma_don_ready, dang_hoat_dong, created_by) VALUES ($1,$1,$1,$2,$3,1,$4,true,$5) RETURNING id`,
        [barcodeHskt, pain ?? null, inset ?? null, maDonReady || null, actorId]
      );
      hsktId = ins.rows[0].id;
      await client.query(
        `INSERT INTO lich_su_hskt (hskt_id, phan_in_id, hanh_dong, chi_tiet, phien_ban, nguoi_id) VALUES ($1,$2,'TAO',$3,1,$4)`,
        [hsktId, pinId, `Tạo HSKT từ ERP (barcode ${barcodeHskt})`, actorId]
      );
    } else {
      hsktId = act[0].id; phienBan = act[0].phien_ban || 1; curPain = act[0].phuong_an_in;
      // MES THẮNG: đã sửa tay ở trang Hồ sơ kỹ thuật thì ERP KHÔNG ghi đè phương án in nữa
      // (cũng không đụng barcode). Vẫn cập nhật inset/ma_don_ready ở dưới.
      // CỐ Ý không ghi `lich_su_hskt` cho lần bỏ qua: job ERP chạy 5 PHÚT/LẦN sẽ spam lịch sử —
      // thay bằng badge "Đã sửa tay" ở trang Hồ sơ kỹ thuật.
      // ⚠⚠ KHÔNG ghi đè `phuong_an_in` bằng Pain của ERP cho HSKT ĐÃ TỒN TẠI — `Pain` chỉ là giá trị
      // KHỞI TẠO (nhánh tạo mới ở trên). Từ 2026-08-03 phương án in do **LUẬT SẢN LƯỢNG** quyết định
      // (`applyPainTheoSanLuong`, ≥2000 → Máy), nên nếu ở đây vẫn kéo về Pain của ERP thì 2 bên đá nhau:
      //   sync N   : ERP ghi Pain=2 → phiên bản mới
      //   post-pass: sản lượng 100 m < 2000 → đổi về 1 → phiên bản mới
      //   sync N+1 : ERP lại ghi Pain=2 …  ⇒ **+2 phiên bản mỗi 5 PHÚT, vô hạn**.
      // Đã xảy ra thật (04/08/2026): 1 HSKT lên `phien_ban=134`, 1101/1434 bản ghi là phiên bản rác,
      // 525 dòng lịch sử "(ERP)" ↔ 555 dòng "theo sản lượng". Giữ nguyên bản active, chỉ cập nhật
      // inset/ma_don_ready ở dưới. (`pa_in_sua_tay` vẫn giữ ý nghĩa: chặn cả luật sản lượng.)
      // ⚠⚠ NGOẠI LỆ LOGO / ÉP (`utils/hskt.js PAIN_THEO_ERP`): ERP gửi Pain 4 / 5 khác hiện tại, hoặc gửi 1–3 cho hồ sơ
      //   đang 4 / 5 ⇒ đổi theo ERP (phiên bản mới). Không thành vòng lặp như trên vì luật sản lượng không đụng 4 / 5;
      //   ra khỏi 4 / 5 thì post-pass sản lượng quyết tiếp Bàn / Máy. Pain 0 (chưa xác định) không kéo hồ sơ ra.
      const painErp = Number(pain);
      if (act[0].pa_in_sua_tay !== true && pain != null && isValidPain(painErp) && painErp !== Number(curPain)
          && (laPainTheoErp(painErp) || laPainTheoErp(curPain)) && !(daDoiPain && daDoiPain.has(hsktId))) {
        hsktId = await taoPhienBanPain(client, {
          hsktId, phienBan, curPain, pain: painErp, pinId, actorId,
          chiTiet: `Đổi phương án in ${curPain ?? '—'}→${painErp} (ERP gửi Pain ${painErp} — Logo / Ép theo ERP)`,
        });
        if (daDoiPain) daDoiPain.add(hsktId);
      }
      // Số nhóm gom set + đợt ready THEO LẦN ĐỒNG BỘ MỚI NHẤT (phần in có thể sang đợt ready khác
      // với số nhóm khác) — giữ bản active khớp ERP để trang Hồ sơ kỹ thuật hiển thị đúng.
      await client.query(
        `UPDATE ho_so_ky_thuat SET inset = COALESCE($2, inset), ma_don_ready = COALESCE($3, ma_don_ready),
           updated_date = now() WHERE id = $1`,
        [hsktId, inset ?? null, maDonReady || null]
      );
    }
    await client.query(
      `INSERT INTO hskt_phan_in (hskt_id, phan_in_id, created_by) VALUES ($1,$2,$3) ON CONFLICT (hskt_id, phan_in_id) DO UPDATE SET dang_hoat_dong=true`,
      [hsktId, pinId, actorId]
    );
    // Đã có HSKT thật (có barcode) → vô hiệu hóa bản tạm không-barcode của phần in này (nếu có),
    // để `activeHsktOfPhanIn`/candidate không bắt nhầm bản tạm.
    await client.query(
      `UPDATE ho_so_ky_thuat SET dang_hoat_dong=false, updated_date=now()
        WHERE barcode_hskt IS NULL AND dang_hoat_dong
          AND id IN (SELECT hskt_id FROM hskt_phan_in WHERE phan_in_id = $1)`,
      [pinId]
    );
    return hsktId;
  });
}

// Đợt vải đủ điều kiện auto gom set từ ERP: chưa release, còn READY, chưa thuộc set mở.
// Lọc theo CHÍNH các đợt vải của nhóm Inset (không lấy theo phần in — phần in có thể còn đợt
// vải của đợt ready khác, không thuộc nhóm gom set này).
async function eligibleDotVaiByIds(dotVaiIds) {
  const { rows } = await query(
    `SELECT dv.id, dv.phan_in_id FROM dot_vai_ve dv WHERE dv.id = ANY($1::uuid[]) AND dv.trang_thai NOT IN ('DA_GOP','DA_HUY') AND dv.tg_chuyen_ready IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id=lsd.lenh_san_xuat_id WHERE lsd.dot_vai_ve_id=dv.id AND ls.trang_thai<>'HUY') AND NOT EXISTS (SELECT 1 FROM gom_set_dot_vai gsd JOIN gom_set gs ON gs.id=gsd.gom_set_id WHERE gsd.dot_vai_ve_id=dv.id AND gs.trang_thai='MO')`,
    [dotVaiIds]
  );
  return rows;
}

// Set gom ERP đã tạo cho barcode HSKT này chưa (idempotent) — nhận diện qua ghi_chu.
async function openSetByGhiChu(ghiChu) {
  const { rows } = await query(`SELECT id FROM gom_set WHERE ghi_chu=$1 AND trang_thai='MO' LIMIT 1`, [ghiChu]);
  return rows[0] ? rows[0].id : null;
}

module.exports = {
  createSyncLog, finishSyncLog, listSyncHistory, insertRawBatch, saveSyncRaw, getSyncRaw,
  upsertKhachHang, upsertDonHang, upsertMaHang, upsertPhanIn, setPhanInDryMin, capNhatPhanInPhu, getLoaiDotVaiId, upsertDotVai,
  datCaHaiTheoTinhChat, findPhanInIdByMaPhan, promotePhanInToReady,
  anhChupPhanInTheoMa, dotVaiDaCo, ganLaiPhanIn,
  ganLuongSx, readyCheckpointIds, simulateReadyDone, isPhanInReleased, canLamLaiReady, flagLamLaiReady,
  chiHuyQcReady, reopenReadyForPhanIn, setDotVaiKtCanKiemTra,
  upsertHsktForPin, eligibleDotVaiByIds, openSetByGhiChu,
  applyPainTheoSanLuong, NGUONG_VAI_IN_MAY, LOAI_LUON_IN_BAN, hsktCoBoSung, hsktBoSungSaiPain, hsktLogoSaiPain, moLaiPhanInCoDotMoi,
};

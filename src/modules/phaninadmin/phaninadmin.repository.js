const { query } = require('../../config/db');
const { mauTim } = require('../../utils/timKiem');
const { dotStageCase, STAGE_LABEL } = require('../../utils/stage');
const { dotGdSql, thuTuLenhDotSql } = require('../../utils/luongSanXuat');
const { chuanHoaDsMa } = require('../../utils/maPhanIn');

// ─────────────────────────────────────────────────────────────────────────────
// QUẢN TRỊ PHẦN IN — tra cứu 1 phần in rồi xem/sửa MỌI thứ của nó.
//
// ⚠⚠ GIAI ĐOẠN KHÔNG PHẢI MỘT CỘT — nó được SUY từ trạng thái runtime (lệnh/phiếu/tem/
//   `ket_qua_checkpoint`), xem CLAUDE.md §7 + DATABASE.md §11.5. Vì vậy trang này KHÔNG "ghi trạm"
//   mà DỰNG LẠI đúng trạng thái runtime tương ứng (hủy lệnh / hạ duyệt / hủy xác nhận READY…),
//   bằng cách gọi lại CHÍNH các service đang chạy ngoài giao diện. Đừng thêm cột `giai_doan`.
//
// ⚠ Đọc giai đoạn ở đây dùng CHUNG `utils/stage.js` với dashboard + màn Đơn hàng ⇒ không đẻ ra
//   con số thứ ba đá nhau.
// ─────────────────────────────────────────────────────────────────────────────

// Tra cứu nhanh: code phần · mã vạch phần in (TDTHĐH) · mã/barcode đợt vải · mã hàng · khách.
async function traCuu(search, limit = 30) {
  const sql = `
    SELECT pin.id, pin.ma_phan, pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.dang_hoat_dong,
           kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang,
           (SELECT count(*) FROM dot_vai_ve dv WHERE dv.phan_in_id = pin.id) AS so_dot_vai
    FROM phan_in pin
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE ($1 = '' OR pin.ma_phan ~* $1 OR pin.barcode ~* $1 OR mh.ma_hang ~* $1
           OR kh.ten_khach_hang ~* $1 OR dh.ma_don_hang ~* $1
           OR EXISTS (SELECT 1 FROM dot_vai_ve dv WHERE dv.phan_in_id = pin.id
                        AND (dv.ma_dot_vai ~* $1 OR dv.barcode ~* $1)))
    ORDER BY pin.dang_hoat_dong DESC, pin.ma_phan
    LIMIT $2`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [mauTim(search), limit]);
  return rows;
}

// Thông tin gốc của phần in + hồ sơ kỹ thuật đang hoạt động.
async function getPhanIn(phanInId) {
  const sql = `
    SELECT pin.*, mh.ma_hang, mh.ten_ma_hang, dh.ma_don_hang, dh.so_po, kh.ten_khach_hang,
           hs.id AS hskt_id, hs.barcode_hskt, hs.barcode_hskt_goc, hs.phuong_an_in, hs.pa_in_sua_tay
    FROM phan_in pin
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    LEFT JOIN LATERAL (
      SELECT h.id, h.barcode_hskt, h.barcode_hskt_goc, h.phuong_an_in, h.pa_in_sua_tay
        FROM hskt_phan_in hp JOIN ho_so_ky_thuat h ON h.id = hp.hskt_id
       WHERE hp.phan_in_id = pin.id AND hp.dang_hoat_dong AND h.dang_hoat_dong
       ORDER BY h.phien_ban DESC LIMIT 1) hs ON true
    WHERE pin.id = $1`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [phanInId]);
  return rows[0] || null;
}

// Các mục READY của phần in (Khuôn/Film/Mực + QC) — trạng thái + người + giờ.
// ⚠⚠ PHẢI lọc `cp.dang_hoat_dong` (fix khi kiểm thực): trạm READY còn 3 checkpoint ĐÃ VÔ HIỆU HÓA
//   trong DB — `HSKT` + `XAC_NHAN_KT` (gỡ ở mig 014–016/040) và `TEST_UP` — nên không lọc thì màn
//   hiện **7 mục** thay vì 4, người dùng tưởng phần in còn thiếu 3 mục chưa xác nhận.
//   Dùng cờ `dang_hoat_dong` chứ KHÔNG liệt kê mã cứng: workflow là cấu hình động, thêm/bớt checklist
//   ở màn Hệ thống thì trang này tự theo.
async function getReady(phanInId) {
  const sql = `
    SELECT cp.ma_checkpoint, cp.ten_checkpoint, k.trang_thai, k.gia_tri_text, k.tg_xac_nhan,
           nd.ho_ten AS nguoi
    FROM checkpoint cp
    JOIN tram t ON t.id = cp.tram_id
    JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh
    LEFT JOIN ket_qua_checkpoint k ON k.checkpoint_id = cp.id AND k.phan_in_id = $1
    LEFT JOIN nguoi_dung nd ON nd.id = k.nguoi_xac_nhan_id
    WHERE t.ma_tram = 'READY' AND cp.dang_hoat_dong
    ORDER BY cp.thu_tu`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [phanInId]);
  return rows;
}

// Mọi đợt vải của phần in + GIAI ĐOẠN hiện tại + lệnh/phiếu/tem đang gắn.
// ⚠ Dùng CHUNG `dotStageCase` với dashboard/màn Đơn hàng để không đẻ ra con số thứ ba đá nhau.
// ⚠⚠ CỐ Ý KHÔNG dùng `dotSource()`: hàm đó lọc bỏ đợt `DA_GOP`/`DA_HUY` và đợt chưa vào READY —
//   đúng cho dashboard, nhưng trang QUẢN TRỊ phải thấy **mọi** đợt thì mới gỡ rối được (đợt vừa hủy
//   nhầm, đợt kẹt chưa vào READY…). Nguồn dưới đây giữ đủ 3 cột `dotStageCase` cần
//   (`phan_in_id`/`lenh_id`/`lenh_tt`) nên biểu thức giai đoạn vẫn y hệt.
const NGUON_DOT = `
  SELECT d.*, l.lenh_id, l.lenh_tt FROM dot_vai_ve d
  LEFT JOIN LATERAL (
    SELECT ls.id AS lenh_id, ls.trang_thai AS lenh_tt
      FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
     WHERE lsd.dot_vai_ve_id = d.id AND ls.trang_thai <> 'HUY'
     ORDER BY ${thuTuLenhDotSql('ls', 'd.phan_in_id')} LIMIT 1) l ON true`; // mig 126: gương `utils/stage.js dotSource`

async function getDotVaiList(phanInId) {
  const sql = `
    SELECT d.*, ${dotStageCase('d')} AS giai_doan, ${dotGdSql('d')} AS gd_dot,
           (SELECT to_jsonb(zc)->>'cong_doan_dot' FROM dot_vai_ve zc WHERE zc.id = d.id) AS cong_doan_dot_dat,
           ldv.ten_loai AS loai_dot_vai, ldv.ma_loai AS ma_loai_dot_vai,
           ls.id AS lenh_id, ls.ma_lenh_san_xuat, ls.trang_thai AS lenh_trang_thai,
           ls.ngay_ke_hoach, ls.tg_bd_kh, ls.tg_kt_kh,
           cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
           lsd.so_luong AS sl_release_dot,
           (SELECT count(*) FROM phieu_san_xuat ps WHERE ps.lenh_san_xuat_id = ls.id AND ps.trang_thai <> 'HUY') AS so_phieu,
           (SELECT count(*) FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id = ps.id
             WHERE ps.lenh_san_xuat_id = ls.id AND t.trang_thai <> 'HUY') AS so_tem,
           (SELECT count(*) FROM lenh_sx_dot_vai l2 WHERE l2.lenh_san_xuat_id = ls.id) AS so_dot_trong_lenh,
           (SELECT count(DISTINCT d2.phan_in_id) FROM lenh_sx_dot_vai l2
              JOIN dot_vai_ve d2 ON d2.id = l2.dot_vai_ve_id WHERE l2.lenh_san_xuat_id = ls.id) AS so_phan_in_trong_lenh,
           (SELECT gs.ma_set FROM gom_set_dot_vai gsd JOIN gom_set gs ON gs.id = gsd.gom_set_id
             WHERE gsd.dot_vai_ve_id = d.id AND gs.trang_thai = 'MO' LIMIT 1) AS ma_set,
           (SELECT tr.ma_tram FROM ton_tram tt JOIN tram tr ON tr.id = tt.tram_id
             WHERE tt.dot_vai_ve_id = d.id LIMIT 1) AS ton_tram
    FROM (${NGUON_DOT}) d
    LEFT JOIN loai_dot_vai ldv ON ldv.id = d.loai_dot_vai_id
    LEFT JOIN lenh_san_xuat ls ON ls.id = d.lenh_id
    LEFT JOIN lenh_sx_dot_vai lsd ON lsd.dot_vai_ve_id = d.id AND lsd.lenh_san_xuat_id = ls.id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
    LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
    WHERE d.phan_in_id = $1
    ORDER BY d.created_date`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [phanInId]);
  return rows.map((r) => ({ ...r, giai_doan_ten: STAGE_LABEL[r.giai_doan] || r.giai_doan }));
}

// ─── SỬA TRƯỜNG (whitelist cứng — KHÔNG nhận tên cột từ client) ──────────────
// ⚠ Cố ý KHÔNG cho sửa: `ma_phan` (khóa nghiệp vụ, mọi nơi tra theo mã này), `ma_hang_id`,
//   `dang_hoat_dong` (đã có tab Hủy/Mở phần in), `trang_thai` đợt vải (đã có tab Hủy/Mở đợt vải)
//   — tránh biến trang này thành đường vòng lách các guard đã cân nhắc kỹ.
const COT_PHAN_IN = {
  mau_vai: 'text', kich_vai: 'text', kich_phim: 'text', tinh_chat_in: 'text',
  do_in: 'text', mau_in: 'text', ghi_chu: 'text', barcode: 'text',
  // ⚠ `ddh_sub_id` chuyển từ đợt vải sang phần in (mig 088) — ứng 1:1 với phần in, và bằng 3 số cuối
  //   của `barcode` (BarcodePTHDH). Sửa lệch nhau là ERP không đối soát được lượt in tem.
  ddh_sub_id: 'text',
  so_luong_don_hang: 'int', thoi_gian_cho_kho_phut: 'int',
  // ⚠ `la_in_kieng` BỎ khỏi danh sách (mig 126): cờ này nay đi theo `luong_sx` — đổi luồng qua khối "Luồng sản xuất"
  //   (`phaninadmin.service datLuongSx`) để còn kiểm lệnh ép ủi đã lập + ghi vết.
};
const COT_DOT_VAI = {
  ma_dot_vai: 'text', barcode: 'text', nha_gia_cong: 'text', ghi_chu: 'text',
  du_an: 'text',
  so_luong_vai_ve: 'int', so_luong_thieu: 'int', so_luong_hu: 'int', inset: 'int',
  ngay_vai_ve: 'date', han_giao_hang: 'date',
  can_lam_lai_ready: 'bool', kt_can_kiem_tra: 'bool',
  loai_dot_vai_id: 'uuid',
  // Mig 139 — công đoạn của đợt (IN · EP_UI · CA_HAI · '' = theo loại đợt). Service kiểm luồng + chặn bỏ công đoạn đang dùng
  //   và GỠ khóa khi giá trị không đổi (chưa chạy mig thì không bao giờ tới đây).
  cong_doan_dot: 'text',
};

// Công đoạn đang DÙNG của 1 đợt (mig 139 — chặn bỏ công đoạn khi sửa `cong_doan_dot` / loại đợt): lệnh sống có SL của đợt
//   + kế hoạch tạm đang chờ, theo công đoạn ('IN' | 'EP_UI').
async function congDoanDangDungCuaDot(dotVaiId) {
  const { rows } = await query(
    `SELECT CASE WHEN ls.giai_doan = 'EP_UI' THEN 'EP_UI' ELSE 'IN' END AS gd, ls.ma_lenh_san_xuat AS ma
       FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id
      WHERE lsd.dot_vai_ve_id = $1 AND ls.trang_thai <> 'HUY' AND COALESCE(lsd.so_luong, 0) > 0
     UNION ALL
     SELECT COALESCE(to_jsonb(k)->>'giai_doan', 'IN'), 'kế hoạch tạm'
       FROM ke_hoach_tam k WHERE k.dot_vai_ve_id = $1 AND k.trang_thai = 'CHO'`.replace(/\s+/g, ' '),
    [dotVaiId]);
  return rows;
}

function dungCauUpdate(bang, whitelist, id, patch, actorId) {
  const set = []; const val = []; const cu = {};
  for (const [k, kieu] of Object.entries(whitelist)) {
    if (!(k in patch)) continue;
    let v = patch[k];
    if (v === '' || v === undefined) v = null;
    if (v !== null && kieu === 'int') { v = Number(v); if (!Number.isFinite(v)) continue; }
    if (v !== null && kieu === 'bool') v = !!v;
    // Mã vạch TDTHĐH sửa tay CÓ THỂ LÀ DANH SÁCH (gõ `a, b` cho dễ đọc) ⇒ chuẩn hóa về đúng dạng
    // đang lưu (bỏ khoảng trắng, khử trùng, ngăn bằng dấu phẩy) — cùng luật với đường ERP sync.
    if (v !== null && bang === 'phan_in' && k === 'barcode') v = chuanHoaDsMa(v);
    val.push(v);
    set.push(`${k} = $${val.length}${kieu === 'date' ? '::date' : kieu === 'uuid' ? '::uuid' : ''}`);
    cu[k] = true;
  }
  if (!set.length) return null;
  val.push(actorId); const pActor = val.length;
  val.push(id); const pId = val.length;
  return {
    sql: `UPDATE ${bang} SET ${set.join(', ')}, updated_by = $${pActor}, updated_date = CURRENT_TIMESTAMP WHERE id = $${pId} RETURNING *`,
    val,
    cols: Object.keys(cu),
  };
}

async function updatePhanIn(id, patch, actorId) {
  const q = dungCauUpdate('phan_in', COT_PHAN_IN, id, patch, actorId);
  if (!q) return null;
  const { rows } = await query(q.sql, q.val);
  return rows[0] ? { row: rows[0], cols: q.cols } : null;
}

async function updateDotVai(id, patch, actorId) {
  const q = dungCauUpdate('dot_vai_ve', COT_DOT_VAI, id, patch, actorId);
  if (!q) return null;
  const { rows } = await query(q.sql, q.val);
  return rows[0] ? { row: rows[0], cols: q.cols } : null;
}

async function getDotVaiRaw(id) {
  const { rows } = await query('SELECT * FROM dot_vai_ve WHERE id = $1', [id]);
  return rows[0] || null;
}

// MỨC TỐI THIỂU của `so_luong_vai_ve` khi sửa ở Quản trị phần in — từng LỆNH SỐNG chứa đợt (25/11/2026):
//   · `da_release` = SL release của CHÍNH đợt trong lệnh (`lenh_sx_dot_vai.so_luong`) — hạ vải dưới số này là release vượt
//     sức chứa (luật `utils/btpKhacKh` — chia số đầu BTP ở service);
//   · `da_in` = tem của lệnh CHỈ khi lệnh có đúng 1 đợt (tem sản xuất không lưu đợt ⇒ lệnh gộp nhiều đợt không chia được).
//   ⚠ Bản cũ cộng MỌI tem của lệnh cho đợt ⇒ lệnh gộp 3 đợt (ca LSX12885: 1740 + 1740 + 1722, đã in 3462) chặn hạ đợt bổ sung
//     3500 xuống dưới 3462 dù đợt đó chỉ release 1722. "Đã in" của lệnh gộp đã được giữ ở mức LỆNH (release ≥ đã in —
//     `manualentry.updateReleaseTx` / `planning` BELOW_PRINTED) nên chặn theo release của đợt là đủ.
async function mucToiThieuDotVai(dotVaiId) {
  const sql = `
    SELECT ls.ma_lenh_san_xuat, ls.giai_doan, COALESCE(lsd.so_luong, 0)::int AS da_release,
           (SELECT count(*) FROM lenh_sx_dot_vai x WHERE x.lenh_san_xuat_id = ls.id)::int AS so_dot,
           (SELECT COALESCE(SUM(t.so_luong), 0) FROM phieu_san_xuat ps JOIN tem t ON t.phieu_san_xuat_id = ps.id
             WHERE ps.lenh_san_xuat_id = ls.id AND ps.trang_thai <> 'HUY' AND t.trang_thai <> 'HUY')::int AS da_in_lenh
      FROM lenh_sx_dot_vai lsd JOIN lenh_san_xuat ls ON ls.id = lsd.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
     WHERE lsd.dot_vai_ve_id = $1`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), [dotVaiId]);
  return rows.map((r) => ({ ...r, da_in: r.so_dot === 1 ? r.da_in_lenh : 0 }));
}

// `client` (tùy chọn) = ghi trong transaction của bên gọi.
async function ghiAudit(tenBang, id, hanhDong, cu, moi, actorId, client = null) {
  await (client || { query }).query(
    `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, CURRENT_TIMESTAMP, $6)`,
    [tenBang, String(id), hanhDong, JSON.stringify(cu || {}), JSON.stringify(moi || {}), actorId]
  );
}

// ─── LUỒNG SẢN XUẤT · BỎ 1 CÔNG ĐOẠN (11/11/2026) — dữ liệu cho `phaninadmin.service datLuongSx / boCongDoan` ──────
// Lệnh sống của phần in + công đoạn + số đo để quyết định: có phiếu (KỂ CẢ phiếu HUY — đúng điều kiện của
//   `planning.rollbackLenh`), số tem sống, số tem công đoạn đầu (kể cả tem đã hủy — để mở lại không kẹt), số phần in
//   của lệnh (lệnh gom set cũ nhiều phần in thì không đổi công đoạn được — đổi là kéo cả phần in khác).
async function lenhTheoCongDoan(phanInId, client = null) {
  const { gdSql } = require('../../utils/luongSanXuat');
  const { rows } = await (client || { query }).query(
    `SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ${gdSql('ls')} AS gd, ls.la_cong_doan_dau, cs.ma_chuyen,
            EXISTS (SELECT 1 FROM phieu_san_xuat px WHERE px.lenh_san_xuat_id = ls.id) AS co_phieu,
            (SELECT count(*) FROM phieu_san_xuat p2 JOIN tem t2 ON t2.phieu_san_xuat_id = p2.id
              WHERE p2.lenh_san_xuat_id = ls.id AND t2.trang_thai <> 'HUY')::int AS so_tem,
            (SELECT count(*) FROM phieu_san_xuat p3 JOIN tem t3 ON t3.phieu_san_xuat_id = p3.id
              WHERE p3.lenh_san_xuat_id = ls.id AND t3.cong_doan_dau AND t3.trang_thai <> 'HUY')::int AS so_tem_dau,
            (SELECT count(DISTINCT d2.phan_in_id) FROM lenh_sx_dot_vai l2 JOIN dot_vai_ve d2 ON d2.id = l2.dot_vai_ve_id
              WHERE l2.lenh_san_xuat_id = ls.id)::int AS so_phan_in
       FROM lenh_san_xuat ls LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
      WHERE ls.trang_thai <> 'HUY'
        AND ls.id IN (SELECT lsd.lenh_san_xuat_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                       WHERE dv.phan_in_id = $1)
      ORDER BY ls.created_date`.replace(/\s+/g, ' ').trim(),
    [phanInId]
  );
  return rows;
}

// Kế hoạch tạm của các đợt của phần in + công đoạn (`khtGdSql` — chạy cả khi chưa có cột mig 128).
async function keHoachTamTheoCongDoan(phanInId) {
  const { khtGdSql } = require('../../utils/luongSanXuat');
  const { rows } = await query(
    `SELECT kt.id, kt.dot_vai_ve_id, dv.ma_dot_vai, kt.so_luong, cs.ma_chuyen, ${khtGdSql('kt')} AS gd
       FROM ke_hoach_tam kt JOIN dot_vai_ve dv ON dv.id = kt.dot_vai_ve_id
       LEFT JOIN chuyen_san_xuat cs ON cs.id = kt.chuyen_id
      WHERE kt.phan_in_id = $1 ORDER BY dv.created_date`.replace(/\s+/g, ' ').trim(),
    [phanInId]
  );
  return rows;
}

// Phần in KHÁC dùng chung HSKT đang hoạt động (đổi phương án in hồ sơ là đổi cho cả các phần in này).
async function phanInCungHskt(hsktId, phanInId) {
  const { rows } = await query(
    `SELECT pin.id, pin.ma_phan, pin.luong_sx FROM hskt_phan_in hp JOIN phan_in pin ON pin.id = hp.phan_in_id
      WHERE hp.hskt_id = $1 AND hp.dang_hoat_dong AND pin.dang_hoat_dong AND pin.id <> $2 ORDER BY pin.ma_phan`
      .replace(/\s+/g, ' ').trim(),
    [hsktId, phanInId]
  );
  return rows;
}

// Đặt luồng sản xuất của phần in (đánh dấu sửa tay — phân loại Tính chất in không ghi đè). `la_in_kieng` là gương.
async function datLuongPhanInTx(client, phanInId, luong, epTruoc, actorId) {
  const { laKiengSql } = require('../../utils/luongSanXuat');
  await client.query(
    `UPDATE phan_in SET luong_sx = $2::varchar, ep_truoc = $3, la_in_kieng = ${laKiengSql('$2::varchar')}, luong_sx_sua_tay = true,
            luong_sx_tg = CURRENT_TIMESTAMP, luong_sx_boi = $4, updated_by = $4, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1`.replace(/\s+/g, ' ').trim(),
    [phanInId, luong, !!epTruoc, actorId]
  );
}

// Đặt công đoạn của lệnh: `laDau` ⇒ `la_cong_doan_dau`; `gd` (tùy chọn) ⇒ đổi luôn `giai_doan` ('IN' | 'EP_UI').
async function datCongDoanLenhTx(client, lenhIds, { laDau, gd } = {}, actorId) {
  if (!lenhIds.length) return 0;
  const { rowCount } = await client.query(
    `UPDATE lenh_san_xuat SET la_cong_doan_dau = $2, giai_doan = COALESCE($3::varchar, giai_doan),
            updated_by = $4, updated_date = CURRENT_TIMESTAMP
      WHERE id = ANY($1::uuid[])`.replace(/\s+/g, ' ').trim(),
    [lenhIds, !!laDau, gd || null, actorId]
  );
  return rowCount;
}

// Đổi công đoạn kế hoạch tạm `tu` → `den` ('IN' | 'EP_UI') — chỉ gọi khi đã có cột (mig 128). Bỏ công đoạn In: phần ép
//   thành công đoạn duy nhất ('EP_UI' → 'IN'); Thêm công đoạn In cho phần in Logo: kế hoạch tạm Logo thành phần ép.
async function doiKeHoachTamGdTx(client, ids, tu, den) {
  if (!ids.length) return 0;
  const { rowCount } = await client.query(
    'UPDATE ke_hoach_tam SET giai_doan = $3 WHERE id = ANY($1::uuid[]) AND giai_doan = $2', [ids, tu, den]);
  return rowCount;
}
const doiKeHoachTamSangInTx = (client, ids) => doiKeHoachTamGdTx(client, ids, 'EP_UI', 'IN');

// Chỉ đổi `giai_doan` của lệnh (giữ `la_cong_doan_dau` — bên gọi đánh lại sau bằng `danhLaiCongDoanDauTx`).
async function doiGdLenhTx(client, lenhIds, gd, actorId) {
  if (!lenhIds.length) return 0;
  const { rowCount } = await client.query(
    `UPDATE lenh_san_xuat SET giai_doan = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = ANY($1::uuid[])`,
    [lenhIds, gd, actorId]);
  return rowCount;
}

// Đợt sống của phần in cho "Thêm công đoạn": loại đợt, SL, lệnh sống (mã) + kế hoạch tạm đang có. Phần in đang 1 công đoạn
//   ⇒ mọi lệnh / kế hoạch tạm là của công đoạn hiện có. Ready + số đầu BTP bên gọi đọc qua `planning.getDotVaiForCompose`.
async function dotChoThemCongDoan(phanInId) {
  const { rows } = await query(
    `SELECT dv.id::text AS id, dv.ma_dot_vai, ldv.ma_loai, ldv.ten_loai, COALESCE(dv.so_luong_vai_ve,0)::int AS so_luong,
            to_jsonb(dv)->>'cong_doan_dot' AS cong_doan_dot,
            (SELECT string_agg(DISTINCT ls.ma_lenh_san_xuat, ', ') FROM lenh_sx_dot_vai x JOIN lenh_san_xuat ls ON ls.id = x.lenh_san_xuat_id
              WHERE x.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY' AND COALESCE(x.so_luong,0) > 0) AS ma_lenh,
            EXISTS (SELECT 1 FROM ke_hoach_tam k WHERE k.dot_vai_ve_id = dv.id) AS co_kht
       FROM dot_vai_ve dv LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
      WHERE dv.phan_in_id = $1 AND dv.trang_thai NOT IN ('DA_HUY','DA_GOP')
      ORDER BY dv.created_date, dv.ma_dot_vai`.replace(/\s+/g, ' ').trim(),
    [phanInId]
  );
  return rows;
}

// Lệnh ÉP đã đổi sang công đoạn duy nhất ở lần BỎ CÔNG ĐOẠN IN gần nhất mà còn sống (audit `BO_CONG_DOAN.lenh_doi_gd`) —
//   thêm lại 2 công đoạn bằng "Đổi luồng" sẽ coi chúng là lệnh IN ⇒ bên gọi chặn.
async function lenhEpDaDoiConSong(phanInId) {
  const { rows } = await query(
    `SELECT ls.ma_lenh_san_xuat FROM lenh_san_xuat ls
      WHERE ls.trang_thai <> 'HUY'
        AND ls.id IN (SELECT (x.v)::uuid FROM (
              SELECT jsonb_array_elements_text(a.gia_tri_moi->'lenh_doi_gd') AS v FROM audit_log a
               WHERE a.ten_bang = 'phan_in' AND a.id_ban_ghi = $1 AND a.hanh_dong = 'BO_CONG_DOAN'
                 AND a.gia_tri_moi->>'bo' = 'IN') x)
      ORDER BY ls.ma_lenh_san_xuat`.replace(/\s+/g, ' ').trim(),
    [String(phanInId)]
  );
  return rows.map((r) => r.ma_lenh_san_xuat);
}

// NHẢ TEM CÔNG ĐOẠN ĐẦU của các lệnh (lệnh không còn là công đoạn đầu — bỏ công đoạn kia / đổi thứ tự): tem
//   `cong_doan_dau` ⇒ false; tem đã khô đang "Chờ công đoạn sau" (`CHO_CD_SAU`) ⇒ `DA_KHO` = vào KCS như tem thường
//   (`quality.repository conKcsSql` hết trả 0). Tem đang in / đang phơi khô xong tự thành `DA_KHO` (`TT_SAU_KHO`).
//   Tem đã hủy cũng gỡ cờ (mở lại tem không kẹt ở CHO_CD_SAU). Trả các tem SỐNG đã nhả.
async function nhaTemCongDoanDauTx(client, lenhIds, actorId) {
  if (!lenhIds.length) return [];
  const { rows } = await client.query(
    `UPDATE tem t SET cong_doan_dau = false,
            trang_thai = CASE WHEN t.trang_thai = 'CHO_CD_SAU' THEN 'DA_KHO' ELSE t.trang_thai END,
            updated_by = $2, updated_date = CURRENT_TIMESTAMP
       FROM phieu_san_xuat ps
      WHERE ps.id = t.phieu_san_xuat_id AND ps.lenh_san_xuat_id = ANY($1::uuid[]) AND t.cong_doan_dau AND NOT COALESCE(t.btp_truoc, false)
      RETURNING t.id, t.ma_tem, t.trang_thai`.replace(/\s+/g, ' ').trim(),
    [lenhIds, actorId]
  );
  return rows.filter((r) => r.trang_thai !== 'HUY');
}

// ─── TOÀN CẢNH LỆNH / PHIẾU / TEM / XÁC NHẬN của 1 phần in (19/10/2026) ──────────────────────────────────
// Nguồn cho (1) khối "Lệnh · tem · xác nhận" của trang, (2) nút Hủy lẻ từng bản ghi (kiểm "có thuộc phần in này
// không" trước khi gọi service hủy), (3) bộ máy "Lùi về trạm" (`phaninadmin.service.dungBuocLui`).
// Mọi lệnh ≠ HUY có đợt của phần in. Lượt KCS / Sửa / OQC đã hủy xác nhận bị loại (`notCancelledQc` — CHUNG luật màn QC).
// Tem: tem sống + tem in đã hủy MỞ LẠI ĐƯỢC (luật `production.repository.MO_LAI_DUOC_SQL`).
async function toanCanh(phanInId) {
  const { notCancelledQc } = require('../quality/quality.repository');
  const { SU_KIEN_CUOI_LATERAL, MO_LAI_DUOC_SQL } = require('../production/production.repository');
  const { thoInPhieuSql } = require('../../utils/thoIn');
  const { coCotThoInKh } = require('../../utils/thoInKeHoach');
  const { khtGdSql, gdSql } = require('../../utils/luongSanXuat');
  const q1 = (sql, p) => query(sql.replace(/\s+/g, ' ').trim(), p).then((r) => r.rows);
  // KẾ HOẠCH (26/10/2026 — sửa kế hoạch ở Quản trị phần in): giờ BĐ/KT + thợ in KH của lệnh; kế hoạch tạm của các đợt.
  const coTho = await coCotThoInKh();
  const keHoachTam = await q1(`
    SELECT kt.id, kt.dot_vai_ve_id, dv.ma_dot_vai, kt.chuyen_id, cs.ma_chuyen, cs.ten_chuyen, kt.ngay_ke_hoach,
           kt.tg_bd_kh, kt.tg_kt_kh, kt.so_luong, ${coTho ? 'kt.tho_in_kh' : 'NULL::text AS tho_in_kh'},
           COALESCE(dv.so_luong_vai_ve, 0)::int AS so_luong_vai_ve, ${khtGdSql('kt')} AS giai_doan
      FROM ke_hoach_tam kt
      JOIN dot_vai_ve dv ON dv.id = kt.dot_vai_ve_id
      LEFT JOIN chuyen_san_xuat cs ON cs.id = kt.chuyen_id
     WHERE kt.phan_in_id = $1
     ORDER BY dv.created_date, ${khtGdSql('kt')}`, [phanInId]);
  const lenh = await q1(`
    SELECT ls.id, ls.ma_lenh_san_xuat, ls.trang_thai, ls.so_luong_release, ls.ngay_ke_hoach, ls.created_date,
           ls.chuyen_id, ls.tg_bd_kh, ls.tg_kt_kh, ${coTho ? 'ls.tho_in_kh' : 'NULL::text AS tho_in_kh'},
           ${gdSql('ls')} AS giai_doan,
           EXISTS (SELECT 1 FROM phieu_san_xuat px WHERE px.lenh_san_xuat_id = ls.id) AS co_phieu,
           cs.ma_chuyen, cs.ten_chuyen, lc.ma_loai AS ma_loai_chuyen,
           (SELECT count(DISTINCT d2.phan_in_id) FROM lenh_sx_dot_vai l2 JOIN dot_vai_ve d2 ON d2.id = l2.dot_vai_ve_id
             WHERE l2.lenh_san_xuat_id = ls.id)::int AS so_phan_in,
           (SELECT string_agg(DISTINCT p2.ma_phan, ', ') FROM lenh_sx_dot_vai l3 JOIN dot_vai_ve d3 ON d3.id = l3.dot_vai_ve_id
              JOIN phan_in p2 ON p2.id = d3.phan_in_id WHERE l3.lenh_san_xuat_id = ls.id AND d3.phan_in_id <> $1) AS phan_in_khac,
           EXISTS (SELECT 1 FROM ket_qua_checkpoint k JOIN checkpoint c ON c.id = k.checkpoint_id
                    WHERE k.lenh_san_xuat_id = ls.id AND c.ma_checkpoint = 'TEST_QA' AND k.trang_thai = 'DAT') AS test_dat
      FROM lenh_san_xuat ls
      LEFT JOIN chuyen_san_xuat cs ON cs.id = ls.chuyen_id
      LEFT JOIN loai_chuyen lc ON lc.id = cs.loai_chuyen_id
     WHERE ls.trang_thai <> 'HUY'
       AND ls.id IN (SELECT lsd.lenh_san_xuat_id FROM lenh_sx_dot_vai lsd JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
                      WHERE dv.phan_in_id = $1)
     ORDER BY ls.created_date`, [phanInId]);
  const lenhIds = lenh.map((l) => l.id);
  if (!lenhIds.length) return { lenh: [], phieu: [], tem: [], kcs: [], sua: [], oqc: [], pll: [], giao: [], test: [], ke_hoach_tam: keHoachTam };

  const coPll = (await q1("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='phan_loai_loi'")).length > 0;
  const [phieu, tem, test] = await Promise.all([
    q1(`SELECT ps.id, ps.lenh_san_xuat_id, ps.ma_phieu_san_xuat, ps.trang_thai, ps.tg_bd, ps.tg_kt, ps.chuyen_truong,
               ps.ca_truong_id, ct.ho_ten AS ca_truong, ps.to_in_id, ti.ma_to, cs.ma_chuyen, ${thoInPhieuSql('ps.id')} AS tho_in
          FROM phieu_san_xuat ps
          LEFT JOIN nguoi_dung ct ON ct.id = ps.ca_truong_id
          LEFT JOIN to_in ti ON ti.id = ps.to_in_id
          LEFT JOIN chuyen_san_xuat cs ON cs.id = ps.chuyen_id
         WHERE ps.lenh_san_xuat_id = ANY($1::uuid[]) AND ps.trang_thai <> 'HUY'
         ORDER BY ps.created_date`, [lenhIds]),
    q1(`SELECT t.id, t.phieu_san_xuat_id, ps.lenh_san_xuat_id, t.ma_tem, t.so_luong, t.trang_thai, t.tem_goc_id, t.created_date,
               t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.sl_da_giao,
               (to_jsonb(t)->>'da_tich_giao')::boolean AS da_tich_giao, (to_jsonb(t)->>'ma_lo') AS ma_lo,
               COALESCE(${MO_LAI_DUOC_SQL}, false) AS mo_lai_duoc
          FROM tem t
          JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
          JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
          ${SU_KIEN_CUOI_LATERAL}
         WHERE ps.lenh_san_xuat_id = ANY($1::uuid[]) AND (t.trang_thai <> 'HUY' OR COALESCE(${MO_LAI_DUOC_SQL}, false))
         ORDER BY t.created_date`, [lenhIds]),
    q1(`SELECT tr.id, tr.lenh_san_xuat_id, tr.lan_test, tr.ket_qua, tr.ghi_chu, tr.created_date
          FROM test_run tr WHERE tr.lenh_san_xuat_id = ANY($1::uuid[]) AND COALESCE(tr.ket_qua, '') <> 'HUY'
         ORDER BY tr.created_date`, [lenhIds]),
  ]);
  const temIds = tem.filter((t) => t.trang_thai !== 'HUY').map((t) => t.id);
  if (!temIds.length) return { lenh, phieu, tem, kcs: [], sua: [], oqc: [], pll: [], giao: [], test, ke_hoach_tam: keHoachTam };
  const [kcs, sua, oqc, pll, giao] = await Promise.all([
    q1(`SELECT k.id, k.tem_id, k.created_date, k.so_luong_kiem, k.so_luong_dat, k.so_luong_loi, k.so_luong_huy, nd.ho_ten AS nguoi
          FROM kcs k LEFT JOIN nguoi_dung nd ON nd.id = k.created_by
         WHERE k.tem_id = ANY($1::uuid[]) AND ${notCancelledQc('k', 'kcs')} ORDER BY k.created_date`, [temIds]),
    q1(`SELECT s.id, s.tem_id, s.created_date, s.so_luong_sua, s.so_luong_sua_dat, s.so_luong_sua_huy, s.tem_con_id, nd.ho_ten AS nguoi
          FROM sua s LEFT JOIN nguoi_dung nd ON nd.id = s.created_by
         WHERE s.tem_id = ANY($1::uuid[]) AND ${notCancelledQc('s', 'sua')} ORDER BY s.created_date`, [temIds]),
    q1(`SELECT o.id, o.tem_id, o.created_date, o.nguon, o.so_luong_kiem, o.so_luong_dat, o.sl_qua_giao, o.ket_qua, nd.ho_ten AS nguoi
          FROM oqc o LEFT JOIN nguoi_dung nd ON nd.id = o.created_by
         WHERE o.tem_id = ANY($1::uuid[]) AND ${notCancelledQc('o', 'oqc')} ORDER BY o.created_date`, [temIds]),
    coPll ? q1(`SELECT p.id, p.tem_id, COALESCE(p.updated_date, p.created_date) AS tg, p.sl_sua_luc_luu, p.sl_huy_luc_luu
                  FROM phan_loai_loi p WHERE p.tem_id = ANY($1::uuid[]) ORDER BY p.created_date`, [temIds]) : [],
    q1(`SELECT gh.id, gh.ma_phieu_giao, gh.trang_thai, gh.created_date, SUM(ght.so_luong_giao)::int AS so_luong,
               array_agg(DISTINCT ght.tem_id) AS tem_ids
          FROM giao_hang gh JOIN giao_hang_tem ght ON ght.giao_hang_id = gh.id
         WHERE ght.tem_id = ANY($1::uuid[]) AND gh.trang_thai <> 'HUY'
         GROUP BY gh.id ORDER BY gh.created_date`, [temIds]),
  ]);
  // Lượt NHẬN SỬA còn hiệu lực — "Lùi về trạm" phải hủy trước phân loại lỗi (24/12/2026).
  const coNhan = (await q1("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='nhan_sua'")).length > 0;
  const nhanSua = coNhan ? await q1('SELECT id, tem_id, so_luong, created_date FROM nhan_sua WHERE tem_id = ANY($1::uuid[]) AND NOT da_huy ORDER BY created_date', [temIds]) : [];
  return { lenh, phieu, tem, kcs, sua, oqc, pll, nhan_sua: nhanSua, giao, test, ke_hoach_tam: keHoachTam };
}

// Dòng đợt CÒN SL của các lệnh (02/12/2026 — khối lệnh Quản trị phần in: rút 1 đợt khỏi lệnh đang chạy).
async function dotCuaLenh(lenhIds) {
  if (!lenhIds || !lenhIds.length) return [];
  const { rows } = await query(
    `SELECT lsd.lenh_san_xuat_id::text AS lenh_id, lsd.dot_vai_ve_id::text AS dot_vai_ve_id, dv.ma_dot_vai, dv.trang_thai,
            pin.ma_phan, ldv.ma_loai AS ma_loai_dot_vai, COALESCE(lsd.so_luong, 0)::int AS so_luong
       FROM lenh_sx_dot_vai lsd
       JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
       JOIN phan_in pin ON pin.id = dv.phan_in_id
       LEFT JOIN loai_dot_vai ldv ON ldv.id = dv.loai_dot_vai_id
      WHERE lsd.lenh_san_xuat_id = ANY($1::uuid[]) AND COALESCE(lsd.so_luong, 0) > 0
      ORDER BY pin.ma_phan, dv.created_date`.replace(/\s+/g, ' '), [lenhIds]);
  return rows;
}

async function danhMucLoaiDotVai() {
  const { rows } = await query(
    'SELECT id, ma_loai, ten_loai FROM loai_dot_vai WHERE dang_hoat_dong ORDER BY ten_loai'
  );
  return rows;
}

module.exports = {
  traCuu, getPhanIn, getReady, getDotVaiList, getDotVaiRaw,
  updatePhanIn, updateDotVai, mucToiThieuDotVai, congDoanDangDungCuaDot, ghiAudit, danhMucLoaiDotVai, toanCanh, dotCuaLenh,
  lenhTheoCongDoan, keHoachTamTheoCongDoan, phanInCungHskt, datLuongPhanInTx, datCongDoanLenhTx, nhaTemCongDoanDauTx,
  doiKeHoachTamSangInTx, lenhEpDaDoiConSong,
  doiKeHoachTamGdTx, doiGdLenhTx, dotChoThemCongDoan,
  COT_PHAN_IN, COT_DOT_VAI,
};

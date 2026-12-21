'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// PHÂN LOẠI LỖI (mig 075) — trang trong module SẢN XUẤT, nằm dưới KCS.
//
// Chia SL HƯ của 1 tem thành SỬA / HỦY theo từng loại lỗi + biện pháp xử lý; con số ở đây là
// CHÍNH THỨC ⇒ ghi đè `tem.sl_kcs_sua` / `tem.sl_kcs_huy` (xem service).
//
// ⚠ Query gửi 1 dòng (`.replace(/\s+/g,' ')`) cho IPS ⇒ TUYỆT ĐỐI không viết comment `--` bên trong
//   chuỗi SQL (nuốt sạch phần sau, lỗi `42601 syntax error at end of input`) — §9 CLAUDE.md.
// ─────────────────────────────────────────────────────────────────────────────

const { query } = require('../../config/db');
const { chuyenTemSql } = require('../../utils/temChuyen');
const { mauTim } = require('../../utils/timKiem');
const { timTem } = require('../../utils/temPrefix');
const { dkTrang } = require('../../utils/phuongAnIn');
const { leadTime, slaPhut } = require('../../utils/slaTheoGio');
// Cảnh báo trước hạn PLL (phút) — như các màn chất lượng (30′).
const PLL_CANH_BAO_PHUT = 30;
// Dùng CHUNG biểu thức `con_kcs` với quality.repository (kẹp về 0 cho TEM CON — mig 091).
const { conKcsSql } = require('./quality.repository');
const { coOqcPllSql, huChoPhanLoaiSql } = require('../../utils/choSua');

// Thông tin phần in / đơn hàng của 1 tem — cùng khuôn `TEM_INFO_LATERAL` của quality.repository.
const INFO = `
  LEFT JOIN LATERAL (
    SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, pin.ma_phan,
           pin.mau_vai, pin.kich_vai, pin.kich_phim, pin.tinh_chat_in, dv.han_giao_hang
    FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    JOIN lenh_sx_dot_vai lsd ON lsd.lenh_san_xuat_id = ls.id
    JOIN dot_vai_ve dv ON dv.id = lsd.dot_vai_ve_id
    JOIN phan_in pin ON pin.id = dv.phan_in_id
    JOIN ma_hang mh ON mh.id = pin.ma_hang_id
    JOIN don_hang dh ON dh.id = mh.don_hang_id
    JOIN khach_hang kh ON kh.id = dh.khach_hang_id
    WHERE ps.id = t.phieu_san_xuat_id ORDER BY pin.ma_phan, dv.ma_dot_vai LIMIT 1
  ) info ON true`;

// Sổ cái + tổng đã phân loại của 1 tem. `sl_hu` = phần KHÔNG đạt của KCS (sửa + hủy) — chính là
// con số mà bảng phân loại phải chia hết.
const CHI_SO = `
  t.so_luong, t.sl_chenh_lech, t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy,
  t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.sl_da_giao,
  (t.sl_kcs_sua + t.sl_kcs_huy) AS sl_hu,
  ${conKcsSql()} AS con_kcs`;

// ─── Danh sách tem ĐÃ PHÂN LOẠI theo ngày (bảng chính của trang) ─────────────
// ⚠⚠⚠ ĐỔI 21/09/2026 (người dùng chốt): NGUỒN LÀ **TEM ĐÃ KCS** (có hàng HƯ cần chia), KHÔNG còn là bảng
//   phiếu phân loại. Mở trang là thấy ngay tem nào CHƯA phân loại lỗi trong ngày — trước đây chỉ liệt kê
//   tem ĐÃ phân loại nên việc còn tồn không hiện ở đâu cả, phải tự nhớ để quét từng tem.
//   · Ngày lọc = ngày KCS gần nhất của tem (giờ VN).
//   · Tem vào danh sách khi: có lượt KCS **và** (còn SL hư `sl_kcs_sua + sl_kcs_huy > 0` HOẶC đã có phiếu).
//     Tem KCS đạt hết (hư = 0) không có gì để phân loại ⇒ không hiện.
//   · `tinhTrang`: '' tất cả · 'CHUA' chưa phân loại · 'DA' đã phân loại.
// ⚠ Chỉ tem GỐC (`tem_goc_id IS NULL`) — tem 17 (sửa đạt) không mang SL hư.
// ⚠ PHÂN LOẠI LẠI SAU OQC TRẢ VỀ (cờ `qc_tra_ve` 'OQC_PLL' chưa xử lý = `otv.co` — từ 03/12/2026 do `quality.service recordKcs` chép
//   từ cờ 'OQC' khi KCS kiểm lại tem bị OQC trả về mà ra hư; 02–03/12 do OQC trả thẳng vào đây):
//   tem có cờ là "CHƯA phân loại" kể cả đã có phiếu (phải phân loại lại phần OQC trả về), hiện ở MỌI ngày (khối "OQC trả về" trên
//   đầu màn — ngày KCS của nó thường là ngày cũ) và đứng đầu danh sách. `co_phieu` = có phiếu (mở panel sửa phiếu, không tích
//   nhiều tem được); `sl_cho_phan_loai` = phần hư chưa nằm trong phiếu (`utils/choSua.js huChoPhanLoaiSql`).
const OTV_LAT = `CROSS JOIN LATERAL (SELECT ${coOqcPllSql('t')} AS co) otv`;
async function listTheoNgay({ ngay = '', search = '', tinhTrang = '', page = 1, limit = 20 } = {}) {
  const dkPain = await dkTrang('SX_PHAN_LOAI_LOI', 'phieu', 't.phieu_san_xuat_id');
  const params = []; const conds = [dkPain, 'k.tg_kcs IS NOT NULL', 't.tem_goc_id IS NULL',
    `((t.sl_kcs_sua + t.sl_kcs_huy) > 0 OR pl.id IS NOT NULL)`];
  // Ô tìm là MÃ TEM (9–12 số — quét / gõ nhãn 15 · 16 · 17, 20/11/2026) ⇒ bỏ lọc ngày: tem nào cũng ra, không phải chọn đúng ngày KCS.
  if (ngay && !/^\d{9,12}$/.test(String(search || '').trim())) {
    params.push(ngay);
    conds.push(`((k.tg_kcs AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $${params.length}::date OR otv.co)`);
  }
  // Điều kiện tình trạng CHỈ áp cho câu lấy dữ liệu; câu ĐẾM trả đủ 3 con số cho dải chip (đếm trên
  // CÙNG ngày + ô tìm nhưng KHÔNG áp chính chip — quy ước chung của `ChipTabs`).
  const CHUA = '(pl.id IS NULL OR otv.co)';
  const dkTinhTrang = tinhTrang === 'CHUA' ? ` AND ${CHUA}` : tinhTrang === 'DA' ? ` AND NOT ${CHUA}` : '';
  if (search) {
    params.push(mauTim(timTem(search)));
    const i = params.length;
    // + tem CON khớp (20/11/2026): gõ mã tem 17 (giao trước / sửa đạt) ⇒ ra tem gốc của nó.
    conds.push(`(t.ma_tem ~* $${i} OR t.id IN (SELECT tcn.tem_goc_id FROM tem tcn WHERE tcn.tem_goc_id IS NOT NULL AND tcn.ma_tem ~* $${i})
                 OR ls.ma_lenh_san_xuat ~* $${i} OR info.ma_phan ~* $${i}
                 OR info.ten_khach_hang ~* $${i} OR info.ma_don_hang ~* $${i} OR info.ma_hang ~* $${i})`);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  const off = (Math.max(1, page) - 1) * limit;
  params.push(limit, off);
  // `id` = id TEM (khóa dòng); `created_date` = giờ PHÂN LOẠI (NULL = chưa phân loại) — giữ tên cột cũ
  // để Excel / FE đang đọc không phải đổi.
  const KCS_LAT = `LEFT JOIN LATERAL (SELECT max(kc.created_date) AS tg_kcs, count(*)::int AS so_lan_kcs
      FROM kcs kc WHERE kc.tem_id = t.id) k ON true`;
  const sql = `
    SELECT t.id, t.id AS tem_id, pl.id AS phieu_id, pl.ghi_chu, pl.created_date, nd.ho_ten AS nguoi,
           k.tg_kcs, NOT ${CHUA} AS da_phan_loai, (pl.id IS NOT NULL) AS co_phieu, otv.co AS oqc_tra_ve,
           ${huChoPhanLoaiSql('t')} AS sl_cho_phan_loai,
           (COALESCE(t.sl_sua_dat, 0) + COALESCE(t.sl_sua_huy, 0)) AS sl_da_xac_nhan_sua,
           t.ma_tem, ${CHI_SO},
           ls.ma_lenh_san_xuat, cs.ten_chuyen,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
           info.mau_vai, info.kich_vai, info.kich_phim, info.tinh_chat_in, info.han_giao_hang,
           (SELECT count(*) FROM phan_loai_loi_ct ct WHERE ct.phan_loai_loi_id = pl.id) AS so_dong,
           (SELECT string_agg(DISTINCT ll.ten_loi, ', ') FROM phan_loai_loi_ct ct
              JOIN loai_loi ll ON ll.id = ct.loai_loi_id WHERE ct.phan_loai_loi_id = pl.id) AS cac_loi
    FROM tem t
    ${KCS_LAT}
    ${OTV_LAT}
    LEFT JOIN phan_loai_loi pl ON pl.tem_id = t.id
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql({ ls: null })}
    LEFT JOIN nguoi_dung nd ON nd.id = pl.created_by
    ${INFO}
    ${where}${dkTinhTrang}
    ORDER BY otv.co DESC, (pl.id IS NOT NULL), k.tg_kcs DESC
    LIMIT $${params.length - 1} OFFSET $${params.length}`;
  const countSql = `
    SELECT count(*)::int AS tat_ca, count(*) FILTER (WHERE ${CHUA})::int AS chua, count(*) FILTER (WHERE NOT ${CHUA})::int AS da FROM tem t
    ${KCS_LAT}
    ${OTV_LAT}
    LEFT JOIN phan_loai_loi pl ON pl.tem_id = t.id
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    ${INFO} ${where}`;
  const [d, c] = await Promise.all([
    query(sql.replace(/\s+/g, ' '), params),
    query(countSql.replace(/\s+/g, ' '), params.slice(0, params.length - 2)),
  ]);
  const dem = c.rows[0];
  const total = tinhTrang === 'CHUA' ? dem.chua : tinhTrang === 'DA' ? dem.da : dem.tat_ca;
  // SLA PLL (Lead time V.1 — 8 giờ HÀNH CHÁNH từ lượt KCS cuối, `slaTheoGio` mốc PLL): chỉ tem CHƯA phân loại.
  const slaPll = leadTime('pll_phut');
  d.rows.forEach((r) => {
    const tinh = !r.da_phan_loai && slaPll && r.tg_kcs;
    r.tg_vao = tinh ? r.tg_kcs : null;
    r.sla_phut = tinh ? slaPhut('PLL', r.tg_kcs, slaPll) : null;
    r.canh_bao_truoc_phut = tinh ? PLL_CANH_BAO_PHUT : null;
  });
  return { rows: d.rows, total, dem: { '': dem.tat_ca, CHUA: dem.chua, DA: dem.da } };
}

// ─── Tra 1 TEM để mở SidePanel phân loại (quét mã vạch / gõ tay) ─────────────
// ⚠⚠ NHẬN **DANH SÁCH ỨNG VIÊN** (`maTemUngVien`), không nhận 1 mã: từ 06/09/2026 tem 17/13 có mã
//   RIÊNG của ERP nên `baseMaTem` một mình không còn đủ — phải thử ĐÚNG NGUYÊN VĂN trước.
//   `array_position` giữ đúng thứ tự ưu tiên đó (ANY(...) thì mất thứ tự).
// ⚠ Quét nhãn 17 (tem con) ở màn này thì mở TEM GỐC (`COALESCE(tem_goc_id, id)`): số lượng HƯ để
//   phân loại nằm ở tem gốc, tem con chỉ mang phần đã sửa đạt.
async function timTemDePhanLoai(dsMa) {
  const ds = Array.isArray(dsMa) ? dsMa : [dsMa];
  const sql = `
    WITH uv AS (
      SELECT COALESCE(t0.tem_goc_id, t0.id) AS id
        FROM tem t0 WHERE t0.ma_tem = ANY($1::text[])
       ORDER BY array_position($1::text[], t0.ma_tem) LIMIT 1
    )
    SELECT t.id AS tem_id, t.ma_tem, t.trang_thai, t.created_date AS tg_in, ${CHI_SO},
           ${coOqcPllSql('t')} AS oqc_tra_ve, ${huChoPhanLoaiSql('t')} AS sl_cho_phan_loai,
           ls.ma_lenh_san_xuat, cs.ten_chuyen, ps.id AS phieu_id,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan,
           info.mau_vai, info.kich_vai, info.kich_phim, info.tinh_chat_in, info.han_giao_hang
    FROM uv
    JOIN tem t ON t.id = uv.id
    JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
    JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    LEFT JOIN chuyen_san_xuat cs ON cs.id = ${await chuyenTemSql({ ls: null })}
    ${INFO}
    LIMIT 1`;
  const { rows } = await query(sql.replace(/\s+/g, ' '), [ds]);
  return rows[0] || null;
}

// Phiếu phân loại (nếu đã có) + các dòng chi tiết.
async function getPhieuTheoTem(temId) {
  const { rows } = await query(
    `SELECT pl.id, pl.tem_id, pl.ghi_chu, pl.created_date, pl.updated_date, nd.ho_ten AS nguoi
       FROM phan_loai_loi pl LEFT JOIN nguoi_dung nd ON nd.id = COALESCE(pl.updated_by, pl.created_by)
      WHERE pl.tem_id = $1`, [temId]
  );
  if (!rows[0]) return null;
  const { rows: ct } = await query(
    `SELECT ct.id, ct.loai_loi_id, ll.ma_loi, ll.ten_loi, ll.nhom_loi,
            ct.bien_phap_id, bp.ma_bien_phap, bp.ten_bien_phap,
            ct.so_luong_sua, ct.so_luong_huy, ct.ghi_chu, ct.thu_tu
       FROM phan_loai_loi_ct ct
       JOIN loai_loi ll ON ll.id = ct.loai_loi_id
       LEFT JOIN bien_phap_xu_ly bp ON bp.id = ct.bien_phap_id
      WHERE ct.phan_loai_loi_id = $1 ORDER BY ct.thu_tu, ct.created_date`, [rows[0].id]
  );
  return { ...rows[0], dong: ct };
}

// ─── Ghi phiếu (upsert theo tem) ─────────────────────────────────────────────
async function upsertPhieuTx(client, temId, { ghiChu, slHu, slSua, slHuy }, actorId) {
  const { rows } = await client.query(
    `INSERT INTO phan_loai_loi (tem_id, ghi_chu, sl_hu_luc_luu, sl_sua_luc_luu, sl_huy_luc_luu, created_by)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tem_id) DO UPDATE SET ghi_chu = EXCLUDED.ghi_chu,
       sl_hu_luc_luu = EXCLUDED.sl_hu_luc_luu, sl_sua_luc_luu = EXCLUDED.sl_sua_luc_luu,
       sl_huy_luc_luu = EXCLUDED.sl_huy_luc_luu,
       updated_by = EXCLUDED.created_by, updated_date = CURRENT_TIMESTAMP
     RETURNING id`,
    [temId, ghiChu || null, slHu, slSua, slHuy, actorId || null]
  );
  return rows[0].id;
}

// Xóa sạch dòng cũ rồi ghi lại — luôn khớp đúng bảng người dùng đang thấy (cần GRANT DELETE, mig 075).
async function replaceChiTietTx(client, phieuId, dong, actorId) {
  await client.query('DELETE FROM phan_loai_loi_ct WHERE phan_loai_loi_id = $1', [phieuId]);
  for (let i = 0; i < dong.length; i += 1) {
    const d = dong[i];
    await client.query(
      `INSERT INTO phan_loai_loi_ct
         (phan_loai_loi_id, loai_loi_id, bien_phap_id, so_luong_sua, so_luong_huy, ghi_chu, thu_tu, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [phieuId, d.loaiLoiId, d.bienPhapId || null, d.soLuongSua || 0, d.soLuongHuy || 0,
        d.ghiChu || null, i, actorId || null]
    );
  }
}

// Đặt THẲNG phần chia sửa/hủy của tem (KHÔNG cộng dồn như `addKcsLedger`) — đây là điểm khác biệt
// cốt lõi của tính năng: bảng phân loại là nguồn CHÍNH THỨC. `sl_kcs_dat` và `so_luong` KHÔNG đụng
// nên tổng kiểm giữ nguyên, sổ cái §11.4 vẫn cân.
async function datChiaSuaHuyTx(client, temId, { sua, huy }, actorId) {
  await client.query(
    `UPDATE tem SET sl_kcs_sua = $2, sl_kcs_huy = $3, updated_by = $4, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [temId, sua, huy, actorId || null]
  );
}

// ─── Danh mục biện pháp xử lý ────────────────────────────────────────────────
async function listBienPhap({ search = '', all = false } = {}) {
  const { rows } = await query(
    `SELECT id, ma_bien_phap, ten_bien_phap, mo_ta, dang_hoat_dong
       FROM bien_phap_xu_ly
      WHERE ($1 = '' OR ma_bien_phap ~* $1 OR ten_bien_phap ~* $1)
        ${all ? '' : 'AND dang_hoat_dong'}
      ORDER BY ten_bien_phap`.replace(/\s+/g, ' '),
    [mauTim(search)]
  );
  return rows;
}

async function createBienPhap(d, actorId) {
  const { rows } = await query(
    `INSERT INTO bien_phap_xu_ly (ma_bien_phap, ten_bien_phap, mo_ta, created_by)
     VALUES ($1,$2,$3,$4) RETURNING id`,
    [d.maBienPhap, d.tenBienPhap, d.moTa || null, actorId || null]
  );
  return rows[0].id;
}

async function updateBienPhap(id, d, actorId) {
  await query(
    `UPDATE bien_phap_xu_ly SET ten_bien_phap = COALESCE($2, ten_bien_phap), mo_ta = $3,
       updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, d.tenBienPhap ?? null, d.moTa ?? null, actorId || null]
  );
}

async function setBienPhapActive(id, active, actorId) {
  await query(
    `UPDATE bien_phap_xu_ly SET dang_hoat_dong = $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP
      WHERE id = $1`, [id, active, actorId || null]
  );
}

const existsMaBienPhap = async (ma) => (
  await query('SELECT 1 FROM bien_phap_xu_ly WHERE ma_bien_phap = $1', [ma])
).rows.length > 0;

// Dữ liệu MÔ TẢ để dựng payload gửi ERP (`ERP_GUI_PHAN_LOAI_LOI`, 04/09/2026).
// Bảng chi tiết chỉ lưu `loai_loi_id`/`bien_phap_id`, mà ERP cần MÃ + TÊN ⇒ tra thêm ở đây.
// ⚠ Đọc theo `rows` VỪA LƯU (truyền vào) chứ không đọc lại bảng: gọi ngay sau transaction nên chắc
//   chắn khớp, và khỏi phụ thuộc thứ tự commit.
// ⚠ Trả `null` khi không thấy tem — bên gọi bỏ qua lần gửi, KHÔNG ném lỗi.
async function chiTietGuiErp(temId, rows = []) {
  const { rows: t } = await query(
    `SELECT ma_tem, COALESCE(sl_kcs_dat, 0)::int AS sl_kcs_dat,
            to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY/MM/DD HH24:MI:SS') AS ngay_phan_loai
       FROM tem WHERE id = $1`, [temId]
  );
  if (!t.length) return null;
  const loaiIds = [...new Set(rows.map((r) => r.loaiLoiId).filter(Boolean))];
  const bpIds = [...new Set(rows.map((r) => r.bienPhapId).filter(Boolean))];
  const { rows: ll } = loaiIds.length
    ? await query('SELECT id, ma_loi, ten_loi FROM loai_loi WHERE id = ANY($1::uuid[])', [loaiIds])
    : { rows: [] };
  const { rows: bp } = bpIds.length
    ? await query('SELECT id, ma_bien_phap, ten_bien_phap FROM bien_phap_xu_ly WHERE id = ANY($1::uuid[])', [bpIds])
    : { rows: [] };
  const mLl = new Map(ll.map((x) => [x.id, x]));
  const mBp = new Map(bp.map((x) => [x.id, x]));
  return {
    ma_tem: t[0].ma_tem,
    sl_kcs_dat: t[0].sl_kcs_dat,
    ngay_phan_loai: t[0].ngay_phan_loai,
    dong: rows.map((r) => ({
      ma_loi: mLl.get(r.loaiLoiId)?.ma_loi || null,
      ten_loi: mLl.get(r.loaiLoiId)?.ten_loi || null,
      ma_bien_phap: mBp.get(r.bienPhapId)?.ma_bien_phap || null,
      ten_bien_phap: mBp.get(r.bienPhapId)?.ten_bien_phap || null,
      so_luong_sua: r.soLuongSua || 0,
      so_luong_huy: r.soLuongHuy || 0,
      ghi_chu: r.ghiChu || null,
    })),
  };
}

// ─── HỦY PHÂN LOẠI LỖI (14/10/2026) ─────────────────────────────────────────
// Mốc lần hủy phân loại GẦN NHẤT của tem (NULL = chưa từng hủy) — ranh giới "đợt phân loại hiện tại".
async function mocHuyGanNhat(temId) {
  const { rows } = await query(
    `SELECT max(thoi_gian) AS tg FROM audit_log
      WHERE ten_bang = 'tem' AND id_ban_ghi = $1 AND hanh_dong = 'HUY_PHAN_LOAI_LOI'`.replace(/\s+/g, ' '),
    [String(temId)]
  );
  return (rows[0] && rows[0].tg) || null;
}

// Phần chia sửa / hủy của tem NGAY TRƯỚC lần phân loại đầu tiên của đợt hiện tại = `gia_tri_cu` của dòng
// audit `PHAN_LOAI_LOI` sớm nhất sau mốc `tu`. Không có dòng nào (phiếu lưu trước khi có audit) ⇒ null.
async function chiaTruocPhanLoai(temId, tu = null) {
  const p = [String(temId)];
  let dk = '';
  if (tu) { p.push(tu); dk = ' AND thoi_gian > $2'; }
  const { rows } = await query(
    `SELECT gia_tri_cu FROM audit_log
      WHERE ten_bang = 'tem' AND id_ban_ghi = $1 AND hanh_dong = 'PHAN_LOAI_LOI'${dk}
      ORDER BY thoi_gian LIMIT 1`.replace(/\s+/g, ' '),
    p
  );
  const g = rows[0] && rows[0].gia_tri_cu;
  if (!g || g.sl_kcs_sua == null) return null;
  return { sua: Number(g.sl_kcs_sua) || 0, huy: Number(g.sl_kcs_huy) || 0 };
}

// Xóa phiếu + chi tiết (2 bảng có GRANT DELETE từ mig 075). Nội dung phiếu đã chép vào audit `HUY_PHAN_LOAI_LOI`.
async function xoaPhieuTx(client, phieuId) {
  await client.query('DELETE FROM phan_loai_loi_ct WHERE phan_loai_loi_id = $1', [phieuId]);
  await client.query('DELETE FROM phan_loai_loi WHERE id = $1', [phieuId]);
}

// ─── MỞ LẠI PHÂN LOẠI LỖI ĐÃ HỦY (25/11/2026, trang Hệ thống › Hủy lệnh xác nhận) ──────────────────────────────────
// Lần hủy = dòng `audit_log` tem · `HUY_PHAN_LOAI_LOI` (`gia_tri_cu` = ảnh chụp phiếu: ghi chú + dòng mã lỗi / biện pháp / SL).
//   Mở lại được khi nó là SỰ KIỆN PHÂN LOẠI CUỐI của tem (sau nó chưa lưu / hủy / mở lại phân loại lần nào) và tem chưa có phiếu.
const TEM_CUA_AUDIT = (a) => `CASE WHEN ${a}.id_ban_ghi ~ '^[0-9a-f-]{36}$' THEN (${a}.id_ban_ghi)::uuid END`;
const MO_DUOC_SQL = (a) => `(NOT EXISTS (SELECT 1 FROM audit_log b WHERE b.ten_bang = 'tem' AND b.id_ban_ghi = ${a}.id_ban_ghi
    AND b.hanh_dong IN ('PHAN_LOAI_LOI', 'HUY_PHAN_LOAI_LOI', 'MO_LAI_PHAN_LOAI_LOI') AND b.thoi_gian > ${a}.thoi_gian)
  AND NOT EXISTS (SELECT 1 FROM phan_loai_loi p WHERE p.tem_id = ${TEM_CUA_AUDIT(a)}))`;

// Danh sách lần hủy theo NGÀY HỦY (giờ VN) hoặc ô tìm (mã tem / code phần, mọi ngày). `mo_duoc` = còn mở lại được.
async function listDaHuyPhanLoai({ ngay = null, search = '' } = {}) {
  const s = String(search || '').trim();
  const p = [];
  let dk;
  if (s) {
    p.push(mauTim(timTem(s)));
    dk = '(t.ma_tem ~* $1 OR info.ma_phan ~* $1)';
  } else {
    p.push(ngay);
    dk = "(a.thoi_gian AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $1::date";
  }
  const sql = `
    SELECT a.id AS huy_id, a.thoi_gian AS tg_huy, nh.ho_ten AS nguoi_huy, a.gia_tri_moi->>'ly_do' AS ly_do_huy,
           a.gia_tri_cu AS anh_chup, t.id AS tem_id, t.ma_tem, t.trang_thai AS tem_trang_thai,
           (t.sl_kcs_sua + t.sl_kcs_huy) AS sl_hu_nay, ${MO_DUOC_SQL('a')} AS mo_duoc,
           EXISTS (SELECT 1 FROM phan_loai_loi p WHERE p.tem_id = t.id) AS da_phan_loai_lai,
           info.ten_khach_hang, info.ma_don_hang, info.ma_hang, info.ma_phan, info.mau_vai, info.kich_vai, info.kich_phim
      FROM audit_log a
      JOIN tem t ON t.id = ${TEM_CUA_AUDIT('a')}
      LEFT JOIN nguoi_dung nh ON nh.id = a.nguoi_thuc_hien_id
      ${INFO}
     WHERE a.ten_bang = 'tem' AND a.hanh_dong = 'HUY_PHAN_LOAI_LOI' AND ${dk}
     ORDER BY a.thoi_gian DESC LIMIT 300`;
  const { rows } = await query(sql.replace(/\s+/g, ' ').trim(), p);
  return rows;
}

// 1 lần hủy theo id dòng audit (+ còn mở lại được không). Không có ⇒ null.
async function getHuyPhanLoai(huyId) {
  const { rows } = await query(
    `SELECT a.id, a.id_ban_ghi AS tem_id, a.thoi_gian, a.gia_tri_cu, a.gia_tri_moi, ${MO_DUOC_SQL('a')} AS mo_duoc
       FROM audit_log a WHERE a.id = $1 AND a.ten_bang = 'tem' AND a.hanh_dong = 'HUY_PHAN_LOAI_LOI'`.replace(/\s+/g, ' '),
    [huyId]);
  return rows[0] || null;
}

module.exports = {
  listDaHuyPhanLoai, getHuyPhanLoai,
  mocHuyGanNhat, chiaTruocPhanLoai, xoaPhieuTx,
  listTheoNgay, timTemDePhanLoai, getPhieuTheoTem,
  upsertPhieuTx, replaceChiTietTx, datChiaSuaHuyTx, chiTietGuiErp,
  listBienPhap, createBienPhap, updateBienPhap, setBienPhapActive, existsMaBienPhap,
};

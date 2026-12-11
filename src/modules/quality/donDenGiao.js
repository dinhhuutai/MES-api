'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// DỌN TEM ĐẾN GIAO — KHÔNG GỬI ERP (03/12/2026, người dùng: "thêm chức năng dọn tem từ trạm hiện tại đến giao nhưng không
//   gửi ERP, ở Hủy lệnh xác nhận"). Tab "Dọn tem đến giao" + "Hoàn tác dọn tem" ở trang Hủy lệnh xác nhận; CHỈ admin ('*' —
//   mã quyền giả `DON_TEM_DEN_GIAO` không nằm trong bảng permission, như `FINISH_MO_DIEU_KIEN`).
//
// Làm ĐÚNG luật của các script `database/scripts/chay_den_giao_tem_*.sql` (đã chạy prod nhiều lượt) cho 1 HỌ TEM (tem gốc +
//   tem 17 con) mỗi lần bấm, ghi bản ghi THẬT như các màn (mọi màn / dải Theo dõi / bảng theo dõi thấy tem rời trạm):
//   1. Tem còn trên xe phơi ⇒ khô.  2. KCS đạt toàn bộ phần còn kiểm.  3. Tem có hư chưa phân loại lỗi ⇒ phiếu phân loại KHÔNG
//   dòng mã lỗi.  4. Sửa đạt toàn bộ phần chờ sửa (cả chờ nhận sửa — "đã nhận" = GREATEST(sl_nhan_sua, đã xử lý) tự về đủ).
//   5. OQC đạt theo nguồn KCS / SỬA.  6. Tích giao + phiếu giao `HT-GH-xxxxx` DA_GIAO (1 phiếu / đơn hàng).  7. Cờ trả về ⇒ đã
//   xử lý.  8. Đợt vải mà mọi lệnh sống đã Chạy hoàn tất + mọi tem đã giao xong + release đủ ⇒ `ton_tram` DONE_DELIVERY.
//   ⚠⚠ KHÔNG gọi API ERP nào (kiểm phẩm SK6 / sửa / OQC / phiếu giao không sang ERP). Phiếu `HT-GH-…`: đừng "Gửi lại ERP".
//   Bản ghi mang `ghi_chu` mở đầu `[HỆ THỐNG · don_den_giao_<lượt>]` ⇒ báo cáo kiểm hàng / sản xuất / Danh sách finish tự
//   bỏ như lượt script hệ thống (luật `[HỆ THỐNG%` sẵn có).
// CHẶN: tem gốc đã hủy · tem công đoạn đầu (không kiểm — `cong_doan_dau`) · tem không thuộc lệnh SX · còn mục CHỜ trong
//   hàng đợi tích tem (chạy xong sẽ cộng chồng) · không còn gì để dọn.
// VẾT + HOÀN TÁC: audit `HE_THONG_CHAY_DEN_GIAO` (tem / ton_tram — `gia_tri_cu` = số cũ, `gia_tri_moi.sau` = số để lại,
//   `nguon` = `don_den_giao_<uuid lượt>`) + `XAC_NHAN_GIAO` của phiếu (cùng `nguon`). Hoàn tác = khuôn
//   `rollback_chay_den_giao_*.sql`: hủy xác nhận lượt KCS/Sửa/OQC (audit HUY_XAC_NHAN) · xóa phiếu phân loại · phiếu giao
//   HUY · tem về số cũ · xe phơi mở lại · ton_tram về cũ · cờ trả về mở lại; đánh dấu `HOAN_TAC_CHAY_DEN_GIAO`. Đối tượng bị
//   đụng sau lượt dọn ⇒ 409, không hoàn tác gì.
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const { query, withTransaction } = require('../../config/db');
const AppError = require('../../utils/AppError');
const sockets = require('../../sockets');
const { maTemUngVien } = require('../../utils/temPrefix');
const anKcs = require('./anKcsCongDoan');

const TIEN_TO = 'don_den_giao_';
const HD = 'HE_THONG_CHAY_DEN_GIAO';
const HT = 'HOAN_TAC_CHAY_DEN_GIAO';
const HANG_DOI = 'hang_doi_tem';
const HANG_DOI_KET_THUC = "('HANG_DOI_XONG', 'HANG_DOI_LOI', 'HANG_DOI_BO')";
const mot = (s) => s.replace(/\s+/g, ' ').trim();
const so = (x) => Number(x) || 0;
const duong = (x) => Math.max(0, so(x));

// Cột tem cần cho kế hoạch. `sl_kcs_tach` (mig 122) · `cong_doan_dau` (mig 126) · `sl_nhan_sua` (mig 132) đọc qua to_jsonb ⇒
//   DB thiếu cột vẫn chạy.
const COT_TEM = `t.id, t.ma_tem, t.trang_thai, COALESCE(t.so_luong, 0) AS so_luong, COALESCE(t.sl_chenh_lech, 0) AS sl_chenh_lech,
  t.sl_kcs_dat, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy, t.sl_oqc_dat, t.sl_oqc_dat_sua, t.sl_da_giao,
  t.sl_da_giao_sua, t.sl_sua_tach, COALESCE((to_jsonb(t)->>'sl_kcs_tach')::int, 0) AS sl_kcs_tach, t.tem_goc_id,
  t.da_tich_giao, t.tg_tich_giao, t.nguoi_tich_giao_id, COALESCE((to_jsonb(t)->>'cong_doan_dau')::boolean, false) AS cong_doan_dau,
  ps.lenh_san_xuat_id AS lenh_id, EXISTS (SELECT 1 FROM phan_loai_loi p WHERE p.tem_id = t.id) AS co_pll,
  LEAST(GREATEST(COALESCE((to_jsonb(t)->>'sl_nhan_sua')::int, t.sl_kcs_sua), t.sl_sua_dat + t.sl_sua_huy), t.sl_kcs_sua) AS nhan,
  (SELECT mh.don_hang_id FROM lenh_sx_dot_vai l JOIN dot_vai_ve d ON d.id = l.dot_vai_ve_id JOIN phan_in p ON p.id = d.phan_in_id
     JOIN ma_hang mh ON mh.id = p.ma_hang_id WHERE l.lenh_san_xuat_id = ps.lenh_san_xuat_id ORDER BY p.ma_phan, d.ma_dot_vai LIMIT 1) AS don_hang_id`;

async function docHo(db, gocId) {
  const { rows } = await db.query(mot(`SELECT ${COT_TEM} FROM tem t LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id
     WHERE t.id = $1 OR t.tem_goc_id = $1 ORDER BY t.tem_goc_id NULLS FIRST, t.ma_tem`), [gocId]);
  return rows;
}

// Mục CHỜ của hàng đợi tích tem (`modules/hangdoi/hangDoi.js`) — chạy xong sau lượt dọn sẽ cộng chồng ⇒ chặn.
async function mucHangDoiCho(db, temIds) {
  if (!temIds.length) return 0;
  const { rows: [r] } = await db.query(mot(`SELECT count(*)::int AS n FROM audit_log a
     WHERE a.ten_bang = '${HANG_DOI}' AND a.hanh_dong = 'HANG_DOI_THEM' AND a.gia_tri_moi->>'tem_id' = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM audit_log z WHERE z.ten_bang = '${HANG_DOI}' AND z.id_ban_ghi = a.id_ban_ghi
                        AND z.hanh_dong IN ${HANG_DOI_KET_THUC})`), [temIds.map(String)]);
  return r.n;
}

// KẾ HOẠCH cho 1 họ tem — đúng các công thức của script (sổ cái `quality.repository` CON_* + `delivery.repository.addTem`).
function keHoach(rows) {
  const goc = rows.find((r) => !r.tem_goc_id) || null;
  const song = rows.filter((r) => r.trang_thai !== 'HUY');
  const tems = song.map((x) => {
    const laGoc = !x.tem_goc_id;
    const hu = so(x.sl_kcs_sua) + so(x.sl_kcs_huy);
    const taoPll = laGoc && hu > 0 && !x.co_pll;
    const kKcs = laGoc ? duong((so(x.so_luong) + so(x.sl_chenh_lech)) - (so(x.sl_kcs_dat) + so(x.sl_kcs_sua) + so(x.sl_kcs_huy))) : 0;
    const kSua = duong(so(x.sl_kcs_sua) - (so(x.sl_sua_dat) + so(x.sl_sua_huy)));
    const qKcs = duong((so(x.sl_kcs_dat) + kKcs) - so(x.sl_kcs_tach) - (so(x.sl_oqc_dat) - so(x.sl_oqc_dat_sua)));
    const qSua = duong((so(x.sl_sua_dat) + kSua) - so(x.sl_oqc_dat_sua) - (so(x.sl_sua_tach) - so(x.sl_kcs_tach)));
    const gKcs = duong(((so(x.sl_oqc_dat) + qKcs + qSua) - (so(x.sl_oqc_dat_sua) + qSua)) - (so(x.sl_da_giao) - so(x.sl_da_giao_sua)));
    const gSua = duong((so(x.sl_oqc_dat_sua) + qSua) - so(x.sl_da_giao_sua));
    const n = {
      sl_kcs_dat: so(x.sl_kcs_dat) + kKcs, sl_sua_dat: so(x.sl_sua_dat) + kSua,
      sl_oqc_dat: so(x.sl_oqc_dat) + qKcs + qSua, sl_oqc_dat_sua: so(x.sl_oqc_dat_sua) + qSua,
      sl_da_giao: so(x.sl_da_giao) + gKcs + gSua, sl_da_giao_sua: so(x.sl_da_giao_sua) + gSua,
      sl_kcs_sua: so(x.sl_kcs_sua), sl_kcs_huy: so(x.sl_kcs_huy),
    };
    // Trạng thái mới = biểu thức `recomputeTemStageMany` (tem đang IN / DANG_PHOI coi như đã khô).
    let tt;
    if (laGoc && (so(x.so_luong) + so(x.sl_chenh_lech)) - (n.sl_kcs_dat + n.sl_kcs_sua + n.sl_kcs_huy) > 0) tt = 'DA_KHO';
    else if (n.sl_kcs_sua - (n.sl_sua_dat + so(x.sl_sua_huy)) > 0) tt = 'CHO_SUA';
    else if ((n.sl_kcs_dat + n.sl_sua_dat) - n.sl_oqc_dat - so(x.sl_sua_tach) > 0) tt = 'CHO_OQC';
    else if (n.sl_oqc_dat - n.sl_da_giao > 0) tt = 'OQC_DAT';
    else if (n.sl_da_giao > 0) tt = 'DA_GIAO';
    else if (laGoc && so(x.sl_sua_tach) > 0) tt = 'DA_TACH';
    else tt = 'LOAI';
    const coViec = taoPll || (kKcs + kSua + qKcs + qSua + gKcs + gSua) > 0 || tt !== x.trang_thai;
    return { ...x, laGoc, taoPll, kKcs, kSua, qKcs, qSua, gKcs, gSua, n, ttMoi: tt, coViec };
  });
  // "Đang ở" (đọc trước khi dọn) — để người dùng thấy tem đang nằm trạm nào.
  const dangO = [];
  const them = (ten, sl) => { if (sl > 0) dangO.push({ ten, sl }); };
  them('Đang phơi / mới in', tems.filter((x) => x.laGoc && ['IN', 'DANG_PHOI'].includes(x.trang_thai)).reduce((s, x) => s + x.kKcs, 0));
  them('KCS', tems.filter((x) => x.laGoc && !['IN', 'DANG_PHOI'].includes(x.trang_thai)).reduce((s, x) => s + x.kKcs, 0));
  them('Chưa phân loại lỗi', tems.filter((x) => x.taoPll).reduce((s, x) => s + so(x.sl_kcs_sua) + so(x.sl_kcs_huy), 0));
  them('Chờ nhận sửa', tems.reduce((s, x) => s + duong(so(x.sl_kcs_sua) - so(x.nhan)), 0));
  them('Đang sửa', tems.reduce((s, x) => s + duong(so(x.nhan) - (so(x.sl_sua_dat) + so(x.sl_sua_huy))), 0));
  them('Chờ OQC', tems.reduce((s, x) => s + duong((so(x.sl_kcs_dat) + so(x.sl_sua_dat)) - so(x.sl_oqc_dat) - so(x.sl_sua_tach)), 0));
  them('Chờ giao', tems.reduce((s, x) => s + duong(so(x.sl_oqc_dat) - so(x.sl_da_giao)), 0));
  const tong = (k) => tems.reduce((s, x) => s + x[k], 0);
  const seLam = {
    kcs_dat: tong('kKcs'), phieu_phan_loai: tems.filter((x) => x.taoPll).length, sua_dat: tong('kSua'),
    oqc_dat: tong('qKcs') + tong('qSua'), giao: tong('gKcs') + tong('gSua'),
  };
  let chan = null;
  if (!goc) chan = 'Không tìm thấy tem gốc';
  else if (goc.trang_thai === 'HUY') chan = 'Tem đã hủy';
  else if (goc.cong_doan_dau) chan = 'Tem đã ẩn khỏi KCS (tem in kiếng của kiếng ủi / tem BTP trước — chỉ kiểm tem ép / tem BTP cuối); admin Mở lại ở Danh sách tem in nếu cần';
  else if (!goc.lenh_id) chan = 'Tem không thuộc lệnh sản xuất nào';
  else if (!tems.some((x) => x.coViec)) chan = 'Không còn gì để dọn — tem đã giao hết';
  return { goc, tems, dangO, seLam, chan };
}

// Mã quét / mã gõ ⇒ id tem gốc (nhãn 16 / tem 17 đều về họ tem gốc).
async function timGocId(db, ma) {
  const uv = maTemUngVien(ma);
  if (!uv.length) return null;
  const { rows: [r] } = await db.query(mot(`SELECT COALESCE(t.tem_goc_id, t.id) AS goc FROM tem t WHERE t.ma_tem = ANY($1::text[])
     ORDER BY array_position($1::text[], t.ma_tem::text) LIMIT 1`), [uv]);
  return r ? r.goc : null;
}

async function thongTinGoc(gocIds) {
  if (!gocIds.length) return new Map();
  const { rows } = await query(mot(`SELECT t.id, ls.ma_lenh_san_xuat, x.ten_khach_hang, x.ma_don_hang, x.ma_hang, x.ma_phan, x.mau_vai,
       to_char(t.created_date AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI') AS gio_in
     FROM tem t LEFT JOIN phieu_san_xuat ps ON ps.id = t.phieu_san_xuat_id LEFT JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
     LEFT JOIN LATERAL (SELECT kh.ten_khach_hang, dh.ma_don_hang, mh.ma_hang, p.ma_phan, p.mau_vai FROM lenh_sx_dot_vai l
       JOIN dot_vai_ve d ON d.id = l.dot_vai_ve_id JOIN phan_in p ON p.id = d.phan_in_id JOIN ma_hang mh ON mh.id = p.ma_hang_id
       JOIN don_hang dh ON dh.id = mh.don_hang_id JOIN khach_hang kh ON kh.id = dh.khach_hang_id
      WHERE l.lenh_san_xuat_id = ls.id ORDER BY p.ma_phan, d.ma_dot_vai LIMIT 1) x ON true
     WHERE t.id = ANY($1::uuid[])`), [gocIds]);
  return new Map(rows.map((r) => [r.id, r]));
}

const tachMa = (s) => [...new Set(String(s || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))].slice(0, 200);

// XEM TRƯỚC: mỗi mã ⇒ 1 dòng họ tem (trùng họ gộp 1), kèm "đang ở", "sẽ làm", lý do chặn.
async function xemTruoc(maChuoi) {
  const ds = tachMa(maChuoi);
  if (!ds.length) return [];
  const out = [];
  const daCo = new Set();
  for (const ma of ds) {
    // eslint-disable-next-line no-await-in-loop
    const gocId = await timGocId({ query }, ma);
    if (!gocId) { out.push({ ma_nhap: ma, khong_thay: true, chan: 'Không tìm thấy tem' }); continue; }
    if (daCo.has(gocId)) continue;
    daCo.add(gocId);
    // eslint-disable-next-line no-await-in-loop
    const rows = await docHo({ query }, gocId);
    const kh = keHoach(rows);
    // eslint-disable-next-line no-await-in-loop
    const cho = await mucHangDoiCho({ query }, kh.tems.map((x) => x.id));
    out.push({
      ma_nhap: ma, tem_goc_id: gocId, ma_tem: kh.goc?.ma_tem || ma, trang_thai: kh.goc?.trang_thai || null,
      tem_con: kh.tems.filter((x) => !x.laGoc).map((x) => ({ ma_tem: x.ma_tem, trang_thai: x.trang_thai })),
      dang_o: kh.dangO, se_lam: kh.seLam,
      chan: kh.chan || (cho ? `Còn ${cho} mục chờ trong hàng đợi tích tem — chờ hàng đợi chạy xong hoặc bỏ mục` : null),
    });
  }
  const tt = await thongTinGoc(out.filter((r) => r.tem_goc_id).map((r) => r.tem_goc_id));
  return out.map((r) => ({ ...r, ...(r.tem_goc_id ? tt.get(r.tem_goc_id) : {}), id: undefined }));
}

// DỌN 1 HỌ TEM (1 transaction). FE gửi TỪNG tem (body nhỏ — mạng xưởng rớt gói lớn, xem bộ nhớ 01/12).
async function donMot(temGocId, lyDoVao, actorId) {
  const lyDo = String(lyDoVao || '').trim();
  if (!lyDo) throw new AppError('Nhập lý do dọn tem', { status: 422, errorCode: 'NO_LY_DO' });
  const luot = crypto.randomUUID();
  const nguon = `${TIEN_TO}${luot}`;
  const ghiChu = `[HỆ THỐNG · ${nguon}] Dọn đến giao, không gửi ERP — ${lyDo.slice(0, 300)}`;

  const kq = await withTransaction(async (client) => {
    // Cấp mã `HT-GH-…` tuần tự (chỉ đường này + script hệ thống cấp dãy này).
    await client.query("SELECT pg_advisory_xact_lock(hashtext('don_den_giao_HT_GH'))");
    await client.query('SELECT id FROM tem WHERE id = $1 OR tem_goc_id = $1 ORDER BY id FOR UPDATE', [temGocId]);
    const rows = await docHo(client, temGocId);
    const kh = keHoach(rows);
    if (kh.chan) throw new AppError(kh.chan, { status: 409, errorCode: 'KHONG_DON_DUOC' });
    const viec = kh.tems.filter((x) => x.coViec);
    const ids = viec.map((x) => x.id);
    const cho = await mucHangDoiCho(client, kh.tems.map((x) => x.id));
    if (cho) {
      throw new AppError(`Tem ${kh.goc.ma_tem} còn ${cho} mục chờ trong hàng đợi tích tem — chờ hàng đợi chạy xong hoặc bỏ mục`,
        { status: 409, errorCode: 'CON_HANG_DOI' });
    }
    const { rows: [{ tg }] } = await client.query('SELECT CURRENT_TIMESTAMP AS tg');

    // 1. Vết từng tem TRƯỚC khi đổi (số cũ + xe đang phơi + cờ trả về đang mở) — hoàn tác đọc lại.
    for (const x of viec) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
         SELECT 'tem', t.id::text, '${HD}',
           jsonb_build_object('trang_thai', t.trang_thai, 'sl_kcs_dat', t.sl_kcs_dat, 'sl_kcs_sua', t.sl_kcs_sua, 'sl_kcs_huy', t.sl_kcs_huy,
             'sl_sua_dat', t.sl_sua_dat, 'sl_oqc_dat', t.sl_oqc_dat, 'sl_oqc_dat_sua', t.sl_oqc_dat_sua,
             'sl_da_giao', t.sl_da_giao, 'sl_da_giao_sua', t.sl_da_giao_sua,
             'da_tich_giao', t.da_tich_giao, 'tg_tich_giao', t.tg_tich_giao, 'nguoi_tich_giao_id', t.nguoi_tich_giao_id,
             'xe_dang_phoi', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', xp.id, 'tg_kt_phoi', xp.tg_kt_phoi))
               FROM tem_xe_phoi xp WHERE xp.tem_id = t.id AND xp.trang_thai = 'DANG_PHOI'), '[]'::jsonb),
             'qc_tra_ve', COALESCE((SELECT jsonb_agg(q.id) FROM qc_tra_ve q WHERE q.tem_id = t.id AND NOT q.da_xu_ly), '[]'::jsonb)),
           $2::jsonb, $3, $4, $3 FROM tem t WHERE t.id = $1`), [x.id, JSON.stringify({
        nguon, ma: x.ma_tem, lenh_id: x.lenh_id, tao_pll: x.taoPll, ly_do: lyDo, ma_tem_goc: kh.goc.ma_tem,
        kcs_dat: x.kKcs, sua_dat: x.kSua, oqc_kcs: x.qKcs, oqc_sua: x.qSua, giao_kcs: x.gKcs, giao_sua: x.gSua,
        sau: { trang_thai: x.ttMoi, ...x.n },
      }), actorId, tg]);
    }

    // 2. Xe phơi ⇒ khô (như `confirmDry`).
    await client.query(mot(`UPDATE tem_xe_phoi SET trang_thai = 'XONG', tg_kt_phoi = LEAST(COALESCE(tg_kt_phoi, $2), $2),
       updated_by = $3, updated_date = $2 WHERE trang_thai = 'DANG_PHOI' AND tem_id = ANY($1::uuid[])`), [ids, tg, actorId]);

    // 3. KCS đạt · phiếu phân loại (không dòng mã lỗi) · Sửa đạt · OQC đạt theo nguồn.
    for (const x of viec) {
      /* eslint-disable no-await-in-loop */
      if (x.kKcs > 0) {
        const { rows: [k] } = await client.query(mot(`INSERT INTO kcs (tem_id, so_luong_kiem, so_luong_mau, so_luong_dat, so_luong_loi, so_luong_huy,
           so_luong_chenh_lech, ket_qua, ghi_chu, created_date, created_by) VALUES ($1, $2, 0, $2, 0, 0, 0, 'DAT', $3, $4, $5) RETURNING id`),
        [x.id, x.kKcs, ghiChu, tg, actorId]);
        // Phần in 2 công đoạn (06/12/2026): lượt dọn cũng là KCS ⇒ ẩn tem công đoạn kia cùng đợt (hoàn tác ⇒ xét lại theo `nguon`).
        await anKcs.anSauKcsTx(client, x.id, { kcsId: k.id, nguon, actorId });
      }
      if (x.taoPll) {
        await client.query(mot(`INSERT INTO phan_loai_loi (tem_id, ghi_chu, sl_hu_luc_luu, sl_sua_luc_luu, sl_huy_luc_luu, created_date, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tem_id) DO NOTHING`),
        [x.id, `${ghiChu} — không phân loại mã lỗi`, so(x.sl_kcs_sua) + so(x.sl_kcs_huy), so(x.sl_kcs_sua), so(x.sl_kcs_huy), tg, actorId]);
      }
      if (x.kSua > 0) {
        await client.query(mot(`INSERT INTO sua (tem_id, so_luong_sua, so_luong_sua_dat, so_luong_sua_huy, ghi_chu, nguoi_sua, created_date, created_by)
           VALUES ($1, $2, $2, 0, $3, 'Hệ thống (dọn đến giao)', $4, $5)`), [x.id, x.kSua, ghiChu, tg, actorId]);
      }
      if (x.qKcs + x.qSua > 0) {
        const { rows: [{ lan }] } = await client.query(
          'SELECT COALESCE(max(lan_kiem_cua_phan), 0) + 1 AS lan FROM oqc WHERE tem_id = $1', [x.id]);
        let l = Number(lan);
        for (const [nguonOqc, sl] of [['KCS', x.qKcs], ['SUA', x.qSua]]) {
          if (sl <= 0) continue;
          await client.query(mot(`INSERT INTO oqc (tem_id, lan_kiem_cua_phan, so_luong_kiem, so_luong_dat, so_luong_loi, ket_qua, cho_giao,
             ghi_chu, nguon, sl_qua_giao, created_date, created_by) VALUES ($1, $2, $3, $3, 0, 'DAT', false, $4, $5, $3, $6, $7)`),
          [x.id, l, sl, ghiChu, nguonOqc, tg, actorId]);
          l += 1;
        }
      }
      /* eslint-enable no-await-in-loop */
    }

    // 4. Phiếu giao DA_GIAO — 1 phiếu / đơn hàng, mã `HT-GH-xxxxx` nối dãy của các script.
    const phieu = [];
    const theoDon = new Map();
    viec.filter((x) => x.gKcs + x.gSua > 0).forEach((x) => {
      const k = x.don_hang_id || '';
      theoDon.set(k, [...(theoDon.get(k) || []), x]);
    });
    if (theoDon.size) {
      const { rows: [{ n }] } = await client.query(mot(`SELECT COALESCE(max(substring(ma_phieu_giao FROM 7)::bigint)
         FILTER (WHERE ma_phieu_giao ~ '^HT-GH-[0-9]+$'), 0) AS n FROM giao_hang`));
      let stt = Number(n);
      for (const [don, ds] of theoDon) {
        stt += 1;
        const ma = `HT-GH-${stt < 100000 ? String(stt).padStart(5, '0') : stt}`;
        /* eslint-disable no-await-in-loop */
        const { rows: [gh] } = await client.query(mot(`INSERT INTO giao_hang (ma_phieu_giao, don_hang_id, ngay_giao, trang_thai, ghi_chu, created_date, created_by)
           VALUES ($1, $2, ($3::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'DA_GIAO', $4, $3, $5) RETURNING id`),
        [ma, don || null, tg, ghiChu, actorId]);
        for (const x of ds) {
          for (const [ng, sl] of [['KCS', x.gKcs], ['SUA', x.gSua]]) {
            if (sl <= 0) continue;
            await client.query(mot(`INSERT INTO giao_hang_tem (giao_hang_id, tem_id, nguon, so_luong_giao, ghi_chu, created_date, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`), [gh.id, x.id, ng, sl, ghiChu, tg, actorId]);
          }
        }
        const tongSl = ds.reduce((s, x) => s + x.gKcs + x.gSua, 0);
        await client.query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
           VALUES ('giao_hang', $1, 'XAC_NHAN_GIAO', $2::jsonb, $3, $4, $3)`), [String(gh.id), JSON.stringify({
          ma_phieu_giao: ma, so_tem: ds.length, tong_sl: tongSl, nguon,
          tems: ds.map((x) => ({ ma_tem: x.ma_tem, so_luong_giao: x.gKcs + x.gSua })),
        }), actorId, tg]);
        /* eslint-enable no-await-in-loop */
        phieu.push(ma);
      }
    }

    // 5. Sổ cái tem (số mới đã tính, khóa FOR UPDATE ở trên) + tích giao + trạng thái.
    for (const x of viec) {
      const giao = x.gKcs + x.gSua > 0;
      // eslint-disable-next-line no-await-in-loop
      await client.query(mot(`UPDATE tem SET sl_kcs_dat = $2, sl_sua_dat = $3, sl_oqc_dat = $4, sl_oqc_dat_sua = $5, sl_da_giao = $6,
         sl_da_giao_sua = $7, trang_thai = $8,
         tg_tich_giao = CASE WHEN NOT da_tich_giao AND $9 THEN $10 ELSE tg_tich_giao END,
         nguoi_tich_giao_id = CASE WHEN NOT da_tich_giao AND $9 THEN $11 ELSE nguoi_tich_giao_id END,
         da_tich_giao = da_tich_giao OR $9, updated_by = $11, updated_date = $10 WHERE id = $1`),
      [x.id, x.n.sl_kcs_dat, x.n.sl_sua_dat, x.n.sl_oqc_dat, x.n.sl_oqc_dat_sua, x.n.sl_da_giao, x.n.sl_da_giao_sua, x.ttMoi,
        giao, tg, actorId]);
    }

    // 6. Cờ trả về của tem đã đi tiếp ⇒ đã xử lý.
    await client.query(mot(`UPDATE qc_tra_ve SET da_xu_ly = true, updated_by = $2, updated_date = $3
       WHERE NOT da_xu_ly AND tem_id = ANY($1::uuid[])`), [ids, actorId, tg]);

    // 7. Đợt vải sang trạm giao (như script): mọi lệnh sống đã HOAN_TAT, mọi tem sống đã giao / loại, release đủ SL vải.
    const lenhIds = [...new Set(viec.map((x) => x.lenh_id).filter(Boolean))];
    const { rows: dots } = await client.query(mot(`SELECT dv.id, dv.ma_dot_vai, dv.phan_in_id, dv.so_luong_vai_ve,
         (tt.id IS NOT NULL) AS co_dong, tt.tram_id AS tram_cu, tt.tg_vao AS tg_vao_cu, g.id AS tram_giao
       FROM dot_vai_ve dv
       JOIN LATERAL (SELECT t.id, t.thu_tu FROM tram t JOIN workflow_version wv ON wv.id = t.workflow_version_id AND wv.la_hien_hanh
                      WHERE t.ma_tram = 'DONE_DELIVERY' LIMIT 1) g ON true
       LEFT JOIN ton_tram tt ON tt.dot_vai_ve_id = dv.id LEFT JOIN tram tr ON tr.id = tt.tram_id
      WHERE dv.trang_thai NOT IN ('DA_GOP', 'DA_HUY') AND COALESCE(tr.thu_tu, 0) < g.thu_tu
        AND EXISTS (SELECT 1 FROM lenh_sx_dot_vai l WHERE l.dot_vai_ve_id = dv.id AND l.lenh_san_xuat_id = ANY($1::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id
                         WHERE l.dot_vai_ve_id = dv.id AND ls.trang_thai NOT IN ('HUY', 'HOAN_TAT'))
        AND NOT EXISTS (SELECT 1 FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id AND ls.trang_thai <> 'HUY'
                          JOIN phieu_san_xuat ps ON ps.lenh_san_xuat_id = ls.id
                          JOIN tem t ON t.phieu_san_xuat_id = ps.id AND t.trang_thai <> 'HUY'
                         WHERE l.dot_vai_ve_id = dv.id AND t.trang_thai NOT IN ('DA_GIAO', 'LOAI', 'DA_TACH'))
        AND COALESCE((SELECT sum(l.so_luong) FROM lenh_sx_dot_vai l JOIN lenh_san_xuat ls ON ls.id = l.lenh_san_xuat_id
                       WHERE l.dot_vai_ve_id = dv.id AND ls.trang_thai <> 'HUY'), 0) >= COALESCE(dv.so_luong_vai_ve, 0)`), [lenhIds]);
    for (const d of dots) {
      /* eslint-disable no-await-in-loop */
      await client.query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
         VALUES ('ton_tram', $1, '${HD}', $2::jsonb, $3::jsonb, $4, $5, $4)`), [String(d.id),
        JSON.stringify({ co_dong: d.co_dong, tram_id: d.tram_cu, tg_vao: d.tg_vao_cu }),
        JSON.stringify({ nguon, ma_dot_vai: d.ma_dot_vai, tram: 'DONE_DELIVERY' }), actorId, tg]);
      await client.query(mot(`INSERT INTO ton_tram (phan_in_id, dot_vai_ve_id, tram_id, so_luong, tg_vao, created_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $5, $6) ON CONFLICT (dot_vai_ve_id) WHERE dot_vai_ve_id IS NOT NULL
         DO UPDATE SET tram_id = EXCLUDED.tram_id, tg_vao = EXCLUDED.tg_vao, updated_by = EXCLUDED.created_by, updated_date = EXCLUDED.created_date`),
      [d.phan_in_id, d.id, d.tram_giao, d.so_luong_vai_ve, tg, actorId]);
      /* eslint-enable no-await-in-loop */
    }

    return {
      nguon, ma_tem: kh.goc.ma_tem, so_tem: viec.length, ...kh.seLam, phieu_giao: phieu,
      dot_sang_giao: dots.map((d) => d.ma_dot_vai), lenhIds,
    };
  });
  sockets.emit('quality:updated', { temId: temGocId, stage: 'DON_DEN_GIAO' });
  sockets.emit('delivery:updated', { stage: 'DON_DEN_GIAO' });
  sockets.emit('dashboard:refresh', {});
  kq.lenhIds.forEach((lenhId) => sockets.emit('workflow:updated', { lenhId, stage: 'DONE_DELIVERY' }));
  delete kq.lenhIds;
  return kq;
}

// DANH SÁCH LƯỢT DỌN CHƯA HOÀN TÁC (mới trước) — tab "Hoàn tác dọn tem".
async function dsLuot({ tim = '', soNgay = 30 } = {}) {
  const ngay = Math.min(Math.max(Number(soNgay) || 30, 1), 365);
  const { rows } = await query(mot(`SELECT a.gia_tri_moi->>'nguon' AS nguon, min(a.thoi_gian) AS thoi_gian,
       max(a.gia_tri_moi->>'ma_tem_goc') AS ma_tem, max(a.gia_tri_moi->>'ly_do') AS ly_do,
       string_agg(a.gia_tri_moi->>'ma', ', ' ORDER BY a.gia_tri_moi->>'ma') AS ma_cac_tem, count(*)::int AS so_tem,
       sum((a.gia_tri_moi->>'kcs_dat')::int)::int AS kcs_dat, sum((a.gia_tri_moi->>'sua_dat')::int)::int AS sua_dat,
       sum((a.gia_tri_moi->>'oqc_kcs')::int + (a.gia_tri_moi->>'oqc_sua')::int)::int AS oqc_dat,
       sum((a.gia_tri_moi->>'giao_kcs')::int + (a.gia_tri_moi->>'giao_sua')::int)::int AS giao,
       max(nd.ho_ten) AS nguoi
     FROM audit_log a LEFT JOIN nguoi_dung nd ON nd.id = a.nguoi_thuc_hien_id
    WHERE a.hanh_dong = '${HD}' AND a.ten_bang = 'tem' AND a.gia_tri_moi->>'nguon' LIKE '${TIEN_TO}%'
      AND a.thoi_gian >= CURRENT_TIMESTAMP - make_interval(days => $1)
      AND NOT EXISTS (SELECT 1 FROM audit_log b WHERE b.hanh_dong = '${HT}' AND b.gia_tri_moi->>'audit_goc' = a.id::text)
    GROUP BY a.gia_tri_moi->>'nguon' ORDER BY min(a.thoi_gian) DESC LIMIT 500`), [ngay]);
  const t = String(tim || '').trim().toLowerCase();
  const ds = t ? rows.filter((r) => `${r.ma_cac_tem} ${r.ly_do} ${r.nguoi}`.toLowerCase().includes(t)) : rows;
  if (!ds.length) return ds;
  // Phiếu giao của lượt.
  const { rows: ph } = await query(mot(`SELECT a.gia_tri_moi->>'nguon' AS nguon, string_agg(a.gia_tri_moi->>'ma_phieu_giao', ', ') AS phieu
     FROM audit_log a WHERE a.ten_bang = 'giao_hang' AND a.hanh_dong = 'XAC_NHAN_GIAO' AND a.gia_tri_moi->>'nguon' = ANY($1::text[])
     GROUP BY 1`), [ds.map((r) => r.nguon)]);
  const m = new Map(ph.map((r) => [r.nguon, r.phieu]));
  return ds.map((r) => ({ ...r, phieu_giao: m.get(r.nguon) || null }));
}

// HOÀN TÁC 1 LƯỢT (khuôn `rollback_chay_den_giao_*.sql`). Đối tượng bị đụng sau lượt dọn ⇒ 409, không làm gì.
async function hoanTac(nguon, lyDoVao, actorId) {
  const lyDo = String(lyDoVao || '').trim();
  if (!lyDo) throw new AppError('Nhập lý do hoàn tác', { status: 422, errorCode: 'NO_LY_DO' });
  if (!String(nguon || '').startsWith(TIEN_TO)) throw new AppError('Lượt dọn không hợp lệ', { status: 422, errorCode: 'SAI_LUOT' });
  const dauGhiChu = `[HỆ THỐNG · ${nguon}]`;
  const kq = await withTransaction(async (client) => {
    const { rows: a } = await client.query(mot(`SELECT a.id AS audit_id, a.ten_bang, a.id_ban_ghi, a.gia_tri_cu, a.gia_tri_moi FROM audit_log a
       WHERE a.hanh_dong = '${HD}' AND a.gia_tri_moi->>'nguon' = $1
         AND NOT EXISTS (SELECT 1 FROM audit_log b WHERE b.hanh_dong = '${HT}' AND b.gia_tri_moi->>'audit_goc' = a.id::text)`), [nguon]);
    const aTem = a.filter((x) => x.ten_bang === 'tem');
    if (!aTem.length) throw new AppError('Lượt dọn không còn gì để hoàn tác (đã hoàn tác?)', { status: 409, errorCode: 'DA_HOAN_TAC' });
    const temIds = aTem.map((x) => x.id_ban_ghi);
    await client.query('SELECT id FROM tem WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [temIds]);
    const { rows: tems } = await client.query(mot(`SELECT id::text AS id, ma_tem, trang_thai, sl_kcs_dat, sl_kcs_sua, sl_kcs_huy, sl_sua_dat,
       sl_oqc_dat, sl_oqc_dat_sua, sl_da_giao, sl_da_giao_sua FROM tem WHERE id = ANY($1::uuid[])`), [temIds]);
    const theoId = new Map(tems.map((t) => [t.id, t]));
    const lech = [];
    for (const x of aTem) {
      const t = theoId.get(x.id_ban_ghi);
      const sau = x.gia_tri_moi.sau || {};
      const khac = !t || t.trang_thai !== sau.trang_thai
        || ['sl_kcs_dat', 'sl_kcs_sua', 'sl_kcs_huy', 'sl_sua_dat', 'sl_oqc_dat', 'sl_oqc_dat_sua', 'sl_da_giao', 'sl_da_giao_sua']
          .some((k) => so(t[k]) !== so(sau[k]));
      if (khac) lech.push(t ? t.ma_tem : x.gia_tri_moi.ma);
    }
    const temPll = aTem.filter((x) => x.gia_tri_moi.tao_pll).map((x) => x.id_ban_ghi);
    const { rows: pll } = await client.query(mot(`SELECT p.id, t.ma_tem, (p.updated_date IS NOT NULL OR COALESCE(p.ghi_chu, '') NOT LIKE $2 || '%'
         OR EXISTS (SELECT 1 FROM phan_loai_loi_ct ct WHERE ct.phan_loai_loi_id = p.id)) AS bi_doi
       FROM phan_loai_loi p JOIN tem t ON t.id = p.tem_id WHERE p.tem_id = ANY($1::uuid[])`), [temPll, dauGhiChu]);
    pll.filter((p) => p.bi_doi).forEach((p) => lech.push(`${p.ma_tem} (phân loại lỗi đã sửa)`));
    const { rows: gh } = await client.query(mot(`SELECT gh.id, gh.ma_phieu_giao, gh.trang_thai, x.id AS audit_id FROM giao_hang gh
       JOIN audit_log x ON x.ten_bang = 'giao_hang' AND x.hanh_dong = 'XAC_NHAN_GIAO' AND x.id_ban_ghi = gh.id::text
      WHERE x.gia_tri_moi->>'nguon' = $1
        AND NOT EXISTS (SELECT 1 FROM audit_log b WHERE b.hanh_dong = '${HT}' AND b.gia_tri_moi->>'audit_goc' = x.id::text)
      FOR UPDATE OF gh`), [nguon]);
    gh.filter((g) => g.trang_thai !== 'DA_GIAO').forEach((g) => lech.push(`phiếu ${g.ma_phieu_giao} (${g.trang_thai})`));
    if (lech.length) {
      throw new AppError(`Không hoàn tác được — đã bị thao tác sau lượt dọn: ${lech.join(', ')}`, { status: 409, errorCode: 'DA_BI_DOI' });
    }
    const { rows: [{ tg }] } = await client.query('SELECT CURRENT_TIMESTAMP AS tg');

    // 1. Hủy xác nhận các lượt KCS / Sửa / OQC của lượt dọn (như `logCancelQc`).
    for (const bang of ['kcs', 'sua', 'oqc']) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
         SELECT '${bang}', z.id::text, 'HUY_XAC_NHAN', jsonb_build_object('tem_id', z.tem_id, 'ma_tem', t.ma_tem, 'ly_do', $3::text,
           'nguon', $4::text), $5, $6, $5
         FROM ${bang} z JOIN tem t ON t.id = z.tem_id
        WHERE z.tem_id = ANY($1::uuid[]) AND COALESCE(z.ghi_chu, '') LIKE $2 || '%'
          AND NOT EXISTS (SELECT 1 FROM audit_log h WHERE h.ten_bang = '${bang}' AND h.hanh_dong = 'HUY_XAC_NHAN' AND h.id_ban_ghi = z.id::text)`),
      [temIds, dauGhiChu, lyDo, `${nguon}_hoan_tac`, actorId, tg]);
    }
    // 2. Phiếu phân loại do lượt tạo ⇒ xóa · phiếu giao ⇒ HUY (giữ dòng giao_hang_tem làm vết, như Hủy phiếu giao).
    if (pll.length) await client.query('DELETE FROM phan_loai_loi WHERE id = ANY($1::uuid[])', [pll.map((p) => p.id)]);
    if (gh.length) {
      await client.query(`UPDATE giao_hang SET trang_thai = 'HUY', updated_by = $2, updated_date = $3 WHERE id = ANY($1::uuid[])`,
        [gh.map((g) => g.id), actorId, tg]);
    }
    // 3. Tem ⇒ số cũ (snapshot) · xe phơi mở lại · cờ trả về mở lại.
    for (const x of aTem) {
      const c = x.gia_tri_cu || {};
      /* eslint-disable no-await-in-loop */
      await client.query(mot(`UPDATE tem SET trang_thai = $2, sl_kcs_dat = $3, sl_sua_dat = $4, sl_oqc_dat = $5, sl_oqc_dat_sua = $6,
         sl_da_giao = $7, sl_da_giao_sua = $8, da_tich_giao = $9, tg_tich_giao = $10, nguoi_tich_giao_id = $11,
         updated_by = $12, updated_date = $13 WHERE id = $1`), [x.id_ban_ghi, c.trang_thai, so(c.sl_kcs_dat), so(c.sl_sua_dat),
        so(c.sl_oqc_dat), so(c.sl_oqc_dat_sua), so(c.sl_da_giao), so(c.sl_da_giao_sua), !!c.da_tich_giao, c.tg_tich_giao || null,
        c.nguoi_tich_giao_id || null, actorId, tg]);
      for (const xe of (Array.isArray(c.xe_dang_phoi) ? c.xe_dang_phoi : [])) {
        await client.query(`UPDATE tem_xe_phoi SET trang_thai = 'DANG_PHOI', tg_kt_phoi = $2, updated_by = $3, updated_date = $4 WHERE id = $1`,
          [xe.id, xe.tg_kt_phoi || null, actorId, tg]);
      }
      const qc = Array.isArray(c.qc_tra_ve) ? c.qc_tra_ve : [];
      if (qc.length) {
        await client.query('UPDATE qc_tra_ve SET da_xu_ly = false, updated_by = $2, updated_date = $3 WHERE id = ANY($1::uuid[]) AND da_xu_ly',
          [qc, actorId, tg]);
      }
      /* eslint-enable no-await-in-loop */
    }
    // 4. ton_tram ⇒ trạm + mốc cũ (trước đó chưa có dòng ⇒ xóa).
    for (const x of a.filter((z) => z.ten_bang === 'ton_tram')) {
      const c = x.gia_tri_cu || {};
      /* eslint-disable no-await-in-loop */
      if (c.co_dong) {
        await client.query('UPDATE ton_tram SET tram_id = $2, tg_vao = $3, updated_by = $4, updated_date = $5 WHERE dot_vai_ve_id = $1',
          [x.id_ban_ghi, c.tram_id, c.tg_vao || null, actorId, tg]);
      } else {
        await client.query('DELETE FROM ton_tram WHERE dot_vai_ve_id = $1', [x.id_ban_ghi]);
      }
      /* eslint-enable no-await-in-loop */
    }
    // 5. Đánh dấu đã hoàn tác từng dòng audit gốc (tem · ton_tram · phiếu giao).
    const danh = [...a.map((x) => [x.ten_bang, x.id_ban_ghi, x.audit_id]), ...gh.map((g) => ['giao_hang', String(g.id), g.audit_id])];
    for (const [bang, idBg, goc] of danh) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(mot(`INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
         VALUES ($1, $2, '${HT}', $3::jsonb, $4, $5, $4)`),
      [bang, idBg, JSON.stringify({ nguon: `${nguon}_hoan_tac`, audit_goc: String(goc), ly_do: lyDo }), actorId, tg]);
    }
    // 6. Tem công đoạn kia bị ẩn do lượt dọn (06/12/2026) ⇒ xét lại (đợt không còn lượt KCS sống nào ⇒ nhả về KCS).
    const nha = await anKcs.xetLaiTx(client, { nguon, actorId, lyDo: `Hoàn tác dọn tem: ${lyDo}` });
    return { nguon, so_tem: aTem.length, phieu_giao_huy: gh.map((g) => g.ma_phieu_giao), phieu_phan_loai_xoa: pll.length,
      tem_nha_kcs: nha.map((t) => t.ma_tem) };
  });
  sockets.emit('quality:updated', { stage: 'HOAN_TAC_DON_DEN_GIAO' });
  sockets.emit('delivery:updated', { stage: 'HOAN_TAC_DON_DEN_GIAO' });
  sockets.emit('dashboard:refresh', {});
  return kq;
}

module.exports = { xemTruoc, donMot, dsLuot, hoanTac, keHoach, TIEN_TO };

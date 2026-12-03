'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// ĐƯA TEM "OQC TRẢ VỀ" ĐANG NẰM Ở PHÂN LOẠI LỖI VỀ LẠI KCS (03/12/2026, người dùng: "OQC trả về sửa lại là trả về lại ở trang KCS
//   … KCS tích lại, phân lỗi lại, nếu có sửa thì qua sửa").
// Từ 02/12 (bản 557eaad) tới bản này, OQC trả về nguồn KCS đi THẲNG Phân loại lỗi (cờ `qc_tra_ve` 'OQC_PLL'):
//   (a) `returnOqcToKcs` / `returnOqcTemConKcs` bản 02/12: sổ cái `sl_kcs_dat −= x`, `sl_kcs_sua += x`; lượt KCS `so_luong_dat −= x`,
//       `so_luong_loi += x` (kiểm giữ) — vết `kcs` · `OQC_TRA_VE_PLL` {sang_hu: x, tem_id}.
//   (b) script `chuyenTraVeKcsSangPll` (02/12 23:43, 16 tem của luồng về KCS cũ): sổ cái `sl_kcs_sua += Σ(x + y)`; lượt `kiem += x+y`,
//       `loi += x+y` — vết `tem` · `CHUYEN_TRA_VE_KCS_PLL`; x / y = `tra_dat` / `tra_hu` ở vết `kcs` · `OQC_TRA_VE_KCS` lúc trả về.
// Đưa về ĐÚNG trạng thái như luồng mới (`quality.service returnOqcToKcs` 03/12 — phần ĐẠT bị trả về nằm ở CHƯA KIỂM):
//   · sổ cái: `sl_kcs_sua −= Σx` ⇒ `con_kcs` += Σx ⇒ tem về màn KCS (khối "OQC trả về").
//   · từng lượt KCS: `so_luong_kiem −= x`, `so_luong_loi −= x` (đạt giữ phần đã trừ) = đúng như `dieuChinhKcsSauTraVe` đã làm; lượt về 0
//     ⇒ tự hủy (`HUY_XAC_NHAN` nguon OQC_TRA_VE_KCS) — lượt KCS kiểm lại dùng lại IDMES của nó. Vết `kcs` · `OQC_TRA_VE_KCS`.
//   · phần y (hư của tem sửa từng bị tự hủy ở luồng cũ, script (b) đã trả về hư) GIỮ là hư — luồng mới không tự hủy tem sửa.
//   · cờ: 'OQC_PLL' chưa xử lý ⇒ đã xử lý; chép thành 'OQC' (giữ lý do / người / giờ trả về) ⇒ khối "OQC trả về" ở KCS + badge
//     "Đã xác nhận lại" ở OQC + lịch sử QC trả về.
//   · vết `tem` · `CHUYEN_TRA_VE_PLL_KCS` (số cũ để hoàn tác) · sau commit gửi lại Sh6 từng lượt còn sống (cùng IDMES).
// BỎ QUA (không đoán): tem hủy · không tìm được vết số · lượt bị hủy / thiếu số · phần sửa đã nhận / đã sửa lấn vào phần trả về ·
//   phiếu phân loại đã gồm phần trả về.
// ─────────────────────────────────────────────────────────────────────────────

const { query, withTransaction } = require('../../config/db');
const repo = require('./quality.repository');
const kiemPhamErp = require('./kiemPhamErp');

const NGUON = 'script_tra_ve_pll_ve_kcs_0312';
const n = (v) => Number(v) || 0;

// Tem còn cờ 'OQC_PLL' chưa xử lý (cờ luôn nằm trên tem gốc).
async function ungVien() {
  const { rows } = await query(
    `SELECT t.id AS tem_id, t.ma_tem, min(q.created_date) AS moc FROM qc_tra_ve q JOIN tem t ON t.id = q.tem_id
      WHERE q.loai = 'OQC_PLL' AND NOT q.da_xu_ly GROUP BY t.id, t.ma_tem ORDER BY min(q.created_date)`.replace(/\s+/g, ' '));
  return rows;
}

// Đọc + kiểm 1 tem (chạy được cả trên kết nối chỉ đọc). Trả { bo_qua } hoặc kế hoạch { tong, luot[], co[] }.
async function phanTich(run, temId) {
  const { rows: [t] } = await run(
    `SELECT t.id, t.ma_tem, t.trang_thai, t.sl_kcs_sua, t.sl_kcs_huy, t.sl_sua_dat, t.sl_sua_huy,
            COALESCE((to_jsonb(t)->>'sl_nhan_sua')::int, 0) AS sl_nhan_sua, ${repo.conKcsSql('t.')} AS con_kcs,
            (SELECT pl.sl_hu_luc_luu FROM phan_loai_loi pl WHERE pl.tem_id = t.id) AS sl_hu_phieu
       FROM tem t WHERE t.id = $1`.replace(/\s+/g, ' '), [temId]);
  if (!t) return { bo_qua: 'KHONG_CO_TEM' };
  const kq = { tem_id: temId, ma_tem: t.ma_tem };
  if (t.trang_thai === 'HUY') return { ...kq, bo_qua: 'TEM_HUY' };
  const { rows: co } = await run(
    `SELECT id, created_date FROM qc_tra_ve WHERE loai = 'OQC_PLL' AND tem_id = $1 AND NOT da_xu_ly
      ORDER BY created_date`.replace(/\s+/g, ' '), [temId]);
  if (!co.length) return { ...kq, bo_qua: 'KHONG_CON_CO' };
  const moc = co[0].created_date;
  const theoLuot = new Map();
  const cong = (id, x) => { if (n(x) > 0) theoLuot.set(String(id), (theoLuot.get(String(id)) || 0) + n(x)); };
  // (a) OQC trả thẳng Phân loại lỗi (02–03/12).
  const { rows: va } = await run(
    `SELECT a.id_ban_ghi AS kcs_id, COALESCE((a.gia_tri_moi->>'sang_hu')::int, 0) AS x FROM audit_log a
      WHERE a.ten_bang = 'kcs' AND a.hanh_dong = 'OQC_TRA_VE_PLL' AND a.gia_tri_moi->>'tem_id' = $1
        AND a.thoi_gian >= $2::timestamptz - interval '1 minute'`.replace(/\s+/g, ' '), [String(temId), moc]);
  va.forEach((v) => cong(v.kcs_id, v.x));
  // (b) Script 02/12 chuyển luồng về KCS cũ sang Phân loại lỗi — số đạt bị trả về = `tra_dat` của các lần trả về cũ (trước lúc chuyển).
  const { rows: [cv] } = await run(
    `SELECT max(thoi_gian) AS tg FROM audit_log WHERE ten_bang = 'tem' AND id_ban_ghi = $1 AND hanh_dong = 'CHUYEN_TRA_VE_KCS_PLL'`
      .replace(/\s+/g, ' '), [String(temId)]);
  if (cv && cv.tg) {
    const { rows: vb } = await run(
      `SELECT a.id_ban_ghi AS kcs_id, COALESCE((a.gia_tri_moi->>'tra_dat')::int, 0) AS x FROM audit_log a
        WHERE a.ten_bang = 'kcs' AND a.hanh_dong = 'OQC_TRA_VE_KCS' AND a.gia_tri_moi->>'tem_id' = $1
          AND a.thoi_gian >= $2::timestamptz - interval '1 minute' AND a.thoi_gian <= $3::timestamptz`.replace(/\s+/g, ' '),
      [String(temId), moc, cv.tg]);
    vb.forEach((v) => cong(v.kcs_id, v.x));
  }
  const tong = [...theoLuot.values()].reduce((s, x) => s + x, 0);
  if (tong <= 0) return { ...kq, bo_qua: 'KHONG_RO_SO_TRA_VE' };
  // Phần sửa đã nhận / đã sửa không được lấn vào phần đưa về KCS; phiếu phân loại không được đã gồm phần đó.
  const huSau = n(t.sl_kcs_sua) + n(t.sl_kcs_huy) - tong;
  if (n(t.sl_kcs_sua) - tong < Math.max(n(t.sl_nhan_sua), n(t.sl_sua_dat) + n(t.sl_sua_huy))) {
    return { ...kq, bo_qua: 'DA_NHAN_SUA_PHAN_TRA_VE', tong, sl_kcs_sua: n(t.sl_kcs_sua), sl_nhan_sua: n(t.sl_nhan_sua) };
  }
  if (t.sl_hu_phieu != null && n(t.sl_hu_phieu) > huSau) return { ...kq, bo_qua: 'PHIEU_DA_GOM_PHAN_TRA_VE', tong };
  const luot = [];
  for (const [kcsId, so] of theoLuot) {
    // eslint-disable-next-line no-await-in-loop
    const { rows: [l] } = await run(
      `SELECT x.id, x.so_luong_kiem, x.so_luong_dat, x.so_luong_loi, x.so_luong_huy, x.ket_qua,
              NOT ${repo.notCancelledQc('x', 'kcs')} AS da_huy FROM kcs x WHERE x.id = $1::uuid`.replace(/\s+/g, ' '), [kcsId]);
    if (!l) return { ...kq, bo_qua: 'KHONG_CO_LUOT' };
    if (l.da_huy) return { ...kq, bo_qua: 'LUOT_DA_HUY' };
    if (n(l.so_luong_loi) < so || n(l.so_luong_kiem) < so) return { ...kq, bo_qua: 'LUOT_THIEU_SO', luot_id: kcsId, so };
    luot.push({ id: kcsId, so, kiem: n(l.so_luong_kiem), dat: n(l.so_luong_dat), loi: n(l.so_luong_loi), huy: n(l.so_luong_huy), ket_qua: l.ket_qua });
  }
  return { ...kq, tong, con_kcs: n(t.con_kcs), sl_kcs_sua: n(t.sl_kcs_sua), luot, co: co.map((c) => c.id) };
}

// Áp dụng cho 1 tem trong transaction (khóa tem, phân tích lại có khóa). Trả kế hoạch đã áp (+ `luot[].da_huy`) hoặc { bo_qua }.
async function chuyenMotTem(temId, actorId) {
  return withTransaction(async (client) => {
    await client.query('SELECT id FROM tem WHERE id = $1 FOR UPDATE', [temId]);
    const p = await phanTich(client.query.bind(client), temId);
    if (p.bo_qua) return p;
    const lyDo = 'OQC trả về — đưa từ Phân loại lỗi về lại KCS kiểm lại (03/12/2026)';
    for (const l of p.luot) {
      const moi = { so_luong_kiem: l.kiem - l.so, so_luong_dat: l.dat, so_luong_loi: l.loi - l.so };
      l.da_huy = moi.so_luong_kiem <= 0;
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `UPDATE kcs SET so_luong_kiem = $2, so_luong_loi = $3, ket_qua = CASE WHEN $3 > 0 OR so_luong_huy > 0 THEN 'CO_LOI' ELSE 'DAT' END,
           updated_by = $4, updated_date = CURRENT_TIMESTAMP WHERE id = $1`.replace(/\s+/g, ' '),
        [l.id, moi.so_luong_kiem, moi.so_luong_loi, actorId]);
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
         VALUES ('kcs', $1, 'OQC_TRA_VE_KCS', $2::jsonb, $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
        [String(l.id), JSON.stringify({ so_luong_kiem: l.kiem, so_luong_dat: l.dat, so_luong_loi: l.loi }),
          JSON.stringify({ ...moi, tem_id: temId, ma_tem: p.ma_tem, tra_dat: 0, tra_hu: 0, tu_pll: l.so, ly_do: lyDo,
            huy_luot: l.da_huy, nguon: NGUON }), actorId]);
      if (l.da_huy) {
        // eslint-disable-next-line no-await-in-loop
        await client.query(
          `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
           VALUES ('kcs', $1, 'HUY_XAC_NHAN', $2::jsonb, $3, clock_timestamp(), $3)`.replace(/\s+/g, ' '),
          [String(l.id), JSON.stringify({ tem_id: temId, ma_tem: p.ma_tem, nguon: 'OQC_TRA_VE_KCS', tu_dong: true,
            ly_do: `OQC trả về KCS — kiểm lại (${NGUON})` }), actorId]);
      }
    }
    await client.query(
      'UPDATE tem SET sl_kcs_sua = sl_kcs_sua - $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
      [temId, p.tong, actorId]);
    await client.query('UPDATE qc_tra_ve SET da_xu_ly = true, updated_date = CURRENT_TIMESTAMP WHERE id = ANY($1::uuid[])', [p.co]);
    const { rows: moi } = await client.query(
      `INSERT INTO qc_tra_ve (loai, tem_id, checklist_list, ly_do, created_by, created_date)
       SELECT 'OQC', tem_id, checklist_list, ly_do, created_by, created_date FROM qc_tra_ve WHERE id = ANY($1::uuid[])
       RETURNING id`.replace(/\s+/g, ' '), [p.co]);
    await repo.recomputeTemStageMany(client, [temId], actorId);
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('tem', $1, 'CHUYEN_TRA_VE_PLL_KCS', $2::jsonb, $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
      [String(temId),
        JSON.stringify({ sl_kcs_sua: p.sl_kcs_sua, con_kcs: p.con_kcs, co_pll: p.co,
          luot: p.luot.map((l) => ({ id: l.id, kiem: l.kiem, dat: l.dat, loi: l.loi, ket_qua: l.ket_qua })) }),
        JSON.stringify({ ma_tem: p.ma_tem, sl_kcs_sua: p.sl_kcs_sua - p.tong, so: p.tong, co_oqc: moi.map((r) => r.id),
          luot_huy: p.luot.filter((l) => l.da_huy).map((l) => l.id), nguon: NGUON }),
        actorId]);
    return p;
  });
}

// Chạy cho mọi ứng viên. `chayThat` false ⇒ chỉ phân tích (không ghi, không gửi ERP).
async function chayHet({ chayThat = false, actorId = null, guiErp = true } = {}) {
  const ds = await ungVien();
  const out = [];
  for (const u of ds) {
    // eslint-disable-next-line no-await-in-loop
    const p = chayThat ? await chuyenMotTem(u.tem_id, actorId) : await phanTich(query, u.tem_id);
    const dong = { ma_tem: u.ma_tem, bo_qua: p.bo_qua || null, so: p.tong || 0, so_luot: (p.luot || []).length, erp: [] };
    if (chayThat && !p.bo_qua && guiErp) {
      for (const l of p.luot) {
        if (l.da_huy) { dong.erp.push('lượt tự hủy — KCS kiểm lại dùng lại IDMES'); continue; }
        // eslint-disable-next-line no-await-in-loop
        const r = await kiemPhamErp.guiLaiTheoLuot(l.id, actorId).catch((e) => ({ ok: false, error: e.message }));
        dong.erp.push(r && r.ok ? `OK ${r.id_mes || ''}` : `${r && r.bo_qua ? 'BỎ QUA' : 'LỖI'} ${(r && (r.error || r.ly_do)) || ''}`);
      }
    }
    if (chayThat && !p.bo_qua) {
      try { await require('../workflow/tracking.service').moveByTem(u.tem_id, 'KIEM', actorId); } catch (e) { /* chỉ đồng hồ SLA */ }
    }
    out.push(dong);
  }
  return out;
}

module.exports = { NGUON, ungVien, phanTich, chuyenMotTem, chayHet };

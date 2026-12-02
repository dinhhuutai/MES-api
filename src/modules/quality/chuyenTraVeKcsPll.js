'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// CHUYỂN TEM "OQC TRẢ VỀ KCS" THEO LUỒNG CŨ SANG PHÂN LOẠI LỖI (02/12/2026, người dùng: "sao vẫn còn những tem OQC trả về nhưng
//   nằm ở KCS — vẫn để label là trả về KCS nhưng nó sẽ vào phân loại lỗi").
// Tem bị trả về TRƯỚC bản 557eaad còn cờ `qc_tra_ve` 'OQC' chưa xử lý: luồng cũ đã trừ `sl_kcs_dat` (hàng nằm ở `con_kcs`, màn KCS)
//   + trừ lượt KCS cũ tại chỗ (`dieuChinhKcsSauTraVe`, vết `kcs` · `OQC_TRA_VE_KCS` {tra_dat, tra_hu}; lượt về 0 ⇒ tự hủy
//   `HUY_XAC_NHAN` nguon OQC_TRA_VE_KCS). Đưa về ĐÚNG trạng thái như luồng mới (`quality.service returnOqcToKcs`):
//   · sổ cái: `sl_kcs_sua += Σ tra_dat` (con_kcs giảm đúng số đó ⇒ tem rời KCS, thành hư chờ phân loại)
//   · từng lượt KCS bị trừ: `so_luong_kiem += x`, `so_luong_loi += x` (đạt giữ phần đã trừ) ⇒ lượt = "đạt → hư" như `kcsDatSangHuSauTraVe`;
//     lượt đã tự hủy ⇒ bỏ dấu hủy (`boDauHuyQcTx` → `HUY_XAC_NHAN_DA_MO` + `MO_LAI_XAC_NHAN`, như Mở lại xác nhận KCS)
//   · cờ: 'OQC' ⇒ đã xử lý; chép sang 'OQC_PLL' (giữ lý do / người / giờ trả về) ⇒ khối "OQC trả về KCS — phân loại lại".
//   · vết `tem` · `CHUYEN_TRA_VE_KCS_PLL` (số cũ để hoàn tác) · sau commit gửi lại Sh6 từng lượt (cùng IDMES — `guiLaiTheoLuot`).
//   · lần trả về có TỰ HỦY TEM SỬA (`tra_hu` > 0): phần hư đó cũng về lại hư chờ phân loại + vết `MO_TEM_SUA` đóng lần hủy.
// BỎ QUA (không đoán): tem hủy · KCS đã ghi lượt mới sau lúc trả về · lượt bị hủy tay · tem sửa đã mở lại tay / lần hủy hạ phần
//   đã nhận sửa / Σ tra_hu lệch SL tự hủy · không tìm được vết số trả về · `con_kcs` không đủ.
// ─────────────────────────────────────────────────────────────────────────────

const { query, withTransaction } = require('../../config/db');
const repo = require('./quality.repository');
const kiemPhamErp = require('./kiemPhamErp');

const NGUON = 'script_chuyen_tra_ve_kcs_pll_0212';
const n = (v) => Number(v) || 0;

// Tem còn cờ 'OQC' chưa xử lý (tem gốc — cờ luôn nằm trên tem gốc).
async function ungVien() {
  const { rows } = await query(
    `SELECT t.id AS tem_id, t.ma_tem, min(q.created_date) AS moc FROM qc_tra_ve q JOIN tem t ON t.id = q.tem_id
      WHERE q.loai = 'OQC' AND NOT q.da_xu_ly GROUP BY t.id, t.ma_tem ORDER BY min(q.created_date)`.replace(/\s+/g, ' '));
  return rows;
}

// Đọc + kiểm 1 tem (chạy được cả trên kết nối chỉ đọc). Trả { bo_qua } hoặc kế hoạch { tong, luot[], co[] }.
async function phanTich(run, temId) {
  const { rows: [t] } = await run(
    `SELECT t.id, t.ma_tem, t.trang_thai, t.sl_kcs_sua, ${repo.conKcsSql('t.')} AS con_kcs FROM tem t WHERE t.id = $1`.replace(/\s+/g, ' '),
    [temId]);
  if (!t) return { bo_qua: 'KHONG_CO_TEM' };
  const kq = { tem_id: temId, ma_tem: t.ma_tem };
  if (t.trang_thai === 'HUY') return { ...kq, bo_qua: 'TEM_HUY' };
  const { rows: co } = await run(
    `SELECT id, ly_do, created_by, created_date FROM qc_tra_ve WHERE loai = 'OQC' AND tem_id = $1 AND NOT da_xu_ly
      ORDER BY created_date`.replace(/\s+/g, ' '), [temId]);
  if (!co.length) return { ...kq, bo_qua: 'KHONG_CON_CO' };
  const moc = co[0].created_date;
  const { rows: [sau] } = await run(
    `SELECT count(*)::int AS c FROM kcs x WHERE x.tem_id = $1 AND x.created_date > $2::timestamptz
       AND ${repo.notCancelledQc('x', 'kcs')}`.replace(/\s+/g, ' '), [temId, moc]);
  if (sau.c > 0) return { ...kq, bo_qua: 'KCS_DA_KIEM_LAI' };
  const { rows: vet } = await run(
    `SELECT a.id_ban_ghi AS kcs_id, COALESCE((a.gia_tri_moi->>'tra_dat')::int, 0) AS x,
            COALESCE((a.gia_tri_moi->>'tra_hu')::int, 0) AS y
       FROM audit_log a WHERE a.ten_bang = 'kcs' AND a.hanh_dong = 'OQC_TRA_VE_KCS' AND a.gia_tri_moi->>'tem_id' = $1
        AND a.thoi_gian >= $2::timestamptz - interval '1 minute' ORDER BY a.thoi_gian`.replace(/\s+/g, ' '), [String(temId), moc]);
  // Lần trả về kiểu cũ có TỰ HỦY TEM SỬA (hư KCS ghi trước đó quay về chờ KCS — vết `tem` · `HUY_TEM_SUA` tu_dong, da_cong_huy
  //   false; lượt KCS bị trừ `tra_hu`): phần đó cũng về lại HƯ chờ phân loại ⇒ cộng vào cùng số của lượt, đóng lần hủy bằng 1 dòng
  //   `MO_TEM_SUA` (tab "Mở lại tem sửa" không cộng lần nữa). Chỉ làm khi Σ tra_hu = Σ SL các lần tự hủy đó, tem sửa chưa bị mở lại
  //   tay và lần hủy không hạ phần đã nhận sửa.
  const tongY = vet.reduce((s, v) => s + n(v.y), 0);
  let temSua = [];
  if (tongY > 0) {
    const { rows: ts } = await run(
      `SELECT id, hanh_dong, gia_tri_moi FROM audit_log WHERE ten_bang = 'tem' AND id_ban_ghi = $1
         AND hanh_dong IN ('HUY_TEM_SUA', 'MO_TEM_SUA') AND thoi_gian >= $2::timestamptz - interval '1 minute'
       ORDER BY thoi_gian`.replace(/\s+/g, ' '), [String(temId), moc]);
    if (ts.some((a) => a.hanh_dong === 'MO_TEM_SUA')) return { ...kq, bo_qua: 'TEM_SUA_DA_MO_LAI' };
    temSua = ts.filter((a) => a.gia_tri_moi && a.gia_tri_moi.tu_dong && !a.gia_tri_moi.da_cong_huy);
    if (temSua.some((a) => n(a.gia_tri_moi.d_nhan) !== 0)) return { ...kq, bo_qua: 'TEM_SUA_DA_NHAN' };
    const tongHuySua = temSua.reduce((s, a) => s + n(a.gia_tri_moi.sl), 0);
    if (tongHuySua !== tongY) return { ...kq, bo_qua: 'LECH_TEM_SUA', tra_hu: tongY, huy_sua: tongHuySua };
  }
  const theoLuot = new Map();
  vet.forEach((v) => theoLuot.set(v.kcs_id, (theoLuot.get(v.kcs_id) || 0) + n(v.x) + n(v.y)));
  const tong = [...theoLuot.values()].reduce((s, x) => s + x, 0);
  if (tong <= 0) return { ...kq, bo_qua: 'KHONG_RO_SO_TRA_VE' };
  if (n(t.con_kcs) < tong) return { ...kq, bo_qua: 'CON_KCS_THIEU', con_kcs: n(t.con_kcs), tong };
  const luot = [];
  for (const [kcsId, so] of theoLuot) {
    // eslint-disable-next-line no-await-in-loop
    const { rows: [l] } = await run(
      'SELECT id, so_luong_kiem, so_luong_dat, so_luong_loi, ket_qua FROM kcs WHERE id = $1', [kcsId]);
    if (!l) return { ...kq, bo_qua: 'KHONG_CO_LUOT' };
    // eslint-disable-next-line no-await-in-loop
    const { rows: huy } = await run(
      `SELECT id, gia_tri_moi->>'nguon' AS nguon FROM audit_log WHERE ten_bang = 'kcs' AND id_ban_ghi = $1
         AND hanh_dong = 'HUY_XAC_NHAN'`.replace(/\s+/g, ' '), [kcsId]);
    if (huy.some((h) => h.nguon !== 'OQC_TRA_VE_KCS')) return { ...kq, bo_qua: 'LUOT_BI_HUY_TAY' };
    luot.push({ id: kcsId, so, kiem: n(l.so_luong_kiem), dat: n(l.so_luong_dat), loi: n(l.so_luong_loi), ket_qua: l.ket_qua, tu_huy: huy.length > 0 });
  }
  return { ...kq, tong, tra_hu: tongY, con_kcs: n(t.con_kcs), sl_kcs_sua: n(t.sl_kcs_sua), luot, co: co.map((c) => c.id), moc,
    tem_sua_huy: temSua.map((a) => ({ id: a.id, sl: n(a.gia_tri_moi.sl) })) };
}

// Áp dụng cho 1 tem trong transaction (khóa tem, phân tích lại có khóa). Trả kế hoạch đã áp hoặc { bo_qua }.
async function chuyenMotTem(temId, actorId) {
  const kq = await withTransaction(async (client) => {
    await client.query('SELECT id FROM tem WHERE id = $1 FOR UPDATE', [temId]);
    const p = await phanTich(client.query.bind(client), temId);
    if (p.bo_qua) return p;
    const lyDo = 'OQC trả về KCS (luồng cũ) — chuyển sang Phân loại lỗi';
    for (const l of p.luot) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `UPDATE kcs SET so_luong_kiem = so_luong_kiem + $2, so_luong_loi = so_luong_loi + $2, ket_qua = 'CO_LOI',
           updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1`.replace(/\s+/g, ' '), [l.id, l.so, actorId]);
      if (l.tu_huy) {
        // eslint-disable-next-line no-await-in-loop
        const dau = await repo.boDauHuyQcTx(client, 'kcs', l.id);
        // eslint-disable-next-line no-await-in-loop
        await repo.logMoLaiQcTx(client, 'kcs', l.id, {
          tem_id: temId, ma_tem: p.ma_tem, ly_do: lyDo, huy_audit_id: dau ? dau.id : null, huy_luc: dau ? dau.thoi_gian : null,
          so: { dat: 0, sua: l.so, huy: 0, chenh: 0 }, tem_con_id: null, nguon: NGUON,
        }, actorId);
      }
    }
    await client.query(
      'UPDATE tem SET sl_kcs_sua = sl_kcs_sua + $2, updated_by = $3, updated_date = CURRENT_TIMESTAMP WHERE id = $1',
      [temId, p.tong, actorId]);
    if (p.tra_hu > 0) {
      // Đóng lần tự hủy tem sửa (phần hư đã cộng lại ở trên) — cùng khuôn vết "Mở lại tem sửa".
      await repo.logTemSuaMany(client, 'MO_TEM_SUA', [{ temId, payload: {
        ma_tem: p.ma_tem, ly_do: lyDo, sl: p.tra_hu, da_cong_huy: false, nguon: NGUON, huy_audit_ids: p.tem_sua_huy.map((a) => a.id),
      } }], actorId);
    }
    await client.query('UPDATE qc_tra_ve SET da_xu_ly = true, updated_date = CURRENT_TIMESTAMP WHERE id = ANY($1::uuid[])', [p.co]);
    const { rows: moi } = await client.query(
      `INSERT INTO qc_tra_ve (loai, tem_id, checklist_list, ly_do, created_by, created_date)
       SELECT 'OQC_PLL', tem_id, checklist_list, ly_do, created_by, created_date FROM qc_tra_ve WHERE id = ANY($1::uuid[])
       RETURNING id`.replace(/\s+/g, ' '), [p.co]);
    await repo.recomputeTemStageMany(client, [temId], actorId);
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_cu, gia_tri_moi, nguoi_thuc_hien_id, thoi_gian, created_by)
       VALUES ('tem', $1, 'CHUYEN_TRA_VE_KCS_PLL', $2::jsonb, $3::jsonb, $4, clock_timestamp(), $4)`.replace(/\s+/g, ' '),
      [String(temId),
        JSON.stringify({ sl_kcs_sua: p.sl_kcs_sua, con_kcs: p.con_kcs, co_oqc: p.co, tra_hu: p.tra_hu, tem_sua_huy: p.tem_sua_huy,
          luot: p.luot.map((l) => ({ id: l.id, kiem: l.kiem, dat: l.dat, loi: l.loi, ket_qua: l.ket_qua, tu_huy: l.tu_huy })) }),
        JSON.stringify({ ma_tem: p.ma_tem, sl_kcs_sua: p.sl_kcs_sua + p.tong, so: p.tong, co_pll: moi.map((r) => r.id), nguon: NGUON }),
        actorId]);
    return p;
  });
  return kq;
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
        // eslint-disable-next-line no-await-in-loop
        const r = await kiemPhamErp.guiLaiTheoLuot(l.id, actorId).catch((e) => ({ ok: false, error: e.message }));
        dong.erp.push(r && r.ok ? `OK ${r.id_mes || ''}` : `${r && r.bo_qua ? 'BỎ QUA' : 'LỖI'} ${(r && (r.error || r.ly_do)) || ''}`);
      }
    }
    out.push(dong);
  }
  return out;
}

module.exports = { NGUON, ungVien, phanTich, chuyenMotTem, chayHet };

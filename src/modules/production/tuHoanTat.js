'use strict';

// ─── TỰ CHẠY HOÀN TẤT LỆNH ĐÃ IN ĐỦ (23/12/2026, người dùng chốt) ────────────────────────────────────────────────────
// "Khi phần in đó in đủ hoặc dư, có cộng với SL thiếu hay hư rồi, thì cho tự động chạy hoàn tất luôn."
// Một phiếu ĐANG CHẠY được tự hoàn tất khi:
//   · đã in > 0 VÀ đã in + vải hư + vải thiếu ≥ SL release của LỆNH (mọi phiếu chưa hủy của lệnh; sổ `vai_huy` bỏ dòng gắn tem
//     đã HỦY; tem BTP trước KHÔNG tính là đã in — hàng còn phải in công đoạn cuối);
//   · lệnh lẫn số lượng + bổ sung cũng xét TỔNG (hàng bổ sung hay được in chung vào tem số lượng, không khai riêng);
//   · đã `TU_HOAN_TAT_PHUT` (mặc định 3) phút không in / hủy tem, không ghi vải hư — chừa chỗ sửa / hủy tem vừa in nhầm;
//   · không còn vải hư / thiếu CHỜ gắn vào tem kế tiếp (đóng phiếu là mất số chờ đó);
//   · phiếu CHƯA từng được mở lại bằng tay (`MO_LAI_LENH_SX`): người đã mở lại để in thêm thì người đóng.
// Đóng phiếu + ghi vết `CHAY_HOAN_TAT` (`tu_dong`) trong 1 transaction sau khi khóa lệnh + kiểm lại, rồi gọi đúng
//   `production.service.sauChayHoanTat` như nút tay (kích hoạt lệnh Ép ủi, báo socket).
// Chạy bằng job mỗi phút (không móc vào đường in tem): gom luôn lệnh cũ còn treo. CHỈ máy chủ
//   (`duocChayTrenMayNay` — máy dev trỏ DB từ xa không được ghi). Tắt: `TU_HOAN_TAT=false`.

const { query, withTransaction } = require('../../config/db');
const repo = require('./production.repository');

const PHUT = () => { const n = Number(process.env.TU_HOAN_TAT_PHUT); return Number.isFinite(n) && n >= 0 ? n : 3; };
const MOI_LUOT = 20;

// Điều kiện mức lệnh trên alias `ps` (phiếu) + `ls` (lệnh). `$1` = số phút chờ.
const DU_SQL = `ps.trang_thai = 'DANG_CHAY' AND ls.trang_thai = 'SAN_XUAT' AND so.da_in > 0
  AND so.release > 0 AND so.da_in + so.vai >= so.release
  AND GREATEST(ps.tg_bd, so.tem_cuoi, so.vai_cuoi) < now() - ($1::int * interval '1 minute')
  AND NOT EXISTS (SELECT 1 FROM audit_log m WHERE m.ten_bang = 'phieu_san_xuat' AND m.id_ban_ghi = ps.id::text AND m.hanh_dong = 'MO_LAI_LENH_SX')`;

async function nguonSql(them, sau = '') {
  const coTem = await repo.vaiHuyCoCotTem();
  return `SELECT ps.id AS phieu_id, ls.id AS lenh_id, ls.ma_lenh_san_xuat, so.release, so.da_in, so.vai
    FROM phieu_san_xuat ps JOIN lenh_san_xuat ls ON ls.id = ps.lenh_san_xuat_id
    CROSS JOIN LATERAL (SELECT
      COALESCE((SELECT sum(x.so_luong) FROM lenh_sx_dot_vai x WHERE x.lenh_san_xuat_id = ls.id), ls.so_luong_release, 0)::int AS release,
      (SELECT COALESCE(sum(v.so_luong), 0) FROM vai_huy v ${coTem ? 'LEFT JOIN tem tv ON tv.id = v.tem_id' : ''}
        WHERE v.lenh_san_xuat_id = ls.id ${coTem ? "AND tv.trang_thai IS DISTINCT FROM 'HUY'" : ''})::int AS vai,
      (SELECT max(v.created_date) FROM vai_huy v WHERE v.lenh_san_xuat_id = ls.id) AS vai_cuoi,
      tm.da_in, tm.tem_cuoi
      FROM (SELECT COALESCE(sum(t.so_luong) FILTER (WHERE t.trang_thai <> 'HUY' AND t.tem_goc_id IS NULL
                AND NOT COALESCE(t.btp_truoc, false)), 0)::int AS da_in,
              max(GREATEST(t.created_date, CASE WHEN t.trang_thai = 'HUY' THEN t.updated_date END)) AS tem_cuoi
              FROM phieu_san_xuat p JOIN tem t ON t.phieu_san_xuat_id = p.id
             WHERE p.lenh_san_xuat_id = ls.id AND p.trang_thai <> 'HUY') tm) so
    WHERE ${DU_SQL} ${them} ${sau}`.replace(/\s+/g, ' ');
}

// Đóng 1 phiếu — khóa lệnh, kiểm LẠI trong transaction. Trả dòng số khi đã đóng, null khi không còn đủ điều kiện.
async function dongMot(phieuId, lenhId) {
  const sql = await nguonSql('AND ps.id = $2');
  const kq = await withTransaction(async (client) => {
    await client.query('SELECT 1 FROM lenh_san_xuat WHERE id = $1 FOR UPDATE', [lenhId]);
    const r = (await client.query(sql, [PHUT(), phieuId])).rows[0];
    if (!r) return null;
    const cho = await repo.docVaiChoTem(phieuId, client);
    if (cho && (cho.huy > 0 || cho.thieu > 0)) return null;
    await repo.finishPhieu(phieuId, null, client);
    await client.query(
      `INSERT INTO audit_log (ten_bang, id_ban_ghi, hanh_dong, gia_tri_moi, thoi_gian) VALUES ('phieu_san_xuat', $1, 'CHAY_HOAN_TAT', $2::jsonb, CURRENT_TIMESTAMP)`,
      [String(phieuId), JSON.stringify({ ma_lenh: r.ma_lenh_san_xuat, da_in: r.da_in, vai_huy_thieu: r.vai, sl_release: r.release, tu_dong: true })]);
    return r;
  });
  if (kq) await require('./production.service').sauChayHoanTat(lenhId, null);
  return kq;
}

// Phiếu xét rồi mà chưa đóng được (còn vải chờ gắn, lỗi…) ⇒ nghỉ 30 phút, không chắn chỗ phiếu sau.
const _nghi = new Map();
const NGHI_MS = 30 * 60 * 1000;

async function quet() {
  const gio = Date.now();
  _nghi.forEach((t, id) => { if (gio - t > NGHI_MS) _nghi.delete(id); });
  const { rows } = await query(await nguonSql('AND NOT (ps.id = ANY($2::uuid[]))', `ORDER BY ps.tg_bd LIMIT ${MOI_LUOT}`), [PHUT(), [..._nghi.keys()]]);
  const xong = [];
  for (const r of rows) {
    try {
      const kq = await dongMot(r.phieu_id, r.lenh_id);
      if (kq) xong.push(kq); else _nghi.set(r.phieu_id, gio);
    } catch (e) {
      _nghi.set(r.phieu_id, gio);
      console.error(`[tu-hoan-tat] ✗ ${r.ma_lenh_san_xuat}: ${e.message}`);
    }
  }
  if (xong.length) {
    require('../../sockets').emit('dashboard:refresh', {});
    console.log(`[tu-hoan-tat] Tự chạy hoàn tất ${xong.length} lệnh: ${xong.map((x) => x.ma_lenh_san_xuat).join(', ')}`);
  }
  return xong;
}

// Máy chủ = DB cùng máy (IIS cũ: localhost) hoặc container `db` của docker compose (VPS).
function duocChayTrenMayNay() {
  if (process.env.TU_HOAN_TAT === 'true') return true;
  return ['localhost', '127.0.0.1', '::1', 'db'].includes(String(process.env.PGHOST || '').toLowerCase());
}

let _dang = false;
function startTuHoanTatJob() {
  if (process.env.TU_HOAN_TAT === 'false') { console.log('[tu-hoan-tat] TẮT (TU_HOAN_TAT=false)'); return; }
  if (!duocChayTrenMayNay()) { console.log('[tu-hoan-tat] Không chạy — DB ở máy khác (đặt TU_HOAN_TAT=true nếu đây đúng là máy chủ)'); return; }
  const chay = async () => {
    if (_dang) return;
    _dang = true;
    try { await quet(); } catch (e) { console.warn('[tu-hoan-tat] Bỏ qua lượt quét:', e.message); } finally { _dang = false; }
  };
  setTimeout(chay, 45 * 1000);
  setInterval(chay, 60 * 1000);
  console.log(`[tu-hoan-tat] Tự chạy hoàn tất lệnh in đủ (gồm vải hư + thiếu), sau ${PHUT()} phút không in thêm`);
}

module.exports = { startTuHoanTatJob, quet, dongMot };

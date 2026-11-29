'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI BÙ PHIẾU IN TEM (SF0) CHO TEM "MẤT LƯỢT" — 29/11/2026.
//   Ca thật 28/11 21:21–21:23 (ERP chậm / timeout): tem 152608088055 · 056 · 057 đã cấp IDMES 611281162 · 163 · 164 (lỗ trong
//   dãy IDMES giữa tem 054 = 161 và 058 = 165) nhưng KHÔNG có dòng Lịch sử API nào (cả thành công lẫn lỗi) ⇒ hàng đợi tự
//   gửi lại không thấy, nút "Gửi lại ERP" không có dòng để bấm, Sửa tem cũng không gửi (chờ dòng SF0 mãi).
//   ⇒ Gửi SF0 qua API ERP với ĐÚNG IDMES đã cấp lúc in (proc ghi đè theo Soctcu = IDMES ⇒ nếu ERP đã nhận lượt cũ thì
//   chỉ ghi đè, KHÔNG đẻ phiếu 2) và ghi dòng Lịch sử API như lượt thường (từ đó Sửa tem / Hủy / Gửi lại chạy bình thường).
//   Thân dựng y như nút "Gửi lại ERP" (`caidatapi/guiLai`): SL hiện tại của tem · hủy / thiếu theo sổ gắn tem · phân công lúc in.
//
// CÁCH CHẠY (thư mục backend):
//     node src/scripts/guiBuSf0MatLuot.js --tem=152608088055:611281162 --tem=152608088056:611281163 --tem=152608088057:611281164
//         ⇒ CHẠY THỬ: chỉ đọc DB MES, in thân sẽ gửi — không gọi ERP, không ghi gì.
//     … thêm --chay  ⇒ gửi thật + ghi Lịch sử API.
// ⚠ In PGHOST / PGDATABASE ở đầu — `.env` backend đang trỏ PRODUCTION.
// ⚠ Từ chối tem đã có dòng SF0 thành công, hoặc IDMES đã thuộc tem khác.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const { query, pool } = require('../config/db');
const prodRepo = require('../modules/production/production.repository');
const { ghiInTem, taoPayload, laMaTemErp } = require('../utils/erpGhiInTem');
const { apPhanCongSf0 } = require('../utils/phanCongSf0');

const args = process.argv.slice(2);
const CHAY = args.includes('--chay');
const DS = args.filter((a) => a.startsWith('--tem=')).map((a) => {
  const [ma, idMes] = a.slice(6).split(':').map((s) => String(s || '').trim());
  return { ma, idMes };
});

async function motTem({ ma, idMes }) {
  if (!/^\d{12}$/.test(ma) || !/^\d{6,12}$/.test(idMes)) return console.log(`✗ ${ma}:${idMes} — sai dạng (mã tem 12 số : IDMES)`);
  const { rows: t } = await query('SELECT id, ma_tem, trang_thai, so_luong, dot_vai_ve_id FROM tem WHERE ma_tem = $1', [ma]);
  if (!t[0]) return console.log(`✗ ${ma} — không có tem`);
  const tem = t[0];
  if (tem.trang_thai === 'HUY') return console.log(`✗ ${ma} — tem đã HỦY, không gửi`);
  if (!laMaTemErp(ma)) return console.log(`✗ ${ma} — không phải mã tem ERP cấp`);
  const { rows: ok } = await query(
    "SELECT 1 FROM audit_log WHERE ten_bang = 'tem' AND id_ban_ghi = $1 AND hanh_dong = 'ERP_GHI_IN_TEM' LIMIT 1", [String(tem.id)]);
  if (ok.length) return console.log(`✗ ${ma} — đã có lượt SF0 thành công, dùng nút "Gửi lại ERP" thay vì script này`);
  const { rows: trung } = await query(
    `SELECT id_ban_ghi, gia_tri_moi->>'ma_tem' AS ma_tem FROM audit_log
      WHERE hanh_dong LIKE 'ERP_%' AND gia_tri_moi->>'id_mes' = $1 AND id_ban_ghi <> $2 LIMIT 1`, [idMes, String(tem.id)]);
  if (trung.length) return console.log(`✗ ${ma} — IDMES ${idMes} đã thuộc ${trung[0].ma_tem || trung[0].id_ban_ghi}`);

  const { rows: nc } = await query(
    "SELECT gia_tri_moi->>'ngay_ct' AS v FROM audit_log WHERE hanh_dong = 'NGAY_CT_TEM' AND id_ban_ghi = $1 ORDER BY thoi_gian DESC LIMIT 1",
    [String(tem.id)]);
  const ngayCt = (nc[0] && nc[0].v) || null;
  const [r] = await prodRepo.duLieuGhiInTem([{ temId: tem.id, dotVaiId: tem.dot_vai_ve_id || null }], ngayCt);
  if (!r) return console.log(`✗ ${ma} — không đọc được dữ liệu tem`);
  let vai = null;
  try { vai = await prodRepo.vaiCuaTem(tem.id); } catch { vai = null; }
  const coVai = !!(vai && vai.so_dong > 0);
  const payload = taoPayload(r, {
    idMes: Number(idMes), soLuong: null, soLuongHuy: coVai ? vai.huy : 0, soLuongThieu: coVai ? vai.thieu : 0,
  });
  await apPhanCongSf0(payload, tem.id, { giuKhiRieng: true });
  console.log(`\n• ${ma} (SL ${tem.so_luong}, ${tem.trang_thai}) · IDMES ${idMes} · Ngày CT ${ngayCt || '(mặc định)'}`);
  console.log(JSON.stringify(payload));
  if (!CHAY) return console.log('  (chạy thử — chưa gửi)');
  const kq = await ghiInTem(payload, { maApi: 'ERP_GHI_IN_TEM' });
  if (kq.bo_qua) return console.log('  ✗ API ERP_GHI_IN_TEM đang TẮT — không gửi');
  await prodRepo.logGhiInTem(tem.id, kq.ok, kq.body, kq.error, null, kq.data, 'ERP_GHI_IN_TEM', kq);
  return console.log(kq.ok ? `  ✓ Đã gửi ERP (lần ${kq.so_lan_thu})` : `  ✗ Lỗi: ${kq.error} — đã ghi dòng lỗi, hàng đợi sẽ tự gửi lại`);
}

(async () => {
  console.log(`DB: ${process.env.PGHOST} / ${process.env.PGDATABASE} · ${CHAY ? 'GỬI THẬT' : 'CHẠY THỬ'}`);
  if (!DS.length) console.log('Thiếu --tem=<mã tem>:<IDMES>');
  for (const x of DS) {
    // eslint-disable-next-line no-await-in-loop
    await motTem(x).catch((e) => console.log(`✗ ${x.ma} — ${e.message}`));
  }
  await pool.end();
})();

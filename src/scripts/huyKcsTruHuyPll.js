'use strict';

// ═════════════════════════════════════════════════════════════════════════════
// HỦY 1 LƯỢT KCS CÓ HƯ MÀ PHÂN LOẠI LỖI ĐÃ CHUYỂN SANG HỦY (11/12/2026) — luật ở `modules/quality/huyKcsTruHuyPll.js`.
// Mặc định: lượt KCS 05/12 của tem 152608089561 (kiểm 1 · hư 1; phiếu PLL DS3 sửa 14 · DL2 hủy 1; sửa 14 đã xử lý hết).
//   Kết quả: tem hủy 1 → 0 (sửa giữ 14), bỏ dòng DL2 khỏi phiếu PLL, 1 pcs về lại KCS chưa kiểm; ERP: gửi lại PLL cùng IDMES
//   (612032219) rồi báo hủy phiếu kiểm phẩm của lượt (IDMES 612050594).
// Chạy TRÊN MÁY CHỦ (thư mục backend — ERP ở mạng nội bộ). KHÔNG cần deploy cả bản mới: chỉ cần chép 2 file
//   `src/modules/quality/huyKcsTruHuyPll.js` + `src/scripts/huyKcsTruHuyPll.js` (chỉ dùng hàm repo đã có trên máy chủ).
//   node src/scripts/huyKcsTruHuyPll.js                       ⇒ XEM THỬ (chỉ đọc, không ghi, không gửi ERP)
//   node src/scripts/huyKcsTruHuyPll.js --chay                ⇒ chạy thật
//   --kcs=<id lượt KCS> (mặc định lượt trên) · --nguoi=<tên đăng nhập> (mặc định admin) · --ly-do="..."
// Chỉ nhận lượt đơn giản: đạt 0 · chênh 0 · mẫu 0 (không có tem 17 / mẫu để đảo) — lượt khác thì dùng nút Hủy xác nhận KCS
//   trong app sau khi deploy. Chạy lại an toàn: lượt đã hủy ⇒ dừng.
// Hoàn tác: vết `audit_log` `tem` · `PHAN_LOAI_LOI_TRU_HUY_KCS` (`gia_tri_cu` = sổ cái + ảnh phiếu PLL trước) + dấu `kcs` ·
//   `HUY_XAC_NHAN` (`tru_huy_pll`).
// ═════════════════════════════════════════════════════════════════════════════

require('dotenv').config();
const { query, pool, withTransaction } = require('../config/db');
const repo = require('../modules/quality/quality.repository');
const truHuyPll = require('../modules/quality/huyKcsTruHuyPll');

const args = process.argv.slice(2);
const arg = (ten, md) => { const a = args.find((x) => x.startsWith(`--${ten}=`)); return a ? a.slice(ten.length + 3) : md; };
const CHAY = args.includes('--chay');
const KCS_ID = arg('kcs', '8c4ead95-8dde-41a7-baec-f78d8a51d497');
const NGUOI = arg('nguoi', 'admin');
const LY_DO = arg('ly-do', 'Hủy lượt KCS hư 1 đã phân loại hủy (trừ phần hủy PLL)');
const N = (v) => Number(v) || 0;

(async () => {
  const { rows: [{ db, host }] } = await query("SELECT current_database() AS db, inet_server_addr()::text AS host");
  const { rows: [nd] } = await query('SELECT id FROM nguoi_dung WHERE ten_dang_nhap = $1', [NGUOI]);
  if (!nd) throw new Error(`Không có tài khoản ${NGUOI}`);
  console.log(`DB ${db} @ ${host || 'local'} · ${CHAY ? 'CHẠY THẬT' : 'XEM THỬ (thêm --chay để chạy thật)'} · người ${NGUOI}`);

  const r = await repo.getCancelKcsRow(KCS_ID);
  if (!r) throw new Error(`Không có lượt KCS ${KCS_ID}`);
  console.log(`Tem ${r.ma_tem} · lượt ${r.created_date.toISOString()} · kiểm ${r.so_luong_kiem} · đạt ${r.so_luong_dat} · hư ${r.so_luong_loi} · hủy ${r.so_luong_huy}`);
  console.log(`Sổ cái: đạt ${r.sl_kcs_dat} · sửa ${r.sl_kcs_sua} · hủy ${r.sl_kcs_huy} · sửa đạt ${r.sl_sua_dat} · sửa hủy ${r.sl_sua_huy}`);
  if (r.da_huy) { console.log('⏭ Lượt này đã bị hủy — không làm gì.'); return; }
  if (N(r.so_luong_dat) || N(r.so_luong_chenh_lech) || N(r.so_luong_mau)) {
    throw new Error('Lượt có đạt / chênh / mẫu — script không xử lý, dùng nút Hủy xác nhận KCS sau khi deploy');
  }

  const { luot, kh, phieu } = await truHuyPll.docKeHoach(r);
  if (!kh) throw new Error('Lượt này hủy được bằng đường thường (không cần trừ phần hủy PLL) — dùng nút Hủy xác nhận KCS trong app');
  if (!kh.ap) throw new Error(`Không áp được: ${kh.ly_do}`);
  console.log(`Phiếu PLL trước: ${(phieu.dong || []).map((d) => `${d.ma_loi} sửa ${d.so_luong_sua} · hủy ${d.so_luong_huy}`).join(' | ')}`);
  console.log(`Kế hoạch: chuyển ${kh.x} sang trừ hủy ⇒ sổ cái sửa −${kh.sua} · hủy −${kh.huy}`);
  console.log(`Phiếu PLL sau: ${kh.dong.map((d) => `${d.maLoi} sửa ${d.soLuongSua} · hủy ${d.soLuongHuy}`).join(' | ') || '(xóa phiếu)'}`);
  if (!CHAY) return;

  await withTransaction(async (client) => {
    await truHuyPll.apDungPhieuTx(client, { r, luot, kh, phieu, actorId: nd.id });
    await repo.addKcsLedger(client, r.tem_id, { dat: 0, sua: -kh.sua, huy: -kh.huy, chenh: 0 }, nd.id);
    await repo.recomputeTemStageMany(client, [r.tem_id], nd.id);
  });
  await repo.logCancelQc('kcs', KCS_ID, r.tem_id, r.ma_tem, LY_DO, nd.id, { tem_con_id: null, nguon: 'SCRIPT_TRU_HUY_PLL', ...truHuyPll.vetHuy(kh, phieu) });
  // Tem công đoạn kia bị ẩn do lượt này ⇒ xét lại (như `cancelKcs`); máy chủ chưa có hàm thì bỏ qua.
  try {
    const anKcs = require('../modules/quality/anKcsCongDoan');
    if (anKcs.xetLaiTx) await withTransaction((client) => anKcs.xetLaiTx(client, { kcsIds: [KCS_ID], actorId: nd.id, lyDo: `Hủy xác nhận KCS: ${LY_DO}` }));
  } catch (e) { console.warn(`[an-kcs-cong-doan] bỏ qua: ${e.message}`); }
  try { await require('../modules/workflow/tracking.service').moveByTem(r.tem_id, 'KIEM', nd.id); } catch (e) { console.warn(`[tracking] bỏ qua: ${e.message}`); }

  const sau = await repo.getTemLedger(r.tem_id);
  console.log(`✔ Đã hủy. Tem ${sau.ma_tem}: ${sau.trang_thai} · sửa ${sau.sl_kcs_sua} · hủy ${sau.sl_kcs_huy} · còn KCS ${sau.con_kcs} · còn sửa ${sau.con_sua}`);
  const erp = await truHuyPll.guiErpSau({ r, kh, lyDo: LY_DO, actorId: nd.id });
  console.log('ERP:', JSON.stringify(erp));
})().then(async () => {
  await pool.end().catch(() => {});
  process.exit(0);
}).catch(async (e) => {
  console.error(`✗ ${e.message}`);
  await pool.end().catch(() => {});
  process.exit(1);
});

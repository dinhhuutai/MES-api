'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// GỬI LẠI ERP CÁC LƯỢT ĐANG LỖI TỪ 1 NGÀY — 16/12/2026.
//   Hàng đợi tự gửi lại (`jobs/erpTuGuiLai`) dừng ở lần gửi thứ 5 ⇒ lượt lỗi lâu (ERP sửa proc xong / ERP chậm cả buổi)
//   nằm im tới khi bấm "Gửi lại" từng dòng. Script quét MỌI IDMES của các kênh tem mà lần gửi MỚI NHẤT còn lỗi từ `--tu`
//   rồi gửi lại bằng CHÍNH `caidatapi/guiLai` (= nút "Gửi lại ERP": dựng lại từ dữ liệu MES hiện tại, GIỮ IDMES + ngày giờ
//   ⇒ proc ERP ghi đè theo IDMES, không đẻ phiếu 2), thay mặt người gửi đầu, TUẦN TỰ, KHÔNG giới hạn số lần.
//   · Phiếu giao: 1 phiếu có thể có nhiều IDMES lỗi (in lại / gửi lại) ⇒ chỉ gửi IDMES MỚI NHẤT của phiếu.
//   · Bỏ qua như hàng đợi: IDMES đã báo hủy sau lần lỗi · tem đã HỦY (kênh gắn tem).
//   ⚠ Lỗi do proc ERP (vd phiếu giao "Violation of PRIMARY KEY 'PK_SX_PhieuXuatTron'") gửi lại vẫn lỗi tới khi ERP sửa.
//
//   MẤT LƯỢT (không có dòng Lịch sử API nào) mà đã dò ra IDMES cấp lúc đó — gửi với ĐÚNG IDMES ấy (ERP lỡ đã nhận thì
//   chỉ ghi đè):
//     · KCS (Sh6): `--kcs=<kcs.id>:<IDMES>`
//     · In tem (SF0): dùng `guiBuSf0MatLuot.js --tem=<mã tem>:<IDMES>` (script in đúng lệnh ở cuối).
//
// CÁCH CHẠY (thư mục backend, trên MÁY CHỦ):
//     node src/scripts/guiLaiErpLoi.js --tu=2026-12-14                 ⇒ CHẠY THỬ: chỉ đọc DB, liệt kê — không gọi ERP.
//     … thêm --kenh=ERP_GUI_PHIEU_GIAO   ⇒ chỉ các kênh đó (ngăn dấu phẩy)
//     … thêm --kcs=<kcs.id>:<IDMES>      ⇒ kèm lượt KCS mất lượt
//     … thêm --chay                      ⇒ gửi thật.
// ⚠ In PGHOST / PGDATABASE ở đầu — `.env` backend có thể trỏ PRODUCTION.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const { query, pool } = require('../config/db');
const repo = require('../modules/caidatapi/caidatapi.repository');
const { KENH } = require('../jobs/erpTuGuiLai.job');

const args = process.argv.slice(2);
const CHAY = args.includes('--chay');
const arg = (k) => (args.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
const dsArg = (k) => args.filter((a) => a.startsWith(`--${k}=`)).map((a) => a.slice(k.length + 3));
const homQuaVn = () => new Date(Date.now() + 7 * 3600e3 - 86400e3).toISOString().slice(0, 10);
const TU = arg('tu') || homQuaVn();
const KENH_CHON = arg('kenh') ? arg('kenh').toUpperCase().split(',').map((s) => s.trim()) : null;
const KENH_GAN_TEM = new Set(['ERP_GHI_IN_TEM', 'ERP_GUI_TEM_GIA_CONG', 'ERP_GUI_PHAN_LOAI_LOI']);
const gioVn = (d) => new Date(new Date(d).getTime() + 7 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');

async function nhanPhieu(ids) {
  if (!ids.length) return new Map();
  const { rows } = await query('SELECT id::text AS id, ma_phieu_giao, trang_thai FROM giao_hang WHERE id = ANY($1::uuid[])', [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

async function loiCuoi(auditId) {
  const { rows } = await query("SELECT left(gia_tri_moi->>'loi', 160) AS loi, gia_tri_moi->>'ma_tem' AS ma_tem FROM audit_log WHERE id = $1", [auditId]);
  return rows[0] || {};
}

// ─── 1. IDMES có lần gửi mới nhất lỗi ────────────────────────────────────────
async function phanLoi() {
  const tuMs = new Date(`${TU}T00:00:00+07:00`).getTime();
  const soNgay = Math.ceil((Date.now() - tuMs) / 86400e3) + 1;
  let ds = (await repo.hangDoiTuGuiLai({ dsMa: KENH, soNgay }))
    .filter((r) => new Date(r.thoi_gian).getTime() >= tuMs && (!KENH_CHON || KENH_CHON.includes(r.ma)));
  // Phiếu giao: chỉ IDMES mới nhất của mỗi phiếu.
  const moiNhat = new Map();
  ds.filter((r) => r.ma === 'ERP_GUI_PHIEU_GIAO').forEach((r) => {
    const c = moiNhat.get(r.id_ban_ghi);
    if (!c || new Date(r.thoi_gian) > new Date(c.thoi_gian)) moiNhat.set(r.id_ban_ghi, r);
  });
  const boCu = ds.filter((r) => r.ma === 'ERP_GUI_PHIEU_GIAO' && moiNhat.get(r.id_ban_ghi) !== r);
  ds = ds.filter((r) => r.ma !== 'ERP_GUI_PHIEU_GIAO' || moiNhat.get(r.id_ban_ghi) === r)
    .sort((a, b) => a.ma.localeCompare(b.ma) || new Date(a.thoi_gian) - new Date(b.thoi_gian));

  const [daHuy, temHuy, phieu] = await Promise.all([
    repo.idMesDaBaoHuy(),
    repo.temDaHuy(ds.filter((r) => KENH_GAN_TEM.has(r.ma)).map((r) => r.id_ban_ghi)),
    nhanPhieu(ds.filter((r) => r.ma === 'ERP_GUI_PHIEU_GIAO').map((r) => r.id_ban_ghi)),
  ]);
  console.log(`\n■ Lượt đang lỗi từ ${TU}: ${ds.length}${boCu.length ? ` (bỏ ${boCu.length} IDMES cũ hơn của cùng phiếu giao)` : ''}`);
  const { guiLai } = require('../modules/caidatapi/guiLai'); // nạp lười: kéo nhiều module nghiệp vụ
  const kq = { thanh_cong: 0, loi: 0, bo_qua: 0 };
  for (const r of ds) {
    // eslint-disable-next-line no-await-in-loop
    const c = await loiCuoi(r.audit_id);
    const p = phieu.get(String(r.id_ban_ghi));
    const nhan = `  • ${r.ma} · IDMES ${r.idm} · ${p ? `phiếu ${p.ma_phieu_giao}` : (c.ma_tem || r.id_ban_ghi)} · gửi ${r.so_lan_gui} lần, lần cuối ${gioVn(r.thoi_gian)}`
      + `\n      lỗi: ${c.loi || '?'}`;
    let boQua = null;
    if (daHuy.has(String(r.idm)) && daHuy.get(String(r.idm)) >= new Date(r.thoi_gian).getTime()) boQua = 'IDMES đã báo hủy sang ERP';
    else if (KENH_GAN_TEM.has(r.ma) && temHuy.has(String(r.id_ban_ghi))) boQua = 'tem đã HỦY';
    else if (p && p.trang_thai !== 'DA_GIAO') boQua = `phiếu ${p.trang_thai}`;
    if (boQua) { kq.bo_qua += 1; console.log(`${nhan}\n      ⇒ – bỏ qua (${boQua})`); continue; } // eslint-disable-line no-continue
    if (!CHAY) { console.log(nhan); continue; } // eslint-disable-line no-continue
    try {
      // eslint-disable-next-line no-await-in-loop
      await guiLai(r.ma, r.audit_id, r.nguoi_dau || null, { giuNgayGio: true });
      kq.thanh_cong += 1;
      console.log(`${nhan}\n      ⇒ ✓ đã gửi lại`);
    } catch (e) {
      kq.loi += 1;
      console.log(`${nhan}\n      ⇒ ✗ ${String(e.message || e).slice(0, 200)}`);
    }
    await new Promise((res) => { setTimeout(res, 500); }); // eslint-disable-line no-await-in-loop
  }
  return kq;
}

// ─── 2. KCS mất lượt — gửi với IDMES đã cấp lúc đó ──────────────────────────
async function kcsMatLuot(muc) {
  const [kcsId, idMes] = muc.split(':').map((s) => String(s || '').trim());
  if (!/^[0-9a-f-]{36}$/i.test(kcsId) || !/^\d{6,12}$/.test(idMes)) return console.log(`  ✗ ${muc} — sai dạng (<kcs.id>:<IDMES>)`);
  const kiemPhamErp = require('../modules/quality/kiemPhamErp');
  const { rows: [k] } = await query(
    'SELECT x.id, x.tem_id, x.created_by, x.so_luong_dat, x.so_luong_loi, x.so_luong_chenh_lech, t.ma_tem, t.trang_thai FROM kcs x JOIN tem t ON t.id = x.tem_id WHERE x.id = $1', [kcsId]);
  if (!k) return console.log(`  ✗ ${kcsId} — không có lượt KCS`);
  const nhan = `  • KCS tem ${k.ma_tem} (lượt ${kcsId}) · IDMES ${idMes} · đạt ${k.so_luong_dat} hư ${k.so_luong_loi}`;
  if (await kiemPhamErp.daGuiThanhCong(kcsId)) return console.log(`${nhan} ⇒ – đã có lượt Sh6 thành công, bỏ qua`);
  const { rows: trung } = await query(
    "SELECT id_ban_ghi FROM audit_log WHERE hanh_dong LIKE 'ERP_%' AND (gia_tri_moi->>'id_mes' = $1 OR gia_tri_moi->'gui'->>'IDMES' = $1) AND id_ban_ghi <> $2 LIMIT 1",
    [idMes, kcsId]);
  if (trung.length) return console.log(`${nhan} ⇒ ✗ IDMES ${idMes} đã thuộc bản ghi ${trung[0].id_ban_ghi}`);
  const luot = await require('../modules/quality/quality.repository').getCancelKcsRow(kcsId);
  if (!luot || luot.da_huy) return console.log(`${nhan} ⇒ – lượt đã hủy xác nhận, bỏ qua`);
  if (!CHAY) return console.log(nhan);
  const sl = { dat: k.so_luong_dat, hu: k.so_luong_loi, thieu: Math.max(0, -(Number(k.so_luong_chenh_lech) || 0)) };
  const kq = await kiemPhamErp.guiKiemPham(k.id, k.tem_id, sl, k.created_by || null, { guiLai: true, idMes: Number(idMes) });
  return console.log(`${nhan} ⇒ ${kq.ok ? '✓ đã gửi' : kq.bo_qua ? `– bỏ qua (${kq.ly_do})` : `✗ ${kq.error}`}`);
}

(async () => {
  console.log(`DB: ${process.env.PGHOST} / ${process.env.PGDATABASE} · từ ${TU} · ${CHAY ? 'GỬI THẬT' : 'CHẠY THỬ (thêm --chay để gửi)'}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(TU)) { console.log('Sai --tu (YYYY-MM-DD)'); await pool.end(); return; }
  try {
    const kq = await phanLoi();
    const kcs = dsArg('kcs');
    if (kcs.length) {
      console.log(`\n■ KCS mất lượt: ${kcs.length}`);
      for (const m of kcs) await kcsMatLuot(m).catch((e) => console.log(`  ✗ ${m} — ${e.message}`)); // eslint-disable-line no-await-in-loop
    }
    console.log(`\nXong${CHAY ? `: ${kq.thanh_cong} thành công · ${kq.loi} còn lỗi · ${kq.bo_qua} bỏ qua` : ' (chạy thử)'}.`
      + '\nIn tem (SF0) mất lượt: node src/scripts/guiBuSf0MatLuot.js --tem=<mã tem>:<IDMES> [--chay]');
  } catch (e) {
    console.error('✗', e.message);
  }
  await pool.end();
  process.exit(0); // job/module nạp lười có thể giữ hẹn giờ
})();
